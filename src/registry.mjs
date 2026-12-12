/**
 * registry.mjs —— 官方 MCP registry 客户端
 *
 * 零运行时依赖（只用 node 内置 fetch）。默认超时 15 秒。
 *
 * ── 定位：只当「版本解析器」，不当信任根 ─────────────────────────
 *
 * 官方 registry（registry.modelcontextprotocol.io）告诉我们「io.example/payments
 * 有哪些版本、每个版本的远端地址是什么」。但它**不提供**工具表面的
 * schema 指纹 —— 想知道 server 的工具契约长什么样，必须实际去连它。
 *
 * 所以本模块解决的是「我现在要对比的是哪个版本」，而不是「这个版本可信吗」。
 * 证据根仍然是多方签名（ledger.mjs），不依赖 registry 也不依赖任何单一观察者。
 *
 * 这与 legion-lock 的路径不同：它把指纹的来源放在透明日志上。
 *
 * ── 离线可跑是硬要求 ─────────────────────────────────────────────
 *
 * 网络失败必须**明确报错**，不能悄悄跳过。
 * 「查不到版本」和「版本没问题」是两回事 —— 混淆会让人以为门禁放行了。
 */

const DEFAULT_BASE = 'https://registry.modelcontextprotocol.io';
const DEFAULT_TIMEOUT = 15000;

/**
 * 解析 registry id：'io.example/payments@1.2.0' → { name, version }
 * 不带版本时 version 为 null（表示「取最新」）。
 */
export function parseServerRef(ref) {
  const raw = String(ref || '').trim();
  if (!raw) throw new TypeError('需要一个 server 标识');
  const at = raw.lastIndexOf('@');
  if (at > 0) {
    return { name: raw.slice(0, at), version: raw.slice(at + 1) };
  }
  return { name: raw, version: null };
}

/**
 * 把 registry 返回的条目规约成统一形状。
 */
export function normalizeEntry(entry) {
  const server = entry?.server || entry || {};
  const meta = entry?._meta?.['io.modelcontextprotocol.registry/official'] || {};
  return {
    name: String(server.name || ''),
    version: String(server.version || ''),
    title: server.title || null,
    description: server.description || null,
    websiteUrl: server.websiteUrl || null,
    remotes: Array.isArray(server.remotes) ? server.remotes : [],
    packages: Array.isArray(server.packages) ? server.packages : [],
    status: meta.status || null,
    isLatest: meta.isLatest === true,
    publishedAt: meta.publishedAt || null,
    updatedAt: meta.updatedAt || null,
  };
}

/**
 * 列出 server。
 *
 * @param {object} [opts]
 * @param {number} [opts.limit=20]
 * @param {string} [opts.search]      按关键词检索
 * @param {string} [opts.version='latest']
 * @param {string} [opts.cursor]      翻页游标
 * @param {string} [opts.baseUrl]
 * @param {number} [opts.timeout]
 * @param {Function} [opts.fetchImpl] 注入的 fetch（测试用）
 * @returns {Promise<{servers: Array, cursor: string|null, count: number}>}
 */
export async function listServers(opts = {}) {
  const base = String(opts.baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
  const limit = Number.isFinite(opts.limit) ? opts.limit : 20;
  const version = opts.version || 'latest';
  const url = new URL(`${base}/v0/servers`);
  url.searchParams.set('limit', String(limit));
  if (version) url.searchParams.set('version', version);
  if (opts.search) url.searchParams.set('search', String(opts.search));
  if (opts.cursor) url.searchParams.set('cursor', String(opts.cursor));

  const body = await fetchJson(url.toString(), opts);
  const servers = Array.isArray(body?.servers) ? body.servers.map(normalizeEntry) : [];
  const cursor = body?.metadata?.nextCursor || null;
  return { servers, cursor, count: Number(body?.metadata?.count ?? servers.length) };
}

/**
 * 查一个具体的 server（按 registry id，可带版本）。
 *
 * @returns {Promise<object>} 规约后的条目
 */
export async function getServer(ref, opts = {}) {
  const { name, version } = parseServerRef(ref);
  const base = String(opts.baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
  const url = new URL(`${base}/v0/servers`);
  url.searchParams.set('limit', '20');
  url.searchParams.set('search', name);
  if (version) url.searchParams.set('version', version);

  const body = await fetchJson(url.toString(), opts);
  const servers = Array.isArray(body?.servers) ? body.servers.map(normalizeEntry) : [];
  const exact = servers.filter((s) => s.name === name);
  if (exact.length === 0) {
    throw new Error(`registry 里没有找到 server：${name}`);
  }
  // 指定了版本就精确匹配；否则取 isLatest 的那条，没有就取版本号最大的
  if (version) {
    const hit = exact.find((s) => s.version === version);
    if (!hit) throw new Error(`registry 里没有 ${name}@${version}`);
    return hit;
  }
  const latest = exact.find((s) => s.isLatest);
  if (latest) return latest;
  return exact.sort(compareVersionDesc)[0];
}

/**
 * 列出某个 server 的全部版本（用于「server 又发了几版」）。
 */
export async function listVersions(name, opts = {}) {
  const base = String(opts.baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
  const url = new URL(`${base}/v0/servers`);
  url.searchParams.set('limit', '100');
  url.searchParams.set('search', String(name));
  // 不加 version=latest，否则只返回最新版
  const body = await fetchJson(url.toString(), opts);
  const servers = Array.isArray(body?.servers) ? body.servers.map(normalizeEntry) : [];
  return servers.filter((s) => s.name === name).sort(compareVersionDesc);
}

/**
 * 版本号比较：按语义化版本规则，从新到旧排。
 *
 * 为什么要正经实现 semver 而不是简单 split('.'):
 *   '1.0.0-alpha' 直接按 '.' 拆，第三段是 '0-alpha'，
 *   parseInt 得到 0 → 和 '1.0.0-beta' 的 '0-beta' 一样是 0 → 两者被判相等。
 *   registry 里确实会发预发布版本（2.4.0-rc.1），必须能分出先后。
 *
 * 规则（RFC 语义化版本）：
 *   1. 先比主版本号，数字段按整数比
 *   2. 主版本号相同：有预发布标记的版本 **低于** 没有标记的版本
 *   3. 都有预发布标记：按 '.' 逐段比；纯数字段低于含字母的段；
 *      两段都是数字则比数值，都是字母则比字典序
 *   4. 段数不同时，多的那段算更大（1.0.0 > 1.0）
 */
export function compareVersionDesc(a, b) {
  const va = parseVersion(String(a?.version ?? a ?? ''));
  const vb = parseVersion(String(b?.version ?? b ?? ''));

  const len = Math.max(va.nums.length, vb.nums.length);
  for (let i = 0; i < len; i += 1) {
    const na = va.nums[i] ?? 0;
    const nb = vb.nums[i] ?? 0;
    if (na !== nb) return nb - na;
  }

  // 主版本号相同：处理预发布标记
  if (!va.pre && !vb.pre) return 0;
  if (!va.pre) return -1;   // a 没有预发布标记 → a 更新
  if (!vb.pre) return 1;

  const preLen = Math.max(va.pre.length, vb.pre.length);
  for (let i = 0; i < preLen; i += 1) {
    const pa = va.pre[i];
    const pb = vb.pre[i];
    if (pa === undefined) return -1;  // a 的预发布段更少 → a 更旧
    if (pb === undefined) return 1;
    const na = /^\d+$/.test(pa);
    const nb = /^\d+$/.test(pb);
    if (na && nb) {
      const d = Number(pb) - Number(pa);
      if (d !== 0) return d;
    } else if (na !== nb) {
      return na ? 1 : -1;   // 数字段优先级低于字母段
    } else if (pa !== pb) {
      return pa < pb ? 1 : -1;
    }
  }
  return 0;
}

/** 把版本串拆成 { nums: number[], pre: string[] }。 */
function parseVersion(raw) {
  const s = raw.trim().replace(/^v/i, '');
  const dash = s.indexOf('-');
  const base = dash >= 0 ? s.slice(0, dash) : s;
  const pre = dash >= 0 ? s.slice(dash + 1).split('.').filter(Boolean) : [];
  const nums = base.split('.').map((seg) => {
    const n = Number.parseInt(seg, 10);
    return Number.isFinite(n) ? n : 0;
  });
  return { nums, pre };
}

/**
 * 统一的网络层：超时 + 明确错误。
 */
async function fetchJson(url, opts) {
  const doFetch = opts.fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') {
    throw new Error('当前运行时没有 fetch，无法访问 registry');
  }
  const controller = new AbortController();
  const timeout = Number.isFinite(opts.timeout) ? opts.timeout : DEFAULT_TIMEOUT;
  const timer = setTimeout(() => controller.abort(), timeout);

  let res;
  try {
    res = await doFetch(url, {
      signal: controller.signal,
      headers: { accept: 'application/json' },
    });
  } catch (err) {
    clearTimeout(timer);
    const reason = err?.name === 'AbortError' ? `请求超时（${timeout}ms）` : err.message;
    throw new Error(`访问 MCP registry 失败：${reason}（${url}）`);
  }
  clearTimeout(timer);

  if (!res.ok) {
    throw new Error(`MCP registry 返回 ${res.status} ${res.statusText || ''}（${url}）`);
  }
  try {
    return await res.json();
  } catch (err) {
    throw new Error(`解析 MCP registry 响应失败：${err.message}`);
  }
}

/**
 * 从 server 条目里挑一个远端地址（用于后续实际连上去抓 tools/list）。
 */
export function pickRemote(entry) {
  const remotes = entry?.remotes || [];
  const streamable = remotes.find((r) => r.type === 'streamable-http');
  if (streamable) return streamable;
  const sse = remotes.find((r) => r.type === 'sse');
  if (sse) return sse;
  return remotes[0] || null;
}

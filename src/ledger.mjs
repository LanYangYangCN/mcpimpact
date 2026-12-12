/**
 * ledger.mjs —— 变更审批账本（纯叶子模块）
 *
 * 零内部 import（硬性要求：避免循环依赖）。只依赖 node:crypto。
 *
 * ── 本模块解决什么问题 ────────────────────────────────────────────
 *
 * 现有的 MCP 契约门禁工具全部停在二元状态：
 *   快照 → diff → 发现 breaking？ → 是：红 / 否：绿
 *
 * 真实工程里团队面对 breaking 变更说的是另一句话：
 *   「这个变更我知道，评审过了，是我批的，继续。」
 *
 * 这句话在现有工具里**无法表达**，因为没有「已批准」的概念。
 * 本模块提供那个概念，并回答三个现有工具都没回答的问题：
 *
 *   1. 谁批的？           → 审批人 = Ed25519 公钥指纹
 *   2. 批的是哪一次变更？ → change fingerprint（绑定前后值，不是绑定工具列表）
 *   3. 什么时候失效？     → baseline 绑定（server 又改了一次 → 旧批准作废）
 *
 * ── 为什么签「变更」而不是签「工具列表」 ──────────────────────────
 *
 * legion-lock 钉的是 tool list（一个状态快照）。那能回答「现在和我当初批准的
 * 一样吗」，但答不了「server 又改了一次，你上次那个批准还作数吗」。
 *
 * 本模块把签名对象定义为 **一次变更事件**：
 *   fingerprint = sha256(规则码 + 工具名 + 参数路径 + 变更前值 + 变更后值)
 *
 * 因为带了两侧的具体值，「删除必填参数 X」和「删除必填参数 Y」指纹不同；
 * 而同一份变更无论重算多少次，指纹都一样（纯函数，无时间戳、无随机数）。
 *
 * ── 信任模型（与 legion-lock 的关键差异）──────────────────────────
 *
 * legion-lock：单一观察者（LEGION transparency log），信任根压在一条日志上。
 * 本模块：    多方签名 + 法定人数（quorum），**不依赖任何单一观察者**。
 *
 * 真实风险模型是「server 作者恶意改自己的 tool description」——
 * 恰恰是 server 作者有能力影响的那条链路。所以信任根不能放在单一观察者上。
 */

import { createHash, createPublicKey, createPrivateKey, sign, verify } from 'node:crypto';

// ── 指纹计算 ────────────────────────────────────────────────────────

/**
 * 稳定序列化：对象键按字典序。保证同样内容 → 同样指纹。
 * 与 trace.mjs 的 stableStringify 同语义，但这里独立实现以保持叶子模块零依赖。
 */
export function stableStringify(value) {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

/**
 * 十六进制 sha256。
 */
export function sha256(input) {
  return createHash('sha256').update(String(input)).digest('hex');
}

/**
 * 一次变更事件的指纹。
 *
 * @param {object} change detectChanges 产出的变更对象
 * @returns {string} 64 位 hex
 */
export function changeFingerprint(change) {
  if (!change || typeof change !== 'object') {
    throw new TypeError('changeFingerprint 需要一个变更对象');
  }
  const payload = {
    code: String(change.code || ''),
    tool: String(change.tool || ''),
    previousTool: String(change.previousTool || ''),
    path: String(change.path || ''),
    // 前后值必须进指纹：否则同规则码的不同参数变更指纹相同，
    // 「批准一次」会变成「批准这一类」而不是「批准这一次」。
    before: canonicalValue(change.detail?.before ?? change.detail?.old ?? null),
    after: canonicalValue(change.detail?.after ?? change.detail?.new ?? null),
    // detail 里其余的判别性字段也纳入，避免同规则码不同语义撞指纹
    detail: canonicalDetail(change.detail),
  };
  return sha256(stableStringify(payload));
}

/**
 * 把值规约为可稳定序列化的形态。
 * undefined → null（JSON 无 undefined），避免同一语义产生两种指纹。
 */
function canonicalValue(v) {
  if (v === undefined) return null;
  if (v === null || typeof v !== 'object') return v;
  return JSON.parse(stableStringify(v));
}

function canonicalDetail(detail) {
  if (!detail || typeof detail !== 'object') return null;
  const out = {};
  for (const [k, v] of Object.entries(detail)) {
    if (k === 'before' || k === 'after' || k === 'old' || k === 'new') continue;
    out[k] = canonicalValue(v);
  }
  return Object.keys(out).length ? out : null;
}

/**
 * 工具表面的指纹（基线标识）。
 *
 * 只覆盖与「契约」有关的部分（名称/描述/入参/出参/annotations），
 * **不覆盖** server 元数据里的时间戳、传输方式等运行时信息 ——
 * 否则换个连接方式基线就变了，所有历史批准全部作废。
 *
 * @param {object} surface normalizeSurface 的输出
 * @returns {string} 64 位 hex
 */
export function surfaceFingerprint(surface) {
  const tools = Array.isArray(surface?.tools) ? surface.tools : [];
  const canonical = tools
    .map((t) => ({
      name: t?.name ?? '',
      description: t?.description ?? '',
      inputSchema: t?.inputSchema ?? null,
      outputSchema: t?.outputSchema ?? null,
      annotations: t?.annotations ?? null,
    }))
    .sort((a, b) => (a.name > b.name ? 1 : a.name < b.name ? -1 : 0));
  return sha256(stableStringify(canonical));
}

// ── 审批人身份 ──────────────────────────────────────────────────────

/**
 * 公钥指纹：审批人的稳定 ID。
 * 取 sha256 前 16 位 hex —— 足够区分，且不会把完整公钥写进报告。
 */
export function keyId(publicKeyPem) {
  const pem = normalizePem(publicKeyPem);
  return sha256(pem).slice(0, 16);
}

function normalizePem(pem) {
  if (typeof pem !== 'string' || pem.trim() === '') {
    throw new TypeError('公钥必须是非空字符串');
  }
  // 统一换行，避免 Windows 上存出来的 CRLF 导致同一把钥匙算出两个指纹
  return pem.replace(/\r\n/g, '\n').trim() + '\n';
}

/**
 * 验证一把公钥确实是可用的 Ed25519 公钥。
 * @returns {{ok: boolean, id?: string, error?: string}}
 */
export function inspectPublicKey(publicKeyPem) {
  try {
    const pem = normalizePem(publicKeyPem);
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType !== 'ed25519') {
      return { ok: false, error: `公钥类型是 ${key.asymmetricKeyType}，需要 ed25519` };
    }
    return { ok: true, id: keyId(pem) };
  } catch (err) {
    return { ok: false, error: `公钥解析失败：${err.message}` };
  }
}

/**
 * 从私钥推出对应公钥（生成审批记录时用）。
 */
export function publicKeyFromPrivate(privateKeyPem) {
  const key = createPrivateKey(String(privateKeyPem).replace(/\r\n/g, '\n').trim());
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new TypeError(`私钥类型是 ${key.asymmetricKeyType}，需要 ed25519`);
  }
  const pub = createPublicKey(key).export({ type: 'spki', format: 'pem' });
  return String(pub).replace(/\r\n/g, '\n');
}

// ── 签名 ────────────────────────────────────────────────────────────

/**
 * 对审批负载签名。
 *
 * ⚠️ 负载里绝不能有时间戳或随机数。
 * Ed25519 本身是确定性签名（RFC 8032），但如果 payload 里有 `at` 字段，
 * 同一份审批重签指纹就变了 → 验签失败 → 幂等性破掉。
 *
 * 时间信息放在**记录的外层**（不进签名负载），且**权威顺序是链位置而非时间戳**。
 * 代价要说清楚：`at` 字段不可信（改它验签仍通过、链也不断），
 * 但它只是给人看的元数据；链位置才是权威顺序。
 */
export function signApproval(privateKeyPem, payload) {
  const key = createPrivateKey(String(privateKeyPem).replace(/\r\n/g, '\n').trim());
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new TypeError(`私钥类型是 ${key.asymmetricKeyType}，需要 ed25519`);
  }
  const data = Buffer.from(stableStringify(payload), 'utf8');
  return sign(null, data, key).toString('base64');
}

/**
 * 验签。
 * @returns {boolean}
 */
export function verifyApproval(publicKeyPem, payload, signatureBase64) {
  try {
    const key = createPublicKey(normalizePem(publicKeyPem));
    if (key.asymmetricKeyType !== 'ed25519') return false;
    const data = Buffer.from(stableStringify(payload), 'utf8');
    const sig = Buffer.from(String(signatureBase64 || ''), 'base64');
    if (sig.length !== 64) return false;
    return verify(null, data, key, sig);
  } catch {
    return false;
  }
}

// ── 审批记录 ────────────────────────────────────────────────────────

/**
 * 审批记录的**签名负载**。
 *
 * 三个字段：
 *   change  —— 批的是哪一次变更（变更指纹）
 *   baseline —— 批的时候「升级前」的工具表面是什么样（基线指纹）
 *   ledger  —— 哪个账本
 *
 * baseline 是「过期判定」的关键：server 又改了一次 → 新的升级前表面 ≠ 旧的
 * baseline → 旧批准不再适用于当前这次升级 → STALE。
 *
 * 注意这里**没有** `at`（时间）、没有 `note`（备注）、没有审批人 ID：
 *   - 时间/备注进负载 → 重签就变 → 幂等性破掉，且备注可能被改
 *   - 审批人 ID 进负载 → 身份必须由公钥本身决定才不可伪造
 */
export function approvalPayload(changeFp, baselineFp, ledgerId) {
  return {
    v: 1,
    kind: 'mcp-change-approval',
    change: changeFp,
    baseline: String(baselineFp || ''),
    ledger: String(ledgerId || ''),
  };
}

/**
 * 创建一条审批记录。
 *
 * @param {object} opts
 * @param {string} opts.privateKeyPem  审批人私钥
 * @param {string} opts.changeFp       变更指纹（changeFingerprint 的输出）
 * @param {string} opts.baselineFp     基线指纹（surfaceFingerprint 的输出）
 * @param {string} opts.ledgerId       账本 ID（用于跨账本区分）
 * @param {string} [opts.note]         备注（不参与签名）
 * @param {string} [opts.at]           ISO 时间（不参与签名，仅供人看）
 * @returns {object} 审批记录
 */
export function createApproval(opts) {
  const { privateKeyPem, changeFp, baselineFp, ledgerId } = opts || {};
  if (!changeFp) throw new TypeError('createApproval 需要 changeFp');
  if (!privateKeyPem) throw new TypeError('createApproval 需要 privateKeyPem');

  const publicKeyPem = publicKeyFromPrivate(privateKeyPem);
  const payload = approvalPayload(changeFp, baselineFp, ledgerId);
  const signature = signApproval(privateKeyPem, payload);

  const record = {
    v: 1,
    change: changeFp,
    baseline: String(baselineFp || ''),
    ledger: String(ledgerId || ''),
    approver: keyId(publicKeyPem),
    signature,
    prevHash: GENESIS_HASH,
  };
  // 非签名字段放外层
  if (opts.note) record.note = String(opts.note);
  if (opts.at) record.at = String(opts.at);
  return record;
}

/**
 * 记录哈希：内容哈希用于哈希链。
 * 只覆盖**签名相关**的字段 —— note / at 不进链，否则改个备注链就断了。
 */
export function recordHash(record) {
  return sha256(
    stableStringify({
      v: record.v,
      change: record.change,
      baseline: record.baseline,
      ledger: record.ledger,
      approver: record.approver,
      signature: record.signature,
      prevHash: record.prevHash,
    }),
  );
}

/** 创世哈希：哈希链的起点。固定值，不含时间戳。 */
export const GENESIS_HASH = '0'.repeat(64);

/**
 * 链头哈希：账本最后一条记录的哈希。
 */
export function chainHead(records) {
  if (!Array.isArray(records) || records.length === 0) return GENESIS_HASH;
  return recordHash(records[records.length - 1]);
}

// ── 账本 ────────────────────────────────────────────────────────────

/**
 * 创建一个空账本。
 */
export function createLedger(opts = {}) {
  return {
    v: 1,
    id: String(opts.id || 'default'),
    quorum: Number.isFinite(opts.quorum) ? opts.quorum : 1,
    // 审批人登记表：keyId → { publicKeyPem, label }
    approvers: opts.approvers ? { ...opts.approvers } : {},
    records: [],
  };
}

/**
 * 向账本追加一条审批，并接上哈希链。
 *
 * @param {object} ledger 账本
 * @param {object} approval createApproval 的输出
 * @returns {object} 新账本（不可变风格：返回新对象）
 */
export function appendApproval(ledger, approval) {
  if (!ledger || !Array.isArray(ledger.records)) {
    throw new TypeError('appendApproval 需要一个账本');
  }
  const prevHash = chainHead(ledger.records);
  const next = { ...approval, prevHash };
  return {
    ...ledger,
    records: [...ledger.records, next],
  };
}

/**
 * 校验账本自身的完整性（哈希链 + 签名）。
 *
 * 这就是「证据层」：门禁必须先确认账本没被改过，再谈审批状态。
 *
 * ⚠️ 哈希链单独用**查不出尾部截断**：把最后几条记录删掉，
 * 剩下的前缀依然是一条合法链（每条的 prevHash 都能对上）。
 * 所以链头必须由账本**外面**锚定 —— 这就是 expectedHead 参数的用途。
 * 锁文件把链头存在 ledger 之外（lock.head），
 * 审批记录追加时同步更新它，删记录就会导致对不上。
 *
 * @param {object} ledger
 * @param {string} [expectedHead] 期望的链头（从锁文件的外层锚点传入）
 * @returns {{trustworthy: boolean, chainOk: boolean, signaturesOk: boolean,
 *            brokenAt: number|null, issues: string[], validRecords: number}}
 */
export function verifyLedger(ledger, expectedHead) {
  const issues = [];
  if (!ledger || !Array.isArray(ledger.records)) {
    return {
      trustworthy: false, chainOk: false, signaturesOk: false,
      brokenAt: null, issues: ['账本结构非法：records 不是数组'], validRecords: 0,
    };
  }

  const approvers = ledger.approvers || {};
  let chainOk = true;
  let signaturesOk = true;
  let brokenAt = null;
  let validRecords = 0;

  let expectedPrev = GENESIS_HASH;
  for (let i = 0; i < ledger.records.length; i += 1) {
    const rec = ledger.records[i];

    // 1) 链式连接
    if (rec.prevHash !== expectedPrev) {
      chainOk = false;
      if (brokenAt === null) brokenAt = i;
      issues.push(`第 ${i + 1} 条记录的 prevHash 与上一条的哈希不匹配（记录被删除、插入或改写）`);
      // 链断了之后无法继续推断后续链关系，但仍继续验签名
      expectedPrev = rec.prevHash;
    } else {
      expectedPrev = recordHash(rec);
    }

    // 2) 签名
    const pem = approvers[rec.approver]?.publicKeyPem;
    if (!pem) {
      signaturesOk = false;
      if (brokenAt === null) brokenAt = i;
      issues.push(`第 ${i + 1} 条记录的审批人 ${rec.approver} 不在审批人登记表中`);
      continue;
    }
    const payload = approvalPayload(rec.change, rec.baseline, rec.ledger);
    if (!verifyApproval(pem, payload, rec.signature)) {
      signaturesOk = false;
      if (brokenAt === null) brokenAt = i;
      issues.push(`第 ${i + 1} 条记录的签名验不过（签名被改或公钥被换）`);
      continue;
    }
    if (keyId(pem) !== rec.approver) {
      signaturesOk = false;
      if (brokenAt === null) brokenAt = i;
      issues.push(`第 ${i + 1} 条记录声明的审批人 ${rec.approver} 与公钥指纹不符`);
      continue;
    }
    validRecords += 1;
  }

  // 链头锚点检查：查尾部截断
  if (expectedHead !== undefined && expectedHead !== null && expectedHead !== '') {
    const actualHead = chainHead(ledger.records);
    if (actualHead !== expectedHead) {
      chainOk = false;
      if (brokenAt === null) brokenAt = ledger.records.length;
      issues.push(
        `账本链头与锚点不符（期望 ${String(expectedHead).slice(0, 12)}…，实际 ${String(actualHead).slice(0, 12)}…）`
        + '—— 记录可能被截断或替换',
      );
    }
  }

  return {
    trustworthy: chainOk && signaturesOk,
    chainOk,
    signaturesOk,
    brokenAt,
    issues,
    validRecords,
  };
}

/**
 * 某次变更的审批状态。
 *
 * 状态取值：
 *   APPROVED      —— 有足够法定人数的有效签名，且基线匹配
 *   STALE         —— 有过批准，但基线不匹配（server 又改了一次）→ 旧批准作废
 *   QUORUM_MISSING —— 有有效签名但人数不够
 *   UNAPPROVED    —— 没有任何审批记录
 *
 * @param {object} ledger
 * @param {string} changeFp
 * @param {string} baselineFp 当前升级前的基线指纹
 * @param {number} [quorum] 覆盖账本默认值
 */
export function approvalStatus(ledger, changeFp, baselineFp, quorum) {
  const need = Number.isFinite(quorum) ? quorum : (ledger?.quorum ?? 1);
  // 账本结构非法时不能崩 —— 证据层会先把它判为不可信，
  // 但这一层也要能安全返回（门禁要继续跑完才能报出「证据不可信」）。
  const all = (Array.isArray(ledger?.records) ? ledger.records : [])
    .filter((r) => r && r.change === changeFp);

  if (all.length === 0) {
    return {
      status: 'UNAPPROVED',
      approvals: 0,
      need,
      approvers: [],
      stale: 0,
      reason: '这次变更没有任何审批记录',
    };
  }

  // 只统计验签通过的记录：签名坏了的不算票
  const approvers = ledger.approvers || {};
  const valid = [];
  let stale = 0;
  for (const rec of all) {
    const pem = approvers[rec.approver]?.publicKeyPem;
    if (!pem) continue;
    const payload = approvalPayload(rec.change, rec.baseline, rec.ledger);
    if (verifyApproval(pem, payload, rec.signature) && keyId(pem) === rec.approver) {
      if (baselineFp !== undefined && baselineFp !== null && rec.baseline !== baselineFp) {
        // 签名有效，但批的不是当前这一次升级 → 过期
        stale += 1;
        continue;
      }
      valid.push(rec);
    }
  }

  if (valid.length === 0) {
    return {
      status: 'STALE',
      approvals: 0,
      need,
      approvers: [],
      stale,
      reason: stale > 0
        ? `之前批准过，但 server 又改了一次（基线已变），旧批准不再适用`
        : '有审批记录，但没有一条能通过验签',
    };
  }

  // 同一把钥匙只能投一票（重复追加不算多票）
  const unique = [...new Set(valid.map((r) => r.approver))];

  if (unique.length >= need) {
    return {
      status: 'APPROVED',
      approvals: unique.length,
      need,
      approvers: unique.sort(),
      stale,
      reason: `已有 ${unique.length} 个独立审批人批准（需要 ${need}）`,
    };
  }
  return {
    status: 'QUORUM_MISSING',
    approvals: unique.length,
    need,
    approvers: unique.sort(),
    stale,
    reason: `只有 ${unique.length} 个独立审批人批准，法定人数是 ${need}`,
  };
}

/**
 * 列出账本里被批准过的全部变更指纹。
 */
export function approvedChanges(ledger) {
  const set = new Set();
  for (const rec of ledger?.records || []) set.add(rec.change);
  return set;
}

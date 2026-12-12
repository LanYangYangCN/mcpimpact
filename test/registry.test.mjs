import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  parseServerRef,
  normalizeEntry,
  compareVersionDesc,
  pickRemote,
  listServers,
  getServer,
  listVersions,
} from '../src/registry.mjs';

/** 构造一个假的 fetch，返回固定的 registry 载荷。 */
function fakeFetch(payload, opts = {}) {
  return async (url) => {
    if (opts.onCall) opts.onCall(url);
    return {
      ok: opts.ok !== false,
      status: opts.status || 200,
      statusText: opts.statusText || 'OK',
      json: async () => payload,
    };
  };
}

const SAMPLE = {
  servers: [
    {
      server: {
        name: 'io.example/payments',
        version: '1.2.0',
        description: '支付工具',
        remotes: [{ type: 'streamable-http', url: 'https://example.com/mcp' }],
      },
      _meta: {
        'io.modelcontextprotocol.registry/official': {
          status: 'active',
          isLatest: true,
          publishedAt: '2026-11-26T09:35:04Z',
        },
      },
    },
    {
      server: {
        name: 'io.example/payments',
        version: '1.1.0',
        remotes: [{ type: 'sse', url: 'https://example.com/sse' }],
      },
      _meta: {
        'io.modelcontextprotocol.registry/official': {
          status: 'active',
          isLatest: false,
        },
      },
    },
  ],
  metadata: { nextCursor: 'io.example/payments:1.1.0', count: 2 },
};

// ── 解析 ─────────────────────────────────────────────────────────────

test('parseServerRef 解析带版本与不带版本的标识', () => {
  assert.deepEqual(parseServerRef('io.example/payments'), { name: 'io.example/payments', version: null });
  assert.deepEqual(parseServerRef('io.example/payments@1.2.0'), { name: 'io.example/payments', version: '1.2.0' });
});

test('parseServerRef 对空输入抛错', () => {
  assert.throws(() => parseServerRef(''), TypeError);
});

test('normalizeEntry 规约 registry 条目', () => {
  const e = normalizeEntry(SAMPLE.servers[0]);
  assert.equal(e.name, 'io.example/payments');
  assert.equal(e.version, '1.2.0');
  assert.equal(e.isLatest, true);
  assert.equal(e.status, 'active');
  assert.equal(e.remotes.length, 1);
});

test('normalizeEntry 对残缺条目给出安全的默认值', () => {
  const e = normalizeEntry({});
  assert.equal(e.name, '');
  assert.deepEqual(e.remotes, []);
  assert.equal(e.isLatest, false);
});

test('normalizeEntry 对 null 不崩', () => {
  assert.equal(normalizeEntry(null).name, '');
});

// ── 版本比较 ─────────────────────────────────────────────────────────

test('compareVersionDesc 按版本号从新到旧排', () => {
  const versions = [
    { version: '1.1.0' }, { version: '2.0.0' }, { version: '1.2.0' }, { version: '1.10.0' },
  ];
  const sorted = versions.sort(compareVersionDesc);
  assert.deepEqual(sorted.map((v) => v.version), ['2.0.0', '1.10.0', '1.2.0', '1.1.0']);
});

test('compareVersionDesc 对预发布版本按 semver 规则排', () => {
  const sorted = [
    { version: '1.0.0-alpha' }, { version: '1.0.0' }, { version: '1.0.0-beta' },
  ].sort(compareVersionDesc);
  // 正式版最高，beta 次之，alpha 最低
  assert.deepEqual(sorted.map((v) => v.version), ['1.0.0', '1.0.0-beta', '1.0.0-alpha']);
});

test('compareVersionDesc 能区分 rc.1 与 rc.2', () => {
  const sorted = [
    { version: '2.4.0-rc.1' }, { version: '2.4.0-rc.2' },
  ].sort(compareVersionDesc);
  assert.deepEqual(sorted.map((v) => v.version), ['2.4.0-rc.2', '2.4.0-rc.1']);
});

test('compareVersionDesc 数字段低于字母段（semver 规则）', () => {
  const sorted = [
    { version: '1.0.0-1' }, { version: '1.0.0-alpha' },
  ].sort(compareVersionDesc);
  assert.deepEqual(sorted.map((v) => v.version), ['1.0.0-alpha', '1.0.0-1']);
});

test('compareVersionDesc 容忍 v 前缀', () => {
  assert.equal(compareVersionDesc({ version: 'v1.2.0' }, { version: '1.2.0' }), 0);
});

// ── 远端挑选 ─────────────────────────────────────────────────────────

test('pickRemote 优先选 streamable-http', () => {
  const e = normalizeEntry({
    server: { remotes: [{ type: 'sse', url: 'a' }, { type: 'streamable-http', url: 'b' }] },
  });
  assert.equal(pickRemote(e).url, 'b');
});

test('pickRemote 没有远端时返回 null', () => {
  assert.equal(pickRemote(normalizeEntry({})), null);
});

// ── 网络层 ───────────────────────────────────────────────────────────

test('listServers 解析 registry 响应', async () => {
  const res = await listServers({ fetchImpl: fakeFetch(SAMPLE), limit: 5 });
  assert.equal(res.servers.length, 2);
  assert.equal(res.cursor, 'io.example/payments:1.1.0');
});

test('listServers 把检索词放进 query', async () => {
  let seen = null;
  await listServers({ fetchImpl: fakeFetch(SAMPLE, { onCall: (u) => { seen = u; } }), search: 'payments' });
  assert.match(seen, /search=payments/);
});

test('getServer 精确匹配版本', async () => {
  const s = await getServer('io.example/payments@1.1.0', { fetchImpl: fakeFetch(SAMPLE) });
  assert.equal(s.version, '1.1.0');
});

test('getServer 不带版本时优先取 isLatest', async () => {
  const s = await getServer('io.example/payments', { fetchImpl: fakeFetch(SAMPLE) });
  assert.equal(s.version, '1.2.0');
  assert.equal(s.isLatest, true);
});

test('getServer 找不到时报错（不静默返回空）', async () => {
  await assert.rejects(
    () => getServer('io.other/nope', { fetchImpl: fakeFetch(SAMPLE) }),
    /没有找到/,
  );
});

test('getServer 指定不存在的版本时报错', async () => {
  await assert.rejects(
    () => getServer('io.example/payments@9.9.9', { fetchImpl: fakeFetch(SAMPLE) }),
    /没有/,
  );
});

test('listVersions 返回全部版本并按新到旧排', async () => {
  const versions = await listVersions('io.example/payments', { fetchImpl: fakeFetch(SAMPLE) });
  assert.equal(versions.length, 2);
  assert.equal(versions[0].version, '1.2.0');
});

test('registry 返回非 2xx 时报明确错误', async () => {
  await assert.rejects(
    () => listServers({ fetchImpl: fakeFetch({}, { ok: false, status: 503, statusText: 'Service Unavailable' }) }),
    /503/,
  );
});

test('registry 网络失败时报明确错误（含 URL）', async () => {
  await assert.rejects(
    () => listServers({ fetchImpl: async () => { throw new Error('ECONNREFUSED'); } }),
    /访问 MCP registry 失败/,
  );
});

test('registry 响应不是合法 JSON 时报错', async () => {
  await assert.rejects(
    () => listServers({
      fetchImpl: async () => ({ ok: true, status: 200, statusText: 'OK', json: async () => { throw new Error('bad json'); } }),
    }),
    /解析 MCP registry 响应失败/,
  );
});

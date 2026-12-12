import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync } from 'node:crypto';

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, '..', 'src', 'cli.mjs');
const FIXTURES = join(here, '..', 'examples', 'fixtures');

/** 运行 CLI，返回 { code, stdout, stderr }。 */
function runCli(args, opts = {}) {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      ...opts,
    });
    return { code: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      code: err.status === undefined ? 1 : err.status,
      stdout: err.stdout || '',
      stderr: err.stderr || '',
    };
  }
}

/** 造一个临时工作目录，测试结束自动清理。 */
function withTmp(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'mcpimpact-cli-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 写一把 Ed25519 私钥，返回 { privPath, pubPath }。 */
function writeKey(dir, name) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const privPath = join(dir, `${name}.key.pem`);
  const pubPath = join(dir, `${name}.pub.pem`);
  writeFileSync(privPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  writeFileSync(pubPath, publicKey.export({ type: 'spki', format: 'pem' }));
  return { privPath, pubPath };
}

const V1 = join(FIXTURES, 'gate-v1.json');
const V2 = join(FIXTURES, 'gate-v2.json');
const V3 = join(FIXTURES, 'gate-v3.json');
const TRACE = join(FIXTURES, 'gate-trace.json');

// ── lock ─────────────────────────────────────────────────────────────

test('CLI lock 创建锁文件并记录基线', () => {
  withTmp((dir) => {
    const lockPath = join(dir, 'lock.json');
    const res = runCli(['lock', '--old', V1, '--lock', lockPath, '--server', 'acme-pay-mcp', '--quorum', '2']);
    assert.equal(res.code, 0, res.stderr);
    assert.ok(existsSync(lockPath));
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
    assert.equal(lock.server, 'acme-pay-mcp');
    assert.equal(lock.quorum, 2);
    assert.equal(lock.baseline.length, 64);
    assert.deepEqual(lock.ledger.records, []);
  });
});

test('CLI lock 不覆盖已有审批记录', () => {
  withTmp((dir) => {
    const lockPath = join(dir, 'lock.json');
    const alice = writeKey(dir, 'alice');
    assert.equal(runCli(['lock', '--old', V1, '--lock', lockPath, '--server', 's', '--quorum', '1']).code, 0);
    assert.equal(runCli([
      'approve', '--old', V1, '--new', V2, '--lock', lockPath,
      '--key', alice.privPath, '--label', 'alice',
    ]).code, 0);
    const before = JSON.parse(readFileSync(lockPath, 'utf8'));
    assert.ok(before.ledger.records.length > 0);

    // 重新 lock（模拟重新 pin 基线）
    assert.equal(runCli(['lock', '--old', V1, '--lock', lockPath, '--server', 's']).code, 0);
    const after = JSON.parse(readFileSync(lockPath, 'utf8'));
    assert.equal(after.ledger.records.length, before.ledger.records.length);
  });
});

// ── approve ──────────────────────────────────────────────────────────

test('CLI approve 签署审批并把公钥写进锁文件（私钥不落盘）', () => {
  withTmp((dir) => {
    const lockPath = join(dir, 'lock.json');
    const alice = writeKey(dir, 'alice');
    runCli(['lock', '--old', V1, '--lock', lockPath, '--server', 's', '--quorum', '1']);
    const res = runCli([
      'approve', '--old', V1, '--new', V2, '--lock', lockPath,
      '--key', alice.privPath, '--label', 'alice', '--note', '已知悉',
    ]);
    assert.equal(res.code, 0, res.stderr);

    const raw = readFileSync(lockPath, 'utf8');
    assert.ok(!raw.includes('PRIVATE KEY'), '私钥不能进锁文件');
    const lock = JSON.parse(raw);
    assert.ok(lock.ledger.records.length > 0);
    assert.ok(Object.keys(lock.approvers).length > 0);
    // 备注不参与签名，但记在记录里
    assert.equal(lock.ledger.records[0].note, '已知悉');
  });
});

test('CLI approve 缺 --key 报用法错误（退出码 2）', () => {
  withTmp((dir) => {
    const lockPath = join(dir, 'lock.json');
    runCli(['lock', '--old', V1, '--lock', lockPath, '--server', 's']);
    const res = runCli(['approve', '--old', V1, '--new', V2, '--lock', lockPath]);
    assert.equal(res.code, 2);
    assert.match(res.stderr, /用法错误/);
  });
});

test('CLI approve 缺 --lock 报用法错误', () => {
  withTmp((dir) => {
    const alice = writeKey(dir, 'alice');
    const res = runCli(['approve', '--old', V1, '--new', V2, '--key', alice.privPath]);
    assert.equal(res.code, 2);
  });
});

test('CLI approve 的 --code 可重复指定', () => {
  withTmp((dir) => {
    const lockPath = join(dir, 'lock.json');
    const alice = writeKey(dir, 'alice');
    runCli(['lock', '--old', V1, '--lock', lockPath, '--server', 's', '--quorum', '1']);
    const res = runCli([
      'approve', '--old', V1, '--new', V2, '--lock', lockPath, '--key', alice.privPath,
      '--code', 'MC021', '--code', 'MC010',
    ]);
    assert.equal(res.code, 0, res.stderr);
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
    // 只批了两条规则码（每条一条记录）
    assert.equal(lock.ledger.records.length, 2);
  });
});

// ── gate ─────────────────────────────────────────────────────────────

test('CLI gate 无锁文件时发现未批准变更 → 退出码 1', () => {
  const res = runCli(['gate', '--old', V1, '--new', V2, '--trace', TRACE]);
  assert.equal(res.code, 1);
  assert.match(res.stdout, /门禁结论/);
  assert.match(res.stdout, /静默错误/);
});

test('CLI gate 法定人数不足 → 退出码 1', () => {
  withTmp((dir) => {
    const lockPath = join(dir, 'lock.json');
    const alice = writeKey(dir, 'alice');
    const bob = writeKey(dir, 'bob');
    runCli(['lock', '--old', V1, '--lock', lockPath, '--server', 's', '--quorum', '2']);
    runCli(['approve', '--old', V1, '--new', V2, '--lock', lockPath, '--key', alice.privPath]);
    const res = runCli(['gate', '--old', V1, '--new', V2, '--trace', TRACE, '--lock', lockPath]);
    assert.equal(res.code, 1);
    assert.match(res.stdout, /人数不足/);
  });
});

test('CLI gate 法定人数满足但影响未修复 → 仍然退出码 1', () => {
  withTmp((dir) => {
    const lockPath = join(dir, 'lock.json');
    const alice = writeKey(dir, 'alice');
    const bob = writeKey(dir, 'bob');
    runCli(['lock', '--old', V1, '--lock', lockPath, '--server', 's', '--quorum', '2']);
    runCli(['approve', '--old', V1, '--new', V2, '--lock', lockPath, '--key', alice.privPath]);
    runCli(['approve', '--old', V1, '--new', V2, '--lock', lockPath, '--key', bob.privPath]);
    const res = runCli(['gate', '--old', V1, '--new', V2, '--trace', TRACE, '--lock', lockPath]);
    // 关键断言：批准 ≠ 修好了
    assert.equal(res.code, 1);
    assert.match(res.stdout, /已批准，待修复/);
  });
});

test('CLI gate --fail-on none 一律放行', () => {
  withTmp((dir) => {
    const lockPath = join(dir, 'lock.json');
    const alice = writeKey(dir, 'alice');
    runCli(['lock', '--old', V1, '--lock', lockPath, '--server', 's']);
    runCli(['approve', '--old', V1, '--new', V2, '--lock', lockPath, '--key', alice.privPath]);
    const res = runCli([
      'gate', '--old', V1, '--new', V2, '--trace', TRACE, '--lock', lockPath, '--fail-on', 'none',
    ]);
    assert.equal(res.code, 0);
  });
});

test('CLI gate 账本被篡改 → 退出码 3（证据不可信，与 1 分开）', () => {
  withTmp((dir) => {
    const lockPath = join(dir, 'lock.json');
    const alice = writeKey(dir, 'alice');
    runCli(['lock', '--old', V1, '--lock', lockPath, '--server', 's']);
    runCli(['approve', '--old', V1, '--new', V2, '--lock', lockPath, '--key', alice.privPath]);

    // 篡改签名
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
    lock.ledger.records[0].signature = Buffer.alloc(64, 9).toString('base64');
    writeFileSync(lockPath, JSON.stringify(lock, null, 2));

    const res = runCli(['gate', '--old', V1, '--new', V2, '--trace', TRACE, '--lock', lockPath]);
    assert.equal(res.code, 3);
    assert.match(res.stdout, /证据不可信/);
  });
});

test('CLI gate server 又改了一次 → 批准过期', () => {
  withTmp((dir) => {
    const lockPath = join(dir, 'lock.json');
    const alice = writeKey(dir, 'alice');
    runCli(['lock', '--old', V1, '--lock', lockPath, '--server', 's']);
    runCli(['approve', '--old', V1, '--new', V2, '--lock', lockPath, '--key', alice.privPath]);

    // 换一个升级起点（server 在批准之后又变过）
    const res = runCli(['gate', '--old', V2, '--new', V3, '--trace', TRACE, '--lock', lockPath]);
    assert.equal(res.code, 1);
    assert.match(res.stdout, /未批准|过期/);
  });
});

test('CLI gate --format json 输出结构化结果', () => {
  const res = runCli(['gate', '--old', V1, '--new', V2, '--trace', TRACE, '--format', 'json']);
  assert.equal(res.code, 1);
  const data = JSON.parse(res.stdout);
  assert.ok(data.verdict);
  assert.ok(data.evidence);
  assert.ok(Array.isArray(data.rows));
  assert.ok(data.summary.totalChanges > 0);
});

test('CLI gate --format markdown 输出可贴 PR 的表格', () => {
  const res = runCli(['gate', '--old', V1, '--new', V2, '--trace', TRACE, '--format', 'markdown']);
  assert.equal(res.code, 1);
  assert.match(res.stdout, /## MCP 契约门禁/);
  assert.match(res.stdout, /\| 规则 \| 工具 \|/);
});

// ── ledger ───────────────────────────────────────────────────────────

test('CLI ledger 报告账本完整性', () => {
  withTmp((dir) => {
    const lockPath = join(dir, 'lock.json');
    const alice = writeKey(dir, 'alice');
    runCli(['lock', '--old', V1, '--lock', lockPath, '--server', 's']);
    runCli(['approve', '--old', V1, '--new', V2, '--lock', lockPath, '--key', alice.privPath]);

    const ok = runCli(['ledger', '--lock', lockPath]);
    assert.equal(ok.code, 0);
    assert.match(ok.stdout, /可信/);

    // 破坏哈希链
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
    lock.ledger.records = lock.ledger.records.slice(0, 1);
    writeFileSync(lockPath, JSON.stringify(lock, null, 2));
    const bad = runCli(['ledger', '--lock', lockPath]);
    assert.equal(bad.code, 3);
    assert.match(bad.stdout, /不可信/);
  });
});

test('CLI ledger 缺 --lock 报用法错误', () => {
  const res = runCli(['ledger']);
  assert.equal(res.code, 2);
});

// ── registry ─────────────────────────────────────────────────────────

test('CLI registry 缺参数报用法错误', () => {
  const res = runCli(['registry']);
  assert.equal(res.code, 2);
  assert.match(res.stderr, /用法错误/);
});

test('CLI registry 网络失败时明确报错（不静默跳过）', () => {
  // 用一个必然连不通的地址
  const res = runCli(['registry', 'io.example/nope', '--base-url', 'http://127.0.0.1:1'], { timeout: 20000 });
  assert.equal(res.code, 2);
  assert.match(res.stderr, /registry/);
});

// ── 通用 ─────────────────────────────────────────────────────────────

test('CLI 未知子命令返回退出码 2', () => {
  const res = runCli(['nope']);
  assert.equal(res.code, 2);
});

test('CLI --help 返回 0 并列出新增子命令', () => {
  const res = runCli(['--help']);
  assert.equal(res.code, 0);
  assert.match(res.stdout, /gate/);
  assert.match(res.stdout, /approve/);
  assert.match(res.stdout, /ledger/);
  assert.match(res.stdout, /registry/);
});

test('CLI 缺文件报用法错误而不是崩溃', () => {
  const res = runCli(['gate', '--old', '/nonexistent/x.json', '--new', V2]);
  assert.equal(res.code, 2);
  assert.match(res.stderr, /用法错误/);
});

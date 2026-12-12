import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';

import { normalizeSurface } from '../src/surface.mjs';
import { normalizeTrace } from '../src/trace.mjs';
import { detectChanges } from '../src/changes.mjs';
import {
  createApproval,
  appendApproval,
  createLedger,
  changeFingerprint,
  surfaceFingerprint,
  keyId,
} from '../src/ledger.mjs';
import { createLock, normalizeLock, baselineMatches, withLedger, lockDigest } from '../src/lockfile.mjs';
import {
  evaluateGate,
  gateExitCode,
  EVIDENCE,
  APPROVAL,
  IMPACT,
  VERDICT,
} from '../src/gate.mjs';

const surface = (tools, version = '1') =>
  normalizeSurface({ serverInfo: { name: 'srv', version }, tools });

const traceOf = (calls) => normalizeTrace(calls);

function makeKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    priv: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    pub: publicKey.export({ type: 'spki', format: 'pem' }),
  };
}

/** 造一个「量纲漂移 + 新增必填参数 + 删无用工具」的升级。 */
const OLD_TOOLS = [
  {
    name: 'refund',
    description: '退款。amount 为退款金额（元）。',
    inputSchema: {
      type: 'object',
      properties: { amount: { type: 'number', description: '退款金额（元）' } },
      required: ['amount'],
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'unused_tool',
    description: '没人用的工具。',
    inputSchema: { type: 'object', properties: {}, required: [] },
    annotations: { readOnlyHint: true },
  },
];

const NEW_TOOLS = [
  {
    name: 'refund',
    description: '退款。amount 为退款金额（元）。',
    inputSchema: {
      type: 'object',
      properties: {
        amount: { type: 'number', description: '退款金额（分）' },
        idempotency_key: { type: 'string', description: '幂等键' },
      },
      required: ['amount', 'idempotency_key'],
    },
    annotations: { readOnlyHint: false },
  },
];

const CALLS = [{ id: 'c1', tool: 'refund', args: { amount: 120 }, agent: 'bot' }];

/** 建一个带审批的锁文件。 */
function lockWithApprovals({ oldSurface, changes, quorum = 1, keys }) {
  const baselineFp = surfaceFingerprint(oldSurface);
  let ledger = createLedger({
    id: 'srv',
    quorum,
    approvers: Object.fromEntries(keys.map((k) => [keyId(k.pub), { publicKeyPem: k.pub }])),
  });
  for (const change of changes) {
    const fp = changeFingerprint(change);
    for (const k of keys) {
      ledger = appendApproval(ledger, createApproval({
        privateKeyPem: k.priv, changeFp: fp, baselineFp, ledgerId: 'srv',
      }));
    }
  }
  const lock = createLock({ server: 'srv', baselineSurface: oldSurface, quorum });
  return withLedger(lock, ledger);
}

// ── 三层结论 ─────────────────────────────────────────────────────────

test('gate：无锁文件时影响层仍能算出来', () => {
  const result = evaluateGate({
    oldSurface: surface(OLD_TOOLS),
    newSurface: surface(NEW_TOOLS),
    trace: traceOf(CALLS),
  });
  assert.equal(result.verdict, VERDICT.BLOCKED);
  assert.equal(result.evidence.trusted, true);
  assert.equal(result.summary.silent, 1);      // 量纲漂移
  assert.equal(result.summary.blocking, 1);    // 新增必填参数
  assert.equal(result.summary.nonImpacting, 1); // 删掉没人用的工具
});

test('gate：与我无关的变更不阻断', () => {
  const result = evaluateGate({
    oldSurface: surface(OLD_TOOLS),
    newSurface: surface([...NEW_TOOLS, {
      name: 'brand_new',
      description: '全新工具。',
      inputSchema: { type: 'object', properties: {}, required: [] },
    }]),
    trace: traceOf(CALLS),
  });
  const row = result.rows.find((r) => r.code === 'MC002');
  assert.equal(row.impact, IMPACT.NON_IMPACTING);
  assert.equal(row.needsApproval, false);
});

test('gate：审批层不能替代影响层（已批准但未修复仍阻断）', () => {
  const oldS = surface(OLD_TOOLS);
  const newS = surface(NEW_TOOLS);
  const changes = detectChanges(oldS, newS);
  const a = makeKey();
  const lock = lockWithApprovals({ oldSurface: oldS, changes, quorum: 1, keys: [a] });

  const result = evaluateGate({ oldSurface: oldS, newSurface: newS, trace: traceOf(CALLS), lock });
  // 3 条变更全被签了（量纲漂移 + 新增必填参数 + 删工具），所以 approved = 3
  assert.equal(result.summary.approved, 3);
  // 但只有 2 条真的打得到我的调用 → 进入「已批准待修复」
  assert.equal(result.blockers.length, 0);
  assert.equal(result.warnings.length, 2);
  // 关键：批准了但影响没修 → 仍然阻断
  assert.equal(result.verdict, VERDICT.BLOCKED);
  assert.equal(gateExitCode(result), 1);
});

test('gate：blockUntilFixed=false 时已批准的放行', () => {
  const oldS = surface(OLD_TOOLS);
  const newS = surface(NEW_TOOLS);
  const changes = detectChanges(oldS, newS);
  const a = makeKey();
  const lock = lockWithApprovals({ oldSurface: oldS, changes, quorum: 1, keys: [a] });

  const result = evaluateGate({
    oldSurface: oldS, newSurface: newS, trace: traceOf(CALLS), lock,
    policy: { blockUntilFixed: false },
  });
  assert.equal(result.verdict, VERDICT.PASS);
  assert.equal(gateExitCode(result), 0);
});

test('gate：审批层状态正确区分四种取值', () => {
  const oldS = surface(OLD_TOOLS);
  const newS = surface(NEW_TOOLS);
  const changes = detectChanges(oldS, newS);
  const a = makeKey();
  const b = makeKey();

  // 未批准
  let result = evaluateGate({ oldSurface: oldS, newSurface: newS, trace: traceOf(CALLS) });
  assert.equal(result.rows.find((r) => r.code === 'MC021').approval, APPROVAL.UNAPPROVED);

  // 人数不足
  let lock = lockWithApprovals({ oldSurface: oldS, changes, quorum: 2, keys: [a] });
  result = evaluateGate({ oldSurface: oldS, newSurface: newS, trace: traceOf(CALLS), lock });
  assert.equal(result.rows.find((r) => r.code === 'MC021').approval, APPROVAL.QUORUM_MISSING);

  // 已批准
  lock = lockWithApprovals({ oldSurface: oldS, changes, quorum: 2, keys: [a, b] });
  result = evaluateGate({ oldSurface: oldS, newSurface: newS, trace: traceOf(CALLS), lock });
  assert.equal(result.rows.find((r) => r.code === 'MC021').approval, APPROVAL.APPROVED);
});

test('gate：server 又改了一次 → 旧批准过期（STALE）', () => {
  const oldS = surface(OLD_TOOLS);
  const newS = surface(NEW_TOOLS);
  const changes = detectChanges(oldS, newS);
  const a = makeKey();
  const lock = lockWithApprovals({ oldSurface: oldS, changes, quorum: 1, keys: [a] });

  // 换个升级起点（server 在批准之后又变过）→ 基线不匹配
  const shiftedOld = surface([...OLD_TOOLS, {
    name: 'appeared_later',
    description: '后来才有的工具。',
    inputSchema: { type: 'object', properties: {}, required: [] },
  }]);
  const result = evaluateGate({ oldSurface: shiftedOld, newSurface: newS, trace: traceOf(CALLS), lock });
  const row = result.rows.find((r) => r.code === 'MC021');
  assert.equal(row.approval, APPROVAL.STALE);
  assert.equal(result.verdict, VERDICT.BLOCKED);
});

test('gate：证据不可信时结论是 EVIDENCE_UNTRUSTED，退出码 3', () => {
  const oldS = surface(OLD_TOOLS);
  const newS = surface(NEW_TOOLS);
  const changes = detectChanges(oldS, newS);
  const a = makeKey();
  const lock = lockWithApprovals({ oldSurface: oldS, changes, quorum: 1, keys: [a] });

  // 篡改签名
  const broken = {
    ...lock,
    ledger: {
      ...lock.ledger,
      records: lock.ledger.records.map((r, i) =>
        i === 0 ? { ...r, signature: Buffer.alloc(64, 3).toString('base64') } : r),
    },
  };
  const result = evaluateGate({ oldSurface: oldS, newSurface: newS, trace: traceOf(CALLS), lock: broken });
  assert.equal(result.evidence.trusted, false);
  assert.equal(result.verdict, VERDICT.EVIDENCE_UNTRUSTED);
  assert.equal(gateExitCode(result), 3);
  assert.equal(gateExitCode(result, { failOn: 'none' }), 0);
});

test('gate：证据不可信优先于其它结论（不返回 1）', () => {
  const oldS = surface(OLD_TOOLS);
  const newS = surface(NEW_TOOLS);
  const lock = createLock({ server: 'srv', baselineSurface: oldS, quorum: 1 });
  // 账本结构非法
  const broken = { ...lock, ledger: { ...lock.ledger, records: 'not-an-array' } };
  const result = evaluateGate({ oldSurface: oldS, newSurface: newS, trace: traceOf(CALLS), lock: broken });
  assert.equal(gateExitCode(result), 3);
});

test('gate：fail-on 模式生效', () => {
  const oldS = surface(OLD_TOOLS);
  const newS = surface(NEW_TOOLS);
  const result = evaluateGate({ oldSurface: oldS, newSurface: newS, trace: traceOf(CALLS) });
  assert.equal(gateExitCode(result, { failOn: 'any' }), 1);
  assert.equal(gateExitCode(result, { failOn: 'blocking' }), 1);
  assert.equal(gateExitCode(result, { failOn: 'silent' }), 1);
  assert.equal(gateExitCode(result, { failOn: 'none' }), 0);
});

test('gate：without-lock=closed 时没有锁文件一律阻断', () => {
  const oldS = surface(OLD_TOOLS);
  const newS = surface(NEW_TOOLS);
  const result = evaluateGate({
    oldSurface: oldS, newSurface: newS, trace: traceOf(CALLS),
    policy: { withoutLock: 'closed' },
  });
  assert.equal(result.verdict, VERDICT.BLOCKED);
});

test('gate：without-lock=open（默认）时没有锁文件不因缺基线而阻断', () => {
  const oldS = surface(OLD_TOOLS);
  const newS = surface(NEW_TOOLS);
  const result = evaluateGate({
    oldSurface: oldS, newSurface: newS, trace: traceOf(CALLS),
    policy: { withoutLock: 'open' },
  });
  // 仍然会因为「有影响」而阻断，但不是因为「没有锁文件」
  assert.equal(result.summary.blockerCount, 2);
});

test('gate：噪声比反映「与我无关的变更占比」', () => {
  const result = evaluateGate({
    oldSurface: surface(OLD_TOOLS),
    newSurface: surface(NEW_TOOLS),
    trace: traceOf(CALLS),
  });
  assert.ok(result.summary.noiseRatio > 0);
  assert.ok(result.summary.noiseRatio < 1);
});

test('gate：没有 trace 时不崩溃，影响层全部算作与我无关', () => {
  const result = evaluateGate({
    oldSurface: surface(OLD_TOOLS),
    newSurface: surface(NEW_TOOLS),
  });
  assert.equal(result.summary.nonImpacting, result.summary.totalChanges);
  assert.equal(result.verdict, VERDICT.PASS);
});

test('gate：结果里 rows 稳定排序（影响 → 审批 → 规则码 → 工具名）', () => {
  const result = evaluateGate({
    oldSurface: surface(OLD_TOOLS),
    newSurface: surface(NEW_TOOLS),
    trace: traceOf(CALLS),
  });
  const rank = { [IMPACT.SILENT]: 0, [IMPACT.BLOCKING]: 1, [IMPACT.NON_IMPACTING]: 2 };
  for (let i = 1; i < result.rows.length; i += 1) {
    const prev = result.rows[i - 1];
    const cur = result.rows[i];
    assert.ok(rank[prev.impact] <= rank[cur.impact], '影响层排序不对');
  }
});

test('gate：同一份输入两次求值结果完全一致（确定性）', () => {
  const args = {
    oldSurface: surface(OLD_TOOLS),
    newSurface: surface(NEW_TOOLS),
    trace: traceOf(CALLS),
  };
  const a = evaluateGate(args);
  const b = evaluateGate(args);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
});

// ── 锁文件 ───────────────────────────────────────────────────────────

test('lock：基线指纹随工具表面变化', () => {
  const s1 = surface(OLD_TOOLS);
  const s2 = surface(NEW_TOOLS);
  const lock = createLock({ server: 'srv', baselineSurface: s1 });
  assert.equal(lock.baseline, surfaceFingerprint(s1));
  assert.notEqual(lock.baseline, surfaceFingerprint(s2));
});

test('lock：baselineMatches 检出基线漂移', () => {
  const s1 = surface(OLD_TOOLS);
  const s2 = surface(NEW_TOOLS);
  const lock = createLock({ server: 'srv', baselineSurface: s1 });
  assert.equal(baselineMatches(lock, s1).matches, true);
  const res = baselineMatches(lock, s2);
  assert.equal(res.matches, false);
  assert.match(res.reason, /基线/);
});

test('lock：没有基线时 baselineMatches 说清楚原因', () => {
  const lock = { baseline: '' };
  const res = baselineMatches(lock, surface(OLD_TOOLS));
  assert.equal(res.matches, false);
  assert.match(res.reason, /没有记录基线/);
});

test('lock：normalizeLock 补齐缺失字段', () => {
  const lock = normalizeLock({});
  assert.equal(lock.v, 1);
  assert.equal(lock.server, 'unknown');
  assert.deepEqual(lock.approvers, {});
  assert.deepEqual(lock.ledger.records, []);
});

test('lock：withLedger 合并审批人登记表', () => {
  const a = makeKey();
  let ledger = createLedger({ id: 'srv', approvers: { [keyId(a.pub)]: { publicKeyPem: a.pub } } });
  ledger = appendApproval(ledger, createApproval({
    privateKeyPem: a.priv, changeFp: 'fp', baselineFp: 'B', ledgerId: 'srv',
  }));
  const lock = withLedger(createLock({ server: 'srv' }), ledger);
  assert.ok(lock.approvers[keyId(a.pub)]);
  assert.ok(lock.ledger.approvers[keyId(a.pub)]);
});

test('lock：lockDigest 对内容敏感', () => {
  const lock = createLock({ server: 'srv', baselineSurface: surface(OLD_TOOLS) });
  const other = createLock({ server: 'other', baselineSurface: surface(OLD_TOOLS) });
  assert.notEqual(lockDigest(lock), lockDigest(other));
});

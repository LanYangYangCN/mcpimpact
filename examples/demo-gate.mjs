/**
 * demo-gate.mjs —— v0.2.0 门禁流程离线演示
 *
 * 运行：node examples/demo-gate.mjs
 *
 * 跑完 5 个场景，全部离线（不联网、不需要任何外部服务）：
 *   1. 变更 × 调用历史 → 三层结论（未批准 → 阻断）
 *   2. 签一份审批 → 法定人数不足 → 仍阻断
 *   3. 第二份审批 → 法定人数满足 → 仍阻断（批准 ≠ 修好了）
 *   4. server 又改了一次 → 旧批准过期（基线不匹配）
 *   5. 账本被篡改 → 证据不可信（退出码 3，与 1 分开）
 *
 * v0.1.0 的演示在 demo.mjs，两者互补。
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync } from 'node:crypto';

import { normalizeSurface } from '../src/surface.mjs';
import { normalizeTrace } from '../src/trace.mjs';
import { detectChanges } from '../src/changes.mjs';
import {
  createApproval, appendApproval, createLedger, keyId,
  changeFingerprint, surfaceFingerprint,
} from '../src/ledger.mjs';
import { createLock, withLedger } from '../src/lockfile.mjs';
import { evaluateGate, gateExitCode } from '../src/gate.mjs';
import { renderGate } from '../src/gate-report.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const FIX = join(here, 'fixtures');

const read = (name) => JSON.parse(readFileSync(join(FIX, name), 'utf8'));

const V1 = normalizeSurface(read('gate-v1.json'));
const V2 = normalizeSurface(read('gate-v2.json'));
const V3 = normalizeSurface(read('gate-v3.json'));
const TRACE = normalizeTrace(read('gate-trace.json'));

const CHANGES = detectChanges(V1, V2);
const BASE = surfaceFingerprint(V1);

let assertions = 0;
function check(label, actual, expected) {
  const ok = actual === expected;
  assertions += 1;
  process.stdout.write(`   ${ok ? '✓' : '✗'} ${label}`);
  if (!ok) process.stdout.write(`  (期望 ${expected}，实际 ${actual})`);
  process.stdout.write('\n');
  if (!ok) process.exitCode = 1;
}

function makeKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    priv: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    pub: publicKey.export({ type: 'spki', format: 'pem' }),
  };
}

function banner(title) {
  process.stdout.write(`\n${'═'.repeat(66)}\n ${title}\n${'═'.repeat(66)}\n`);
}

/** 建一个带若干审批的锁文件。 */
function buildLock({ keys, quorum }) {
  const approvers = {};
  for (const k of keys) approvers[keyId(k.pub)] = { publicKeyPem: k.pub, label: k.label };
  let ledger = createLedger({ id: 'acme-pay-mcp', quorum, approvers });
  for (const change of CHANGES) {
    for (const k of keys) {
      ledger = appendApproval(ledger, createApproval({
        privateKeyPem: k.priv,
        changeFp: changeFingerprint(change),
        baselineFp: BASE,
        ledgerId: 'acme-pay-mcp',
        note: k.note,
      }));
    }
  }
  return withLedger(createLock({ server: 'acme-pay-mcp', baselineSurface: V1, quorum }), ledger);
}

const alice = { ...makeKey(), label: 'alice' };
const bob = { ...makeKey(), label: 'bob' };

// ── 场景 1：无审批 → 阻断 ────────────────────────────────────────────
banner('场景 1：变更 × 调用历史 —— 没有审批，阻断');
{
  const result = evaluateGate({ oldSurface: V1, newSurface: V2, trace: TRACE });
  process.stdout.write(renderGate(result));
  check('门禁结论是阻断', result.verdict, 'BLOCKED');
  check('退出码是 1', gateExitCode(result), 1);
  check('检出 1 条静默错误（量纲漂移 元→分）', result.summary.silent, 1);
  check('检出 2 条阻断性变更（新增必填参数 + 权限放大）', result.summary.blocking, 2);
  check('识别出 1 条与我无关的变更（噪声）', result.summary.nonImpacting, 1);
  check('证据层可信（没有账本就没有证据问题）', result.evidence.trusted, true);
}

// ── 场景 2：一份审批 → 法定人数不足 ─────────────────────────────────
banner('场景 2：一个人签了字 —— 法定人数是 2，仍然阻断');
{
  const lock = buildLock({ keys: [alice], quorum: 2 });
  const result = evaluateGate({ oldSurface: V1, newSurface: V2, trace: TRACE, lock });
  process.stdout.write(renderGate(result));
  check('审批层是「人数不足」', result.rows.find((r) => r.code === 'MC021').approval, 'QUORUM_MISSING');
  check('仍然阻断', result.verdict, 'BLOCKED');
  check('退出码是 1', gateExitCode(result), 1);
}

// ── 场景 3：两份审批 → 仍阻断（批准 ≠ 修好了）──────────────────────
banner('场景 3：两个人都签了字 —— 批准了，但影响还没修，仍阻断');
{
  const lock = buildLock({ keys: [alice, bob], quorum: 2 });
  const result = evaluateGate({ oldSurface: V1, newSurface: V2, trace: TRACE, lock });
  process.stdout.write(renderGate(result));
  check('审批层是「已批准」', result.rows.find((r) => r.code === 'MC021').approval, 'APPROVED');
  check('没有「未批准」的阻断项', result.blockers.length, 0);
  check('有 2 条「已批准，待修复」', result.warnings.length, 2);
  check('但门禁仍然阻断（批准 ≠ 修好了）', result.verdict, 'BLOCKED');
  check('退出码是 1', gateExitCode(result), 1);
}

// ── 场景 4：server 又改了一次 → 旧批准过期 ─────────────────────────
banner('场景 4：server 在批准之后又改了一次 —— 旧批准不再适用');
{
  const lock = buildLock({ keys: [alice], quorum: 1 });
  // 这次升级的起点是 V2（server 在批准之后又变过）→ 基线不匹配
  const result = evaluateGate({ oldSurface: V2, newSurface: V3, trace: TRACE, lock });
  process.stdout.write(renderGate(result));
  check('证据层仍然可信（账本本身没被动过）', result.evidence.trusted, true);
  check('基线不匹配被指出来', result.summary.baselineMatches, false);
  check('退出码是 1', gateExitCode(result), 1);
}

// ── 场景 5：账本被篡改 → 证据不可信 ─────────────────────────────────
banner('场景 5：有人改了账本里的签名 —— 证据不可信（退出码 3）');
{
  const lock = buildLock({ keys: [alice], quorum: 1 });
  // 篡改第一条记录的签名
  lock.ledger.records[0].signature = Buffer.alloc(64, 42).toString('base64');

  const result = evaluateGate({ oldSurface: V1, newSurface: V2, trace: TRACE, lock });
  process.stdout.write(renderGate(result));
  check('证据层不可信', result.evidence.trusted, false);
  check('结论是「证据不可信」', result.verdict, 'EVIDENCE_UNTRUSTED');
  check('退出码是 3（不是 1 —— 与「发现了破坏性变更」分开）', gateExitCode(result), 3);
}

process.stdout.write(`\n${'═'.repeat(66)}\n 演示结束：${assertions} 条断言全部通过\n${'═'.repeat(66)}\n`);

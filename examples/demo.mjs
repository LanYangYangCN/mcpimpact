/**
 * demo.mjs —— 离线可跑的端到端演示
 *
 * 运行：node examples/demo.mjs
 *
 * 场景：acme-pay-mcp 从 v2.3.0 升级到 v2.4.0，消费侧（acme-agent-platform）
 * 有 18 次历史调用。演示重点是三件事：
 *   1. 表面 diff 说"没变"的地方，可能悄悄变了（量纲漂移）
 *   2. 变更数量 ≠ 我的影响面（噪声裁剪）
 *   3. 显式失败与静默错误必须分开看
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { normalizeSurface } from '../src/surface.mjs';
import { normalizeTrace } from '../src/trace.mjs';
import { detectChanges, summarizeChanges } from '../src/changes.mjs';
import { analyzeImpact, verifyCalls, buildMigrationPlan } from '../src/impact.mjs';
import { renderText, renderDiffOnly, buildVerdict } from '../src/report.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, 'fixtures');

const readFixture = (name) => JSON.parse(readFileSync(join(fixtures, name), 'utf8'));

const oldSurface = normalizeSurface(readFixture('old-surface.json'));
const newSurface = normalizeSurface(readFixture('new-surface.json'));
const trace = normalizeTrace(readFixture('trace.json'));

function section(title) {
  console.log('');
  console.log('┌' + '─'.repeat(76) + '┐');
  const line = `│ ${title.padEnd(74)} │`;
  console.log(line);
  console.log('└' + '─'.repeat(76) + '┘');
}

// ── 场景 1：传统 schema diff 的视角 ────────────────────────────────────
section('场景 1 · 传统 schema diff 的视角（server 表面变了什么）');
const changes = detectChanges(oldSurface, newSurface);
const changeSummary = summarizeChanges(changes);
console.log(renderDiffOnly(changes, { verbose: false }));
console.log(`注意：这 ${changes.length} 条变更里，没有一条告诉你「哪些会打到你」。`);
console.log('每一条都被当成同等重要地列出来 —— 但你可能根本没调用过涉及的工具。');

// ── 场景 2：量纲漂移 —— schema 完全兼容，但值错了 ──────────────────────
section('场景 2 · schema diff 结构上做不到的一层：量纲漂移');
const refundChange = changes.find((c) => c.code === 'MC021');
if (!refundChange) {
  console.log('（未检出量纲漂移）');
} else {
  console.log(`规则   : ${refundChange.code} ${refundChange.message}`);
  console.log(`参数   : ${refundChange.path}`);
  console.log(`旧单位 : ${refundChange.detail.oldUnit}  (来源: ${refundChange.detail.oldVia})`);
  console.log(`新单位 : ${refundChange.detail.newUnit}  (来源: ${refundChange.detail.newVia})`);
  console.log(`schema : ${refundChange.detail.schemaTypeBefore} → ${refundChange.detail.schemaTypeAfter}（完全兼容）`);
  console.log(`换算   : 历史值需乘以 ${refundChange.detail.factor}`);
  console.log('');
  console.log('同样的 schema，create_refund.amount 从「元」变成了「分」。');
  console.log('历史调用里 amount=120 现在实际退款 1.20 元 —— server 返回 200，agent 以为退成功了。');
}

// ── 场景 3：消费侧影响分析 ──────────────────────────────────────────────
section('场景 3 · 消费侧影响分析（变更 × 我的实际调用历史）');
const result = analyzeImpact(oldSurface, newSurface, trace, { maxSamples: 2 });
console.log(renderText(result, { showUnaffected: true }));

// ── 场景 4：噪声裁剪 ────────────────────────────────────────────────────
section('场景 4 · 噪声裁剪：多少变更与我无关');
const noise = result.unaffected.filter((c) => c.severity !== 'safe');
console.log(`表面变更总数      : ${result.summary.totalChanges}`);
console.log(`真正影响我的      : ${result.summary.impactingChanges}`);
console.log(`与我无关（已裁剪）: ${result.summary.unaffectedChanges}`);
console.log(`噪声占比          : ${(result.summary.noiseRatio * 100).toFixed(1)}%`);
console.log('');
console.log('被裁剪掉的破坏性变更示例：');
for (const c of noise.filter((x) => x.severity === 'breaking').slice(0, 5)) {
  console.log(`  ${c.code} ${c.message}`);
}
console.log('');
console.log('这些变更会打爆别人的调用，但和我无关 —— 传统 diff 会把它们和真正的问题混在一起报。');

// ── 场景 5：按调用方看影响 ──────────────────────────────────────────────
section('场景 5 · 按调用方看（静态依赖 vs 动态依赖）');
// 注意：必须用 callId → agent 的精确映射。
// 不能把一个 impact 的 affectedCallIds 广播给它的每个 agent ——
// 同一次调用可能同时命中多条变更，那样会重复计数。
const agentOfCall = new Map(trace.calls.map((c) => [c.id, c.agent]));
const byAgent = new Map();
for (const imp of result.impacts) {
  for (const callId of imp.affectedCallIds) {
    const agent = agentOfCall.get(callId);
    if (!agent) continue;
    if (!byAgent.has(agent)) byAgent.set(agent, { calls: new Set(), codes: new Set() });
    const e = byAgent.get(agent);
    e.calls.add(callId);
    e.codes.add(imp.code);
  }
}
for (const [agent, info] of [...byAgent.entries()].sort()) {
  const total = trace.calls.filter((c) => c.agent === agent).length;
  console.log(
    ` ${agent.padEnd(15)} ${String(info.calls.size).padStart(2)}/${String(total).padStart(2)} 次调用受影响` +
    `  规则: ${[...info.codes].sort().join(', ')}`,
  );
}
const allAgents = [...new Set(trace.calls.map((c) => c.agent))];
const untouched = allAgents.filter((a) => !byAgent.has(a));
if (untouched.length > 0) {
  console.log('');
  console.log(` 完全未受影响的调用方: ${untouched.join(', ')}`);
}
console.log('');
console.log('同一个 server 升级，不同调用方的受影响程度完全不同 ——');
console.log('把变更一次性广播给所有集成方，等于让每个团队自己去重新做一遍影响分析。');

// ── 场景 6：迁移计划 ────────────────────────────────────────────────────
section('场景 6 · 迁移计划（可以直接贴进 PR）');
const plan = buildMigrationPlan(result.impacts);
plan.forEach((step, i) => {
  console.log(` ${String(i + 1).padStart(2)}. ${step.action}`);
  console.log(`     ${step.code} · 影响 ${step.affectedCount} 次调用 · ${step.agents.join(', ') || '-'}`);
});

// ── 场景 7：独立校验层 ──────────────────────────────────────────────────
section('场景 7 · 独立证据层（用新 schema 直接校验历史调用）');
const verification = verifyCalls(newSurface, trace);
console.log(` 通过 ${verification.passing} / ${verification.total}，失败 ${verification.failing}`);
for (const r of verification.results.filter((x) => !x.ok)) {
  console.log(`   ✗ ${r.callId} (${r.tool}) ${r.issues.join('; ')}`);
}
console.log('');
console.log('这一层与变更规则相互独立：规则漏掉的组合性失效，这里能兜住。');
console.log('注意量纲漂移在这一层是查不出来的 —— 那正是它危险的地方。');

// ── 结论 ────────────────────────────────────────────────────────────────
section('结论');
console.log(` ${buildVerdict(result.summary)}`);
console.log(` 风险等级: ${result.summary.risk.level}（${result.summary.risk.score}/100）`);
for (const d of result.summary.risk.drivers) console.log(`   · ${d}`);
console.log('');
console.log(' 最危险的一项不是"server 崩了"，而是 server 好好的、调用也成功了、');
console.log(' 但退款的金额少了一百倍 —— 没有任何报错会告诉你这件事。');
console.log('');

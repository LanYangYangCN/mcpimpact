import { test } from 'node:test';
import assert from 'node:assert/strict';

import { normalizeSurface } from '../src/surface.mjs';
import { normalizeTrace } from '../src/trace.mjs';
import {
  analyzeImpact,
  applyChangeToCall,
  verifyCalls,
  computeRisk,
  buildMigrationPlan,
  actionFor,
  riskOf,
} from '../src/impact.mjs';

const surface = (tools) => normalizeSurface({ serverInfo: { name: 'srv', version: '1' }, tools });
const traceOf = (calls) => normalizeTrace(calls);

/** 找到指定规则码的影响项。 */
const pick = (result, code) => result.impacts.filter((i) => i.code === code);

// ── 影响面裁剪 ─────────────────────────────────────────────────────────

test('影响面裁剪：从未被调用的工具上的破坏性变更不进 impacts', () => {
  const oldS = surface([
    { name: 'used', inputSchema: { type: 'object', properties: { a: { type: 'string' } } } },
    { name: 'unused', inputSchema: { type: 'object', properties: { a: { type: 'string' } } } },
  ]);
  const newS = surface([
    { name: 'used', inputSchema: { type: 'object', properties: { a: { type: 'string' } } } },
    { name: 'unused', inputSchema: { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } }, required: ['b'] } },
  ]);
  const trace = traceOf([{ id: 'c1', tool: 'used', args: { a: 'x' } }]);
  const result = analyzeImpact(oldS, newS, trace);

  assert.equal(pick(result, 'MC010').length, 0, '未使用工具的变更不进 impacts');
  const cut = result.unaffected.filter((c) => c.code === 'MC010');
  assert.equal(cut.length, 1, '但要出现在已裁剪列表里');
  assert.equal(cut[0].tool, 'unused');
  assert.ok(result.summary.noiseRatio > 0);
});

test('影响面裁剪：变更总数 = 影响到我的 + 与我无关的', () => {
  const oldS = surface([{ name: 't', inputSchema: { type: 'object', properties: { a: { type: 'string' } } } }]);
  const newS = surface([{ name: 't', inputSchema: { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } }, required: ['b'] } }]);
  const trace = traceOf([{ id: 'c1', tool: 't', args: { a: 'x' } }]);
  const result = analyzeImpact(oldS, newS, trace);
  assert.equal(
    result.summary.totalChanges,
    result.summary.impactingChanges + result.summary.unaffectedChanges,
  );
});

// ── 实例级定位 ─────────────────────────────────────────────────────────

test('实例级定位：MC010 只命中缺少该参数的调用', () => {
  const oldS = surface([{ name: 't', inputSchema: { type: 'object', properties: { a: { type: 'string' } } } }]);
  const newS = surface([{ name: 't', inputSchema: { type: 'object', properties: { a: { type: 'string' }, limit: { type: 'number' } }, required: ['limit'] } }]);
  const trace = traceOf([
    { id: 'c1', tool: 't', args: { a: 'x' } },
    { id: 'c2', tool: 't', args: { a: 'y', limit: 10 } },
  ]);
  const result = analyzeImpact(oldS, newS, trace);
  const imp = pick(result, 'MC010')[0];
  assert.equal(imp.affectedCount, 1);
  assert.deepEqual(imp.affectedCallIds, ['c1']);
});

test('实例级定位：MC015 只命中取值被移除的调用', () => {
  const oldS = surface([{ name: 't', inputSchema: { type: 'object', properties: { s: { type: 'string', enum: ['a', 'b'] } } } }]);
  const newS = surface([{ name: 't', inputSchema: { type: 'object', properties: { s: { type: 'string', enum: ['a'] } } } }]);
  const trace = traceOf([
    { id: 'c1', tool: 't', args: { s: 'b' } },
    { id: 'c2', tool: 't', args: { s: 'a' } },
  ]);
  const result = analyzeImpact(oldS, newS, trace);
  const imp = pick(result, 'MC015')[0];
  assert.equal(imp.affectedCount, 1);
  assert.deepEqual(imp.affectedCallIds, ['c1']);
});

test('实例级定位：MC013 类型收窄只命中类型不符的调用', () => {
  const oldS = surface([{ name: 't', inputSchema: { type: 'object', properties: { n: { type: 'number' } } } }]);
  const newS = surface([{ name: 't', inputSchema: { type: 'object', properties: { n: { type: 'integer' } } } }]);
  const trace = traceOf([
    { id: 'c1', tool: 't', args: { n: 1.5 } },
    { id: 'c2', tool: 't', args: { n: 2 } },
  ]);
  const result = analyzeImpact(oldS, newS, trace);
  const imp = pick(result, 'MC013')[0];
  assert.equal(imp.affectedCount, 1);
  assert.deepEqual(imp.affectedCallIds, ['c1']);
});

test('实例级定位：MC017 下界收紧只命中越界的调用', () => {
  const oldS = surface([{ name: 't', inputSchema: { type: 'object', properties: { n: { type: 'number', minimum: 0 } } } }]);
  const newS = surface([{ name: 't', inputSchema: { type: 'object', properties: { n: { type: 'number', minimum: 10 } } } }]);
  const trace = traceOf([
    { id: 'c1', tool: 't', args: { n: 5 } },
    { id: 'c2', tool: 't', args: { n: 50 } },
  ]);
  const result = analyzeImpact(oldS, newS, trace);
  const imp = pick(result, 'MC017')[0];
  assert.equal(imp.affectedCount, 1);
  assert.deepEqual(imp.affectedCallIds, ['c1']);
});

// ── 失败模式区分 ───────────────────────────────────────────────────────

test('失败模式：MC010 是显式失败', () => {
  const oldS = surface([{ name: 't', inputSchema: { type: 'object', properties: {} } }]);
  const newS = surface([{ name: 't', inputSchema: { type: 'object', properties: { b: { type: 'string' } }, required: ['b'] } }]);
  const trace = traceOf([{ id: 'c1', tool: 't', args: {} }]);
  const result = analyzeImpact(oldS, newS, trace);
  assert.equal(pick(result, 'MC010')[0].failureMode, 'explicit');
});

test('失败模式：MC012 在未开 additionalProperties:false 时是静默错误', () => {
  const oldS = surface([{ name: 't', inputSchema: { type: 'object', properties: { scope: { type: 'string', description: '范围' } } } }]);
  const newS = surface([{ name: 't', inputSchema: { type: 'object', properties: { channel: { type: 'string', description: '范围' } } } }]);
  const trace = traceOf([{ id: 'c1', tool: 't', args: { scope: 'user' } }]);
  const result = analyzeImpact(oldS, newS, trace);
  const imp = pick(result, 'MC012')[0];
  assert.equal(imp.failureMode, 'silent');
  assert.match(imp.reason, /静默忽略/);
});

test('失败模式：MC012 在 additionalProperties:false 下是显式失败', () => {
  const oldS = surface([{ name: 't', inputSchema: { type: 'object', properties: { scope: { type: 'string', description: '范围' } } } }]);
  const newS = surface([{ name: 't', inputSchema: { type: 'object', properties: { channel: { type: 'string', description: '范围' } }, additionalProperties: false } }]);
  const trace = traceOf([{ id: 'c1', tool: 't', args: { scope: 'user' } }]);
  const result = analyzeImpact(oldS, newS, trace);
  assert.equal(pick(result, 'MC012')[0].failureMode, 'explicit');
});

test('失败模式：MC021 量纲漂移是静默错误', () => {
  const oldS = surface([{ name: 't', description: '退款', inputSchema: { type: 'object', properties: { amount: { type: 'number', description: '金额（元）' } } } }]);
  const newS = surface([{ name: 't', description: '退款', inputSchema: { type: 'object', properties: { amount: { type: 'number', description: '金额（分）' } } } }]);
  const trace = traceOf([{ id: 'c1', tool: 't', args: { amount: 120 } }]);
  const result = analyzeImpact(oldS, newS, trace);
  const imp = pick(result, 'MC021')[0];
  assert.equal(imp.failureMode, 'silent');
  assert.equal(imp.affectedCount, 1);
  assert.equal(imp.detail.factor, 0.01);
});

test('失败模式：MC030 权限变更属于行为变化，不算调用失败', () => {
  const oldS = surface([{ name: 't', annotations: { readOnlyHint: true }, inputSchema: { type: 'object' } }]);
  const newS = surface([{ name: 't', annotations: { readOnlyHint: false }, inputSchema: { type: 'object' } }]);
  const trace = traceOf([{ id: 'c1', tool: 't', args: {} }]);
  const result = analyzeImpact(oldS, newS, trace);
  const imp = pick(result, 'MC030')[0];
  assert.equal(imp.failureMode, 'behavior');
  assert.equal(result.summary.hasEscalation, true);
});

test('MC001 工具删除命中该工具的全部调用', () => {
  const oldS = surface([{ name: 'gone', inputSchema: { type: 'object' } }]);
  const newS = surface([]);
  const trace = traceOf([
    { id: 'c1', tool: 'gone', args: {} },
    { id: 'c2', tool: 'gone', args: {} },
  ]);
  const result = analyzeImpact(oldS, newS, trace);
  const imp = pick(result, 'MC001')[0];
  assert.equal(imp.affectedCount, 2);
  assert.equal(imp.failureMode, 'explicit');
});

// ── 独立证据层 ─────────────────────────────────────────────────────────

test('独立校验层：直接用新 schema 校验历史调用', () => {
  const newS = surface([{ name: 't', inputSchema: { type: 'object', properties: { b: { type: 'string' } }, required: ['b'] } }]);
  const trace = traceOf([
    { id: 'c1', tool: 't', args: {} },
    { id: 'c2', tool: 't', args: { b: 'ok' } },
    { id: 'c3', tool: 'missing', args: {} },
  ]);
  const v = verifyCalls(newS, trace);
  assert.equal(v.total, 3);
  assert.equal(v.failing, 2);
  assert.equal(v.passing, 1);
});

test('独立校验层：量纲漂移在这一层查不出来（这正是它危险之处）', () => {
  const oldS = surface([{ name: 't', description: '退款', inputSchema: { type: 'object', properties: { amount: { type: 'number', description: '金额（元）' } } } }]);
  const newS = surface([{ name: 't', description: '退款', inputSchema: { type: 'object', properties: { amount: { type: 'number', description: '金额（分）' } } } }]);
  const trace = traceOf([{ id: 'c1', tool: 't', args: { amount: 120 } }]);
  const result = analyzeImpact(oldS, newS, trace);
  assert.equal(result.verification.failing, 0, 'schema 层完全通过');
  assert.equal(result.summary.hasSilentCorruption, true, '但影响分析层抓到了');
});

test('独立校验层作为变更规则的补充：组合性失效能被兜住', () => {
  const oldS = surface([{ name: 't', inputSchema: { type: 'object', properties: { s: { type: 'string', enum: ['a', 'b'] } } } }]);
  const newS = surface([{ name: 't', inputSchema: { type: 'object', properties: { s: { type: 'string', enum: ['a'] } } } }]);
  const trace = traceOf([{ id: 'c1', tool: 't', args: { s: 'b' } }]);
  const result = analyzeImpact(oldS, newS, trace);
  assert.equal(result.verification.failing, 1);
  assert.equal(result.summary.verificationFailing, 1);
});

// ── 风险与迁移计划 ─────────────────────────────────────────────────────

test('computeRisk: 无影响时风险为 0', () => {
  const r = computeRisk([]);
  assert.equal(r.score, 0);
  assert.equal(r.level, 'low');
});

test('computeRisk: 静默漂移与破坏性变更都会抬高风险', () => {
  const r = computeRisk([
    { severity: 'breaking', failureMode: 'silent', kind: 'semantic', affectedCount: 3, agentCount: 1 },
  ]);
  assert.ok(r.score >= 50);
  assert.ok(r.drivers.length > 0);
});

test('computeRisk: 风险分不超过 100', () => {
  const r = computeRisk(Array.from({ length: 50 }, () => ({
    severity: 'breaking', failureMode: 'silent', kind: 'permission', affectedCount: 1000, agentCount: 10,
  })));
  assert.ok(r.score <= 100);
  assert.equal(r.level, 'critical');
});

test('riskOf 排序：静默错误排在普通破坏性变更之前', () => {
  const silent = riskOf({ severity: 'breaking', failureMode: 'silent', kind: 'semantic', affectedCount: 1, agentCount: 1 });
  const explicit = riskOf({ severity: 'breaking', failureMode: 'explicit', kind: 'structural', affectedCount: 1, agentCount: 1 });
  assert.ok(silent > explicit);
});

test('buildMigrationPlan 输出可执行动作', () => {
  const oldS = surface([{ name: 't', description: '退款', inputSchema: { type: 'object', properties: { amount: { type: 'number', description: '金额（元）' } } } }]);
  const newS = surface([{ name: 't', description: '退款', inputSchema: { type: 'object', properties: { amount: { type: 'number', description: '金额（分）' } } } }]);
  const trace = traceOf([{ id: 'c1', tool: 't', args: { amount: 120 }, agent: 'A' }]);
  const result = analyzeImpact(oldS, newS, trace);
  const plan = buildMigrationPlan(result.impacts);
  assert.equal(plan.length, 1);
  assert.match(plan[0].action, /乘以 0\.01/);
  assert.equal(plan[0].affectedCount, 1);
  assert.deepEqual(plan[0].agents, ['A']);
});

test('buildMigrationPlan 对新增必填参数给出明确动作', () => {
  const oldS = surface([{ name: 't', inputSchema: { type: 'object', properties: {} } }]);
  const newS = surface([{ name: 't', inputSchema: { type: 'object', properties: { limit: { type: 'number' } }, required: ['limit'] } }]);
  const trace = traceOf([{ id: 'c1', tool: 't', args: {} }]);
  const result = analyzeImpact(oldS, newS, trace);
  const plan = buildMigrationPlan(result.impacts);
  assert.match(plan[0].action, /补上必填参数 limit/);
});

test('actionFor 为每类变更生成动作', () => {
  assert.match(actionFor({ code: 'MC010', tool: 't', detail: { field: 'limit' } }), /补上必填参数 limit/);
  assert.match(actionFor({ code: 'MC012', tool: 't', detail: { field: 'a', newField: 'b' } }), /改名为 b/);
  assert.match(actionFor({ code: 'MC015', tool: 't', detail: { field: 's' } }), /新枚举允许的值/);
  assert.match(actionFor({ code: 'MC001', tool: 't', detail: {} }), /停止调用已删除的工具/);
  assert.match(actionFor({ code: 'MC003', tool: 'new', previousTool: 'old', detail: {} }), /改为调用 new/);
});

test('applyChangeToCall 对空调用列表安全', () => {
  const r = applyChangeToCall({ code: 'MC001', tool: 't', detail: {} }, [], new Map(), null);
  assert.equal(r.affected.length, 0);
});

test('analyzeImpact 汇总里同时给出受影响调用数与占比', () => {
  const oldS = surface([{ name: 't', inputSchema: { type: 'object', properties: {} } }]);
  const newS = surface([{ name: 't', inputSchema: { type: 'object', properties: { b: { type: 'string' } }, required: ['b'] } }]);
  const trace = traceOf([
    { id: 'c1', tool: 't', args: {} },
    { id: 'c2', tool: 't', args: {} },
    { id: 'c3', tool: 't', args: { b: 'x' } },
  ]);
  const result = analyzeImpact(oldS, newS, trace);
  assert.equal(result.summary.affectedCalls, 2);
  assert.equal(result.summary.totalCalls, 3);
  assert.ok(Math.abs(result.summary.affectedCallRate - 2 / 3) < 1e-9);
});

test('analyzeImpact 影响项按风险从高到低排序', () => {
  const oldS = surface([
    { name: 'a', description: '退款', inputSchema: { type: 'object', properties: { amount: { type: 'number', description: '金额（元）' } } } },
    { name: 'b', inputSchema: { type: 'object', properties: {} } },
  ]);
  const newS = surface([
    { name: 'a', description: '退款', inputSchema: { type: 'object', properties: { amount: { type: 'number', description: '金额（分）' } } } },
    { name: 'b', inputSchema: { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] } },
  ]);
  const trace = traceOf([
    { id: 'c1', tool: 'a', args: { amount: 1 } },
    { id: 'c2', tool: 'b', args: {} },
  ]);
  const result = analyzeImpact(oldS, newS, trace);
  assert.equal(result.impacts[0].code, 'MC021', '静默错误应排在最前');
});

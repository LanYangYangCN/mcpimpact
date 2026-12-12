import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeTrace,
  normalizeCall,
  extractCalls,
  indexCallsByTool,
  aggregateCalls,
  callFingerprint,
  stableStringify,
  argValue,
  setArgValue,
  traceStats,
} from '../src/trace.mjs';

test('normalizeTrace 接受简化数组形态', () => {
  const t = normalizeTrace([{ tool: 'search', args: { q: 'x' } }]);
  assert.equal(t.calls.length, 1);
  assert.equal(t.calls[0].tool, 'search');
  assert.deepEqual(t.calls[0].args, { q: 'x' });
});

test('normalizeTrace 接受 JSON-RPC tools/call 形态', () => {
  const t = normalizeTrace([
    { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'search', arguments: { q: 'x' } } },
  ]);
  assert.equal(t.calls.length, 1);
  assert.equal(t.calls[0].tool, 'search');
  assert.equal(t.calls[0].id, '7');
  assert.deepEqual(t.calls[0].args, { q: 'x' });
});

test('normalizeTrace 接受 { calls: [...] } 包装形态', () => {
  const t = normalizeTrace({ calls: [{ tool: 'a' }] });
  assert.equal(t.calls.length, 1);
});

test('normalizeTrace 支持 toolCalls / entries / records 等键名', () => {
  assert.equal(extractCalls({ toolCalls: [{ tool: 'a' }] }).length, 1);
  assert.equal(extractCalls({ entries: [{ tool: 'a' }] }).length, 1);
  assert.equal(extractCalls({ records: [{ tool: 'a' }] }).length, 1);
});

test('normalizeTrace 对非法输入返回空轨迹', () => {
  assert.deepEqual(normalizeTrace(null).calls, []);
  assert.deepEqual(normalizeTrace('x').calls, []);
  assert.deepEqual(normalizeTrace({}).calls, []);
});

test('normalizeCall 支持 arguments / input / params 多种参数键', () => {
  assert.deepEqual(normalizeCall({ tool: 'a', arguments: { x: 1 } }).args, { x: 1 });
  assert.deepEqual(normalizeCall({ tool: 'a', input: { x: 1 } }).args, { x: 1 });
  assert.deepEqual(normalizeCall({ tool: 'a', params: { x: 1 } }).args, { x: 1 });
});

test('normalizeCall 无法识别工具名时返回 null', () => {
  assert.equal(normalizeCall({ args: {} }, 0), null);
  assert.equal(normalizeCall({ method: 'tools/call', params: {} }, 0), null);
});

test('normalizeTrace 对重复 id 自动加后缀', () => {
  const t = normalizeTrace([
    { id: 'c1', tool: 'a' },
    { id: 'c1', tool: 'b' },
  ]);
  assert.deepEqual(t.calls.map((c) => c.id), ['c1', 'c1#2']);
});

test('normalizeTrace 缺少 id 时按序号生成', () => {
  const t = normalizeTrace([{ tool: 'a' }, { tool: 'b' }]);
  assert.deepEqual(t.calls.map((c) => c.id), ['call-1', 'call-2']);
});

test('normalizeTrace 提取 agent 与 error 字段', () => {
  const t = normalizeTrace([
    { tool: 'a', agent: 'agent-x', error: true },
    { tool: 'a', consumer: 'agent-y' },
  ]);
  assert.equal(t.calls[0].agent, 'agent-x');
  assert.equal(t.calls[0].error, true);
  assert.equal(t.calls[1].agent, 'agent-y');
});

test('indexCallsByTool 按工具名分组', () => {
  const t = normalizeTrace([{ tool: 'a' }, { tool: 'b' }, { tool: 'a' }]);
  const idx = indexCallsByTool(t);
  assert.equal(idx.get('a').length, 2);
  assert.equal(idx.get('b').length, 1);
});

test('stableStringify 对键序不敏感', () => {
  assert.equal(stableStringify({ a: 1, b: 2 }), stableStringify({ b: 2, a: 1 }));
  assert.notEqual(stableStringify({ a: 1 }), stableStringify({ a: '1' }));
});

test('stableStringify 处理数组与嵌套', () => {
  assert.equal(stableStringify([1, { b: 2, a: 1 }]), '[1,{"a":1,"b":2}]');
  assert.equal(stableStringify(null), 'null');
});

test('callFingerprint 相同内容得到相同指纹', () => {
  const a = callFingerprint({ tool: 'x', args: { a: 1, b: 2 } });
  const b = callFingerprint({ tool: 'x', args: { b: 2, a: 1 } });
  assert.equal(a, b);
});

test('aggregateCalls 聚合同模式调用并统计调用方', () => {
  const t = normalizeTrace([
    { id: 'c1', tool: 'x', args: { a: 1 }, agent: 'A' },
    { id: 'c2', tool: 'x', args: { a: 1 }, agent: 'B' },
    { id: 'c3', tool: 'x', args: { a: 2 }, agent: 'A' },
  ]);
  const agg = aggregateCalls(t.calls);
  assert.equal(agg.size, 2);
  const first = [...agg.values()].find((x) => x.count === 2);
  assert.equal(first.count, 2);
  assert.deepEqual(first.agents, ['A', 'B']);
  assert.equal(first.callIds.length, 2);
});

test('aggregateCalls 统计错误次数', () => {
  const t = normalizeTrace([
    { tool: 'x', args: {}, error: true },
    { tool: 'x', args: {}, error: false },
  ]);
  const agg = aggregateCalls(t.calls);
  assert.equal([...agg.values()][0].errors, 1);
});

test('argValue 按点分路径取值', () => {
  assert.equal(argValue({ a: { b: 1 } }, 'a.b'), 1);
  assert.equal(argValue({ a: 1 }, 'a'), 1);
  assert.equal(argValue({ a: 1 }, 'a.b'), undefined);
  assert.equal(argValue(null, 'a'), undefined);
});

test('setArgValue 按点分路径写值', () => {
  const args = { a: { b: 1 } };
  assert.equal(setArgValue(args, 'a.b', 2), true);
  assert.equal(args.a.b, 2);
  assert.equal(setArgValue(args, 'x.y.z', 5), true);
  assert.equal(args.x.y.z, 5);
  assert.equal(setArgValue(null, 'a', 1), false);
});

test('traceStats 汇总调用数、工具数与调用方数', () => {
  const t = normalizeTrace([
    { tool: 'a', agent: 'A' },
    { tool: 'a', agent: 'B' },
    { tool: 'b', agent: 'A', error: true },
  ]);
  assert.equal(t.stats.callCount, 3);
  assert.equal(t.stats.toolCount, 2);
  assert.equal(t.stats.agentCount, 2);
  assert.equal(t.stats.errorCount, 1);
  assert.equal(t.stats.byTool.a, 2);
});

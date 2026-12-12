import { test } from 'node:test';
import assert from 'node:assert/strict';

import { normalizeSurface } from '../src/surface.mjs';
import { normalizeTrace } from '../src/trace.mjs';
import { analyzeImpact } from '../src/impact.mjs';
import {
  render,
  renderText,
  renderJson,
  renderMarkdown,
  renderDiffOnly,
  buildVerdict,
} from '../src/report.mjs';
import { detectChanges } from '../src/changes.mjs';

const surface = (tools) => normalizeSurface({ serverInfo: { name: 'srv', version: '1' }, tools });

/** 构造一个包含三类失败模式的最小场景。 */
function buildScenario() {
  const oldS = surface([
    { name: 'refund', description: '退款', inputSchema: { type: 'object', properties: { amount: { type: 'number', description: '金额（元）' } } } },
    { name: 'search', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
  ]);
  const newS = surface([
    { name: 'refund', description: '退款', inputSchema: { type: 'object', properties: { amount: { type: 'number', description: '金额（分）' } } } },
    { name: 'search', inputSchema: { type: 'object', properties: { q: { type: 'string' }, limit: { type: 'number' } }, required: ['limit'] } },
  ]);
  const trace = normalizeTrace([
    { id: 'c1', tool: 'refund', args: { amount: 100 }, agent: 'A' },
    { id: 'c2', tool: 'search', args: { q: 'x' }, agent: 'B' },
  ]);
  const result = analyzeImpact(oldS, newS, trace);
  return { oldS, newS, trace, result };
}

test('renderText 输出结论、关键信号、影响面与迁移计划', () => {
  const { result } = buildScenario();
  const text = renderText(result);
  assert.match(text, /MCP 消费侧影响分析报告/);
  assert.match(text, /风险等级/);
  assert.match(text, /关键信号/);
  assert.match(text, /影响面/);
  assert.match(text, /迁移计划/);
  assert.match(text, /独立校验/);
});

test('renderText 显式区分静默错误与显式失败', () => {
  const { result } = buildScenario();
  const text = renderText(result);
  assert.match(text, /静默语义漂移/);
  assert.match(text, /显式失败/);
});

test('renderText 给出受影响调用占比', () => {
  const { result } = buildScenario();
  const text = renderText(result);
  assert.match(text, /受影响调用\s+: 2 \/ 2/);
});

test('renderJson 输出可被解析的 JSON 且含关键字段', () => {
  const { result } = buildScenario();
  const parsed = JSON.parse(renderJson(result));
  assert.ok(Array.isArray(parsed.impacts));
  assert.ok(parsed.summary);
  assert.ok(parsed.verification);
  assert.equal(parsed.impacts.length, result.impacts.length);
});

test('renderMarkdown 输出可贴进 PR 的结构', () => {
  const { result } = buildScenario();
  const md = renderMarkdown(result);
  assert.match(md, /^# MCP 消费侧影响分析报告/);
  assert.match(md, /## 迁移计划/);
  assert.match(md, /## 受影响明细/);
  assert.match(md, /## 独立校验/);
  assert.match(md, /## 规则说明/);
  assert.match(md, /\| 规则 \| 类型 \| 严重度 \| 含义 \|/);
});

test('render 按 format 分派', () => {
  const { result } = buildScenario();
  assert.match(render(result, 'json'), /^\{/);
  assert.match(render(result, 'markdown'), /^# /);
  assert.match(render(result, 'text'), /MCP 消费侧影响分析报告/);
});

test('buildVerdict 无影响时给出明确结论', () => {
  const oldS = surface([{ name: 't', inputSchema: { type: 'object' } }]);
  const newS = surface([{ name: 't', inputSchema: { type: 'object' } }]);
  const result = analyzeImpact(oldS, newS, normalizeTrace([]));
  const verdict = buildVerdict(result.summary);
  assert.match(verdict, /不影响/);
});

test('buildVerdict 提到命中比例', () => {
  const { result } = buildScenario();
  assert.match(buildVerdict(result.summary), /命中 2\/2/);
});

test('renderDiffOnly 列出规则并提示去算影响', () => {
  const oldS = surface([{ name: 't', inputSchema: { type: 'object', properties: { a: { type: 'string' } } } }]);
  const newS = surface([{ name: 't', inputSchema: { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } }, required: ['b'] } }]);
  const text = renderDiffOnly(detectChanges(oldS, newS));
  assert.match(text, /MC010/);
  assert.match(text, /汇总/);
  assert.match(text, /mcpimpact impact/);
});

test('renderDiffOnly verbose 模式展示修复建议', () => {
  const oldS = surface([{ name: 't', inputSchema: { type: 'object', properties: { a: { type: 'string' } } } }]);
  const newS = surface([{ name: 't', inputSchema: { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } }, required: ['b'] } }]);
  const text = renderDiffOnly(detectChanges(oldS, newS), { verbose: true });
  assert.match(text, /→/);
});

test('报告对无影响场景也能正常渲染，不抛异常', () => {
  const oldS = surface([{ name: 't', inputSchema: { type: 'object' } }]);
  const newS = surface([{ name: 't', inputSchema: { type: 'object' } }]);
  const result = analyzeImpact(oldS, newS, normalizeTrace([{ tool: 't', args: {} }]));
  assert.doesNotThrow(() => renderText(result));
  assert.match(renderText(result), /迁移计划/);
});

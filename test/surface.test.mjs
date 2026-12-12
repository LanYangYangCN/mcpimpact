import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeSurface,
  normalizeTool,
  normalizeAnnotations,
  extractTools,
  indexTools,
  surfaceStats,
} from '../src/surface.mjs';

test('normalizeSurface 接受原始 JSON-RPC 响应', () => {
  const raw = { jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'a', inputSchema: { type: 'object' } }] } };
  const s = normalizeSurface(raw);
  assert.equal(s.tools.length, 1);
  assert.equal(s.tools[0].name, 'a');
});

test('normalizeSurface 接受 { tools: [...] } 与裸数组', () => {
  assert.equal(normalizeSurface({ tools: [{ name: 'a' }] }).tools.length, 1);
  assert.equal(normalizeSurface([{ name: 'a' }]).tools.length, 1);
});

test('normalizeSurface 从 serverInfo 读取 server 元信息', () => {
  const s = normalizeSurface({ serverInfo: { name: 'srv', version: '1.2.3' }, tools: [] });
  assert.equal(s.server.name, 'srv');
  assert.equal(s.server.version, '1.2.3');
});

test('normalizeSurface 支持 meta 参数兜底 server 名', () => {
  const s = normalizeSurface({ tools: [] }, { server: { name: 'fallback', version: '9' } });
  assert.equal(s.server.name, 'fallback');
});

test('normalizeSurface 对非法输入返回空 tools', () => {
  assert.deepEqual(normalizeSurface(null).tools, []);
  assert.deepEqual(normalizeSurface('x').tools, []);
  assert.deepEqual(normalizeSurface(42).tools, []);
});

test('normalizeTool 丢弃没有 name 的工具', () => {
  assert.equal(normalizeTool({ description: 'no name' }), null);
  assert.equal(normalizeTool(null), null);
});

test('normalizeTool 缺失 inputSchema 时补一个空 object schema', () => {
  const t = normalizeTool({ name: 'a' });
  assert.equal(t.inputSchema.type, 'object');
  assert.deepEqual(t.inputSchema.properties, {});
});

test('normalizeTool 把未知顶层字段收进 extra', () => {
  const t = normalizeTool({ name: 'a', icons: [{ src: 'x' }] });
  assert.deepEqual(t.extra, { icons: [{ src: 'x' }] });
});

test('normalizeAnnotations: 未声明的 hint 是 null 而不是 false', () => {
  const a = normalizeAnnotations(undefined);
  assert.equal(a.readOnlyHint, null);
  assert.equal(a.destructiveHint, null);
  const b = normalizeAnnotations({ readOnlyHint: false });
  assert.equal(b.readOnlyHint, false, '显式 false 与未声明必须区分');
  assert.equal(b.destructiveHint, null);
});

test('extractTools 支持 result.tools 与裸数组', () => {
  assert.equal(extractTools({ result: { tools: [{ name: 'a' }] } }).length, 1);
  assert.equal(extractTools([{ name: 'a' }]).length, 1);
  assert.deepEqual(extractTools({}), []);
});

test('indexTools 建立工具名索引', () => {
  const s = normalizeSurface({ tools: [{ name: 'a' }, { name: 'b' }] });
  const idx = indexTools(s);
  assert.equal(idx.size, 2);
  assert.equal(idx.get('a').name, 'a');
});

test('surfaceStats 统计工具数、属性数与必填数', () => {
  const s = normalizeSurface({
    serverInfo: { name: 'srv', version: '1' },
    tools: [
      {
        name: 'a',
        inputSchema: {
          type: 'object',
          properties: { x: { type: 'string' }, y: { type: 'string' } },
          required: ['x'],
        },
      },
    ],
  });
  const stats = surfaceStats(s);
  assert.equal(stats.toolCount, 1);
  assert.equal(stats.propertyCount, 2);
  assert.equal(stats.requiredCount, 1);
  assert.equal(stats.server, 'srv');
});

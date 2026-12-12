import { test } from 'node:test';
import assert from 'node:assert/strict';

import { normalizeSurface } from '../src/surface.mjs';
import {
  detectChanges,
  pairTools,
  renameScore,
  compareTool,
  compareSchema,
  inferParamRenames,
  paramRenameScore,
  RULES,
  summarizeChanges,
  sortChanges,
  tokenize,
  jaccard,
} from '../src/changes.mjs';

/** 构造一个最小 surface。 */
const surface = (tools, server = { name: 'srv', version: '1.0.0' }) =>
  normalizeSurface({ serverInfo: server, tools });

/** 取出指定规则码的变更。 */
const pick = (changes, code) => changes.filter((c) => c.code === code);

test('工具被删除 → MC001', () => {
  const oldS = surface([{ name: 'gone', inputSchema: { type: 'object', properties: {} } }]);
  const newS = surface([]);
  const changes = detectChanges(oldS, newS);
  assert.equal(pick(changes, 'MC001').length, 1);
  assert.equal(pick(changes, 'MC001')[0].tool, 'gone');
});

test('新增工具 → MC002', () => {
  const changes = detectChanges(surface([]), surface([{ name: 'fresh' }]));
  assert.equal(pick(changes, 'MC002').length, 1);
});

test('新增必填参数 → MC010', () => {
  const oldS = surface([{ name: 't', inputSchema: { type: 'object', properties: { a: { type: 'string' } } } }]);
  const newS = surface([{ name: 't', inputSchema: { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } }, required: ['b'] } }]);
  const changes = detectChanges(oldS, newS);
  const mc010 = pick(changes, 'MC010');
  assert.equal(mc010.length, 1);
  assert.equal(mc010[0].detail.field, 'b');
  assert.equal(mc010[0].path, 'args.b');
});

test('必填参数被移除 → MC011（放宽，安全）', () => {
  const oldS = surface([{ name: 't', inputSchema: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] } }]);
  const newS = surface([{ name: 't', inputSchema: { type: 'object', properties: { a: { type: 'string' } } } }]);
  const changes = detectChanges(oldS, newS);
  assert.equal(pick(changes, 'MC011').length, 1);
  assert.equal(RULES.MC011.severity, 'safe');
});

test('参数被重命名 → MC012（推断）', () => {
  const oldS = surface([{ name: 't', inputSchema: { type: 'object', properties: { scope: { type: 'string', description: '搜索范围' } } } }]);
  const newS = surface([{ name: 't', inputSchema: { type: 'object', properties: { channel: { type: 'string', description: '搜索范围' } } } }]);
  const changes = detectChanges(oldS, newS);
  const mc012 = pick(changes, 'MC012');
  assert.equal(mc012.length, 1);
  assert.equal(mc012[0].detail.field, 'scope');
  assert.equal(mc012[0].detail.newField, 'channel');
  assert.equal(mc012[0].confidence, 'inferred');
});

test('参数类型收窄 → MC013；放宽 → MC014', () => {
  const oldS = surface([{ name: 't', inputSchema: { type: 'object', properties: { n: { type: 'number' } } } }]);
  const narrowed = surface([{ name: 't', inputSchema: { type: 'object', properties: { n: { type: 'integer' } } } }]);
  const widened = surface([{ name: 't', inputSchema: { type: 'object', properties: { n: { type: 'string' } } } }]);
  assert.equal(pick(detectChanges(oldS, narrowed), 'MC013').length, 1, 'number → integer 是收窄');
  assert.equal(pick(detectChanges(oldS, widened), 'MC013').length, 1, 'number → string 是收窄');

  // 真正的放宽：integer → number
  const intOld = surface([{ name: 't', inputSchema: { type: 'object', properties: { n: { type: 'integer' } } } }]);
  const numNew = surface([{ name: 't', inputSchema: { type: 'object', properties: { n: { type: 'number' } } } }]);
  const widenedChanges = detectChanges(intOld, numNew);
  assert.equal(pick(widenedChanges, 'MC013').length, 0, 'integer → number 不是收窄');
  assert.equal(pick(widenedChanges, 'MC014').length, 1, 'integer → number 是放宽');
});

test('枚举值被移除 → MC015；新增 → MC016', () => {
  const oldS = surface([{ name: 't', inputSchema: { type: 'object', properties: { s: { type: 'string', enum: ['a', 'b'] } } } }]);
  const removed = surface([{ name: 't', inputSchema: { type: 'object', properties: { s: { type: 'string', enum: ['a'] } } } }]);
  const added = surface([{ name: 't', inputSchema: { type: 'object', properties: { s: { type: 'string', enum: ['a', 'b', 'c'] } } } }]);
  assert.deepEqual(pick(detectChanges(oldS, removed), 'MC015')[0].detail.removed, ['b']);
  assert.deepEqual(pick(detectChanges(oldS, added), 'MC016')[0].detail.added, ['c']);
});

test('数值边界收紧 → MC017 / MC018', () => {
  const oldS = surface([{ name: 't', inputSchema: { type: 'object', properties: { n: { type: 'number', minimum: 0, maximum: 100 } } } }]);
  const newS = surface([{ name: 't', inputSchema: { type: 'object', properties: { n: { type: 'number', minimum: 10, maximum: 50 } } } }]);
  const changes = detectChanges(oldS, newS);
  assert.equal(pick(changes, 'MC017').length, 1);
  assert.equal(pick(changes, 'MC017')[0].detail.newMin, 10);
  assert.equal(pick(changes, 'MC018').length, 1);
  assert.equal(pick(changes, 'MC018')[0].detail.newMax, 50);
});

test('边界放宽不报变更', () => {
  const oldS = surface([{ name: 't', inputSchema: { type: 'object', properties: { n: { type: 'number', minimum: 10, maximum: 50 } } } }]);
  const newS = surface([{ name: 't', inputSchema: { type: 'object', properties: { n: { type: 'number', minimum: 0, maximum: 100 } } } }]);
  const changes = detectChanges(oldS, newS);
  assert.equal(pick(changes, 'MC017').length, 0);
  assert.equal(pick(changes, 'MC018').length, 0);
});

test('新增 additionalProperties:false → MC01A', () => {
  const oldS = surface([{ name: 't', inputSchema: { type: 'object', properties: { a: { type: 'string' } } } }]);
  const newS = surface([{ name: 't', inputSchema: { type: 'object', properties: { a: { type: 'string' } }, additionalProperties: false } }]);
  assert.equal(pick(detectChanges(oldS, newS), 'MC01A').length, 1);
});

test('描述被改写 → MC020', () => {
  const oldS = surface([{ name: 't', description: '旧描述', inputSchema: { type: 'object' } }]);
  const newS = surface([{ name: 't', description: '新描述', inputSchema: { type: 'object' } }]);
  const mc020 = pick(detectChanges(oldS, newS), 'MC020');
  assert.equal(mc020.length, 1);
  assert.equal(mc020[0].detail.before, '旧描述');
  assert.equal(mc020[0].detail.after, '新描述');
});

test('默认值改变 → MC022', () => {
  const oldS = surface([{ name: 't', inputSchema: { type: 'object', properties: { a: { type: 'boolean', default: true } } } }]);
  const newS = surface([{ name: 't', inputSchema: { type: 'object', properties: { a: { type: 'boolean', default: false } } } }]);
  assert.equal(pick(detectChanges(oldS, newS), 'MC022').length, 1);
});

test('只读声明被撤销 → MC030；新增破坏性声明 → MC031', () => {
  const oldS = surface([{ name: 't', annotations: { readOnlyHint: true }, inputSchema: { type: 'object' } }]);
  const newS = surface([{ name: 't', annotations: { readOnlyHint: false }, inputSchema: { type: 'object' } }]);
  assert.equal(pick(detectChanges(oldS, newS), 'MC030').length, 1);

  const oldS2 = surface([{ name: 't', annotations: {}, inputSchema: { type: 'object' } }]);
  const newS2 = surface([{ name: 't', annotations: { destructiveHint: true }, inputSchema: { type: 'object' } }]);
  assert.equal(pick(detectChanges(oldS2, newS2), 'MC031').length, 1);
});

test('幂等性声明改变 → MC032', () => {
  const oldS = surface([{ name: 't', annotations: { idempotentHint: true }, inputSchema: { type: 'object' } }]);
  const newS = surface([{ name: 't', annotations: { idempotentHint: false }, inputSchema: { type: 'object' } }]);
  assert.equal(pick(detectChanges(oldS, newS), 'MC032').length, 1);
});

test('回归：同名工具被改参数后，不得被误判成「删除 + 新增」', () => {
  // 这是本项目实测踩到的真 bug：属性集合一变，props 相似度掉到阈值以下，
  // 老工具被报成 MC001 删除、新工具被报成 MC002 新增 —— 增量升级被误报成替换。
  const oldS = surface([{
    name: 'search',
    inputSchema: { type: 'object', properties: { keyword: { type: 'string' }, scope: { type: 'string' } }, required: ['keyword'] },
  }]);
  const newS = surface([{
    name: 'search',
    inputSchema: { type: 'object', properties: { keyword: { type: 'string' }, channel: { type: 'string' }, limit: { type: 'number' } }, required: ['keyword', 'limit'] },
  }]);
  const changes = detectChanges(oldS, newS);
  assert.equal(pick(changes, 'MC001').length, 0, '同名工具不能被报成删除');
  assert.equal(pick(changes, 'MC002').length, 0, '同名工具不能被报成新增');
  assert.equal(pick(changes, 'MC003').length, 0);
  assert.equal(pick(changes, 'MC010').length, 1, '新增必填参数应被检出');
  assert.equal(pick(changes, 'MC012').length, 1, '参数改名应被检出');
});

test('真正重命名的工具 → MC003', () => {
  const oldS = surface([{
    name: 'old_name',
    description: '查询订单列表',
    inputSchema: { type: 'object', properties: { keyword: { type: 'string' }, page: { type: 'number' } }, required: ['keyword'] },
  }]);
  const newS = surface([{
    name: 'new_name',
    description: '查询订单列表',
    inputSchema: { type: 'object', properties: { keyword: { type: 'string' }, page: { type: 'number' } }, required: ['keyword'] },
  }]);
  const changes = detectChanges(oldS, newS);
  const mc003 = pick(changes, 'MC003');
  assert.equal(mc003.length, 1);
  assert.equal(mc003[0].previousTool, 'old_name');
  assert.equal(mc003[0].tool, 'new_name');
  assert.equal(pick(changes, 'MC001').length, 0);
  assert.equal(pick(changes, 'MC002').length, 0);
});

test('pairTools: 同名工具直接配对，消失的名字才进入重命名推断', () => {
  const oldS = surface([
    { name: 'same', inputSchema: { type: 'object', properties: { a: { type: 'string' } } } },
    { name: 'vanish', inputSchema: { type: 'object', properties: { b: { type: 'string' } } } },
  ]);
  const newS = surface([
    { name: 'same', inputSchema: { type: 'object', properties: { a: { type: 'string' }, c: { type: 'string' } } } },
    { name: 'brandnew', inputSchema: { type: 'object', properties: { d: { type: 'string' } } } },
  ]);
  const { renames, removed, added, common } = pairTools(
    new Map(oldS.tools.map((t) => [t.name, t])),
    new Map(newS.tools.map((t) => [t.name, t])),
  );
  assert.deepEqual(common, ['same']);
  assert.deepEqual(renames, []);
  assert.deepEqual(removed, ['vanish']);
  assert.deepEqual(added, ['brandnew']);
});

test('renameScore: 属性集合差异大时得分低', () => {
  const a = { name: 'a', description: 'x', inputSchema: { type: 'object', properties: { a: {}, b: {} } } };
  const b = { name: 'b', description: 'x', inputSchema: { type: 'object', properties: { c: {}, d: {}, e: {} } } };
  assert.ok(renameScore(a, b) < 0.8);
});

test('renameScore: 属性与描述高度一致时得分接近 1', () => {
  const a = { name: 'a', description: '查询订单', inputSchema: { type: 'object', properties: { k: {}, p: {} }, required: ['k'] } };
  const b = { name: 'b', description: '查询订单', inputSchema: { type: 'object', properties: { k: {}, p: {} }, required: ['k'] } };
  assert.ok(renameScore(a, b) >= 0.8);
});

test('inferParamRenames: 必填状态变化时不认为是改名', () => {
  const oldProps = { scope: { type: 'string' } };
  const newProps = { channel: { type: 'string' } };
  const r = inferParamRenames(oldProps, newProps, new Set(), new Set(['channel']));
  assert.equal(r.length, 0);
});

test('inferParamRenames: 描述相同则判定为改名', () => {
  const oldProps = { scope: { type: 'string', description: '范围' } };
  const newProps = { channel: { type: 'string', description: '范围' } };
  const r = inferParamRenames(oldProps, newProps, new Set(), new Set());
  assert.equal(r.length, 1);
  assert.equal(r[0].from, 'scope');
  assert.equal(r[0].to, 'channel');
});

test('paramRenameScore: 无描述时类型相同给 0.6，无描述且类型不同给 0', () => {
  assert.equal(paramRenameScore({ type: 'string' }, { type: 'string' }), 0.6);
  assert.equal(paramRenameScore({ type: 'string' }, { type: 'number' }), 0);
});

test('compareTool 逐项比对单工具', () => {
  const oldT = { name: 't', description: 'a', inputSchema: { type: 'object', properties: {} }, annotations: {} };
  const newT = { name: 't', description: 'b', inputSchema: { type: 'object', properties: {} }, annotations: {} };
  const changes = compareTool(oldT, newT);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].code, 'MC020');
});

test('compareSchema 处理 additionalProperties 与属性增删', () => {
  const oldSchema = { type: 'object', properties: { a: { type: 'string' } } };
  const newSchema = { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } }, additionalProperties: false };
  const codes = compareSchema(oldSchema, newSchema, 't').map((c) => c.code);
  assert.ok(codes.includes('MC01A'));
  assert.ok(codes.includes('MC01C'));
});

test('sortChanges 把破坏性变更排在前面且顺序稳定', () => {
  const changes = [
    { code: 'MC002', tool: 'b', path: 'tool' },
    { code: 'MC010', tool: 'z', path: 'args.x' },
    { code: 'MC010', tool: 'a', path: 'args.x' },
  ];
  const sorted = sortChanges(changes);
  assert.equal(sorted[0].code, 'MC010');
  assert.equal(sorted[0].tool, 'a', '同优先级按工具名排序');
});

test('summarizeChanges 按严重度与类型统计', () => {
  const changes = detectChanges(
    surface([{ name: 't', inputSchema: { type: 'object', properties: { a: { type: 'string' } } } }]),
    surface([{ name: 't', inputSchema: { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } }, required: ['b'] } }]),
  );
  const s = summarizeChanges(changes);
  assert.equal(s.bySeverity.breaking, 1);
  assert.equal(s.byKind.structural, 1);
  assert.equal(s.byCode.MC010, 1);
});

test('tokenize 中英文都能切分', () => {
  const t = tokenize('Hello 世界 abc');
  assert.ok(t.includes('hello'));
  assert.ok(t.includes('abc'));
  assert.ok(t.includes('世'));
});

test('jaccard 相似度计算', () => {
  assert.equal(jaccard(['a', 'b'], ['a', 'b']), 1);
  assert.equal(jaccard([], []), 1);
  assert.equal(jaccard(['a'], []), 0);
  assert.ok(Math.abs(jaccard(['a', 'b'], ['b', 'c']) - 1 / 3) < 1e-9);
});

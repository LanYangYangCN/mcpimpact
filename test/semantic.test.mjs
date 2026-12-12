import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  detectUnitDrift,
  diffDescriptions,
  descriptionChangeRatio,
  segment,
  isKnownUnit,
} from '../src/semantic.mjs';

/** 构造一个带数值参数与描述的工具。 */
const tool = (name, amountDesc, extra = {}) => ({
  name,
  description: extra.description || '工具描述',
  inputSchema: {
    type: 'object',
    properties: {
      amount: { type: 'number', description: amountDesc },
      ...(extra.properties || {}),
    },
  },
});

test('detectUnitDrift: 元 → 分 被判为量纲漂移', () => {
  const oldTool = tool('create_refund', '退款金额（元）');
  const newTool = tool('create_refund', '退款金额（分）');
  const changes = detectUnitDrift(oldTool, newTool);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].code, 'MC021');
  assert.equal(changes[0].detail.oldUnit, '元');
  assert.equal(changes[0].detail.newUnit, '分');
  assert.equal(changes[0].detail.factor, 0.01);
  assert.equal(changes[0].confidence, 'certain', '括号单位是明确声明');
});

test('detectUnitDrift: 单位不变则无变更', () => {
  const oldTool = tool('t', '退款金额（元）');
  const newTool = tool('t', '退款金额（元）');
  assert.equal(detectUnitDrift(oldTool, newTool).length, 0);
});

test('detectUnitDrift: schema 类型完全兼容也会被检出（这正是竞品的盲区）', () => {
  const oldTool = tool('t', '退款金额（元）');
  const newTool = tool('t', '退款金额（分）');
  const changes = detectUnitDrift(oldTool, newTool);
  assert.equal(changes[0].detail.schemaTypeBefore, 'number');
  assert.equal(changes[0].detail.schemaTypeAfter, 'number');
});

test('detectUnitDrift: 跨量纲变更不判 MC021，改判 MC023', () => {
  const oldTool = tool('t', '退款金额（元）');
  const newTool = tool('t', '退款金额（秒）');
  const changes = detectUnitDrift(oldTool, newTool);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].code, 'MC023');
});

test('detectUnitDrift: 单位声明消失 → MC023', () => {
  const oldTool = tool('t', '退款金额（元）');
  const newTool = tool('t', '退款金额');
  const changes = detectUnitDrift(oldTool, newTool);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].code, 'MC023');
  assert.equal(changes[0].detail.oldUnit, '元');
  assert.equal(changes[0].detail.newUnit, null);
});

test('detectUnitDrift: 非数值字段不参与量纲判定', () => {
  const oldTool = {
    name: 't',
    description: '',
    inputSchema: { type: 'object', properties: { label: { type: 'string', description: '名称（元）' } } },
  };
  const newTool = {
    name: 't',
    description: '',
    inputSchema: { type: 'object', properties: { label: { type: 'string', description: '名称（分）' } } },
  };
  assert.equal(detectUnitDrift(oldTool, newTool).length, 0);
});

test('detectUnitDrift: global 单位参与的变更降级为 inferred', () => {
  const oldTool = {
    name: 't',
    description: '以秒为单位。',
    inputSchema: { type: 'object', properties: { timeout: { type: 'number' } } },
  };
  const newTool = {
    name: 't',
    description: '以毫秒为单位。',
    inputSchema: { type: 'object', properties: { timeout: { type: 'number' } } },
  };
  const changes = detectUnitDrift(oldTool, newTool);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].confidence, 'inferred', '工具级单位声明可能张冠李戴，需人工确认');
});

test('detectUnitDrift: 新增字段不产生漂移', () => {
  const oldTool = tool('t', '退款金额（元）');
  const newTool = {
    ...tool('t', '退款金额（元）'),
    inputSchema: {
      type: 'object',
      properties: {
        amount: { type: 'number', description: '退款金额（元）' },
        extra: { type: 'number', description: '附加（分）' },
      },
    },
  };
  assert.equal(detectUnitDrift(oldTool, newTool).length, 0);
});

test('diffDescriptions 输出 equal/remove/add 三类片段', () => {
  const segs = diffDescriptions('退款金额', '退款金额');
  assert.equal(segs.length, 1);
  assert.equal(segs[0].type, 'equal');
});

test('diffDescriptions 能定位改动片段', () => {
  const segs = diffDescriptions('单位是元', '单位是分');
  const removed = segs.filter((s) => s.type === 'remove').map((s) => s.text).join('');
  const added = segs.filter((s) => s.type === 'add').map((s) => s.text).join('');
  assert.ok(removed.includes('元'));
  assert.ok(added.includes('分'));
});

test('diffDescriptions 相邻同类片段被合并', () => {
  const segs = diffDescriptions('abc', 'xyz');
  const removes = segs.filter((s) => s.type === 'remove');
  const adds = segs.filter((s) => s.type === 'add');
  assert.equal(removes.length, 1);
  assert.equal(adds.length, 1);
});

test('diffDescriptions 空输入不报错', () => {
  assert.deepEqual(diffDescriptions('', ''), []);
  assert.ok(diffDescriptions('', 'new').length > 0);
  assert.ok(diffDescriptions('old', '').length > 0);
});

test('segment 切分中英文', () => {
  const s = segment('Hello 世界');
  assert.ok(s.includes('Hello'));
  assert.ok(s.includes(' '));
  assert.ok(s.includes('世'));
});

test('descriptionChangeRatio 度量描述改动幅度', () => {
  assert.equal(descriptionChangeRatio('abc', 'abc'), 0);
  assert.equal(descriptionChangeRatio('', 'abc'), 1);
  assert.ok(descriptionChangeRatio('退款金额（元）', '退款金额（分）') > 0);
});

test('isKnownUnit 校验单位 token', () => {
  assert.equal(isKnownUnit('元'), true);
  assert.equal(isKnownUnit('斤'), false);
});

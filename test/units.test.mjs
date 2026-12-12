import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  UNIT_GROUPS,
  knownUnits,
  lookupUnit,
  sameDimension,
  conversionRatio,
  findUnitInText,
  extractFieldUnits,
  isNumericField,
  extractParentheticals,
} from '../src/units.mjs';

test('UNIT_GROUPS 覆盖多个量纲维度', () => {
  assert.ok(UNIT_GROUPS.currency_cny);
  assert.ok(UNIT_GROUPS.duration);
  assert.ok(UNIT_GROUPS.data_size);
});

test('lookupUnit 返回所属量纲与换算因子', () => {
  const hits = lookupUnit('元');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].group, 'currency_cny');
  assert.equal(hits[0].factor, 1);
  assert.deepEqual(lookupUnit('不存在的单位'), []);
});

test('lookupUnit 对未知 token 返回空数组', () => {
  assert.deepEqual(lookupUnit(''), []);
  assert.deepEqual(lookupUnit(null), []);
});

test('knownUnits 列出全部可识别单位', () => {
  const units = knownUnits();
  assert.ok(units.includes('元'));
  assert.ok(units.includes('分'));
  assert.ok(units.includes('秒'));
});

test('sameDimension 判断两个单位是否同一量纲', () => {
  assert.equal(sameDimension('元', '分'), true);
  assert.equal(sameDimension('元', '秒'), false);
  assert.equal(sameDimension('元', '不存在'), false);
});

test('conversionRatio 计算换算乘数', () => {
  assert.equal(conversionRatio('元', '分').factor, 0.01);
  assert.equal(conversionRatio('分', '元').factor, 100);
  assert.equal(conversionRatio('秒', '毫秒').factor, 0.001);
  assert.equal(conversionRatio('元', '秒'), null, '跨量纲返回 null');
});

test('extractParentheticals 识别中英文括号', () => {
  const p = extractParentheticals('金额（元）与大小(MB)');
  assert.equal(p.length, 2);
  assert.equal(p[0].text, '元');
  assert.equal(p[1].text, 'MB');
});

test('findUnitInText: 括号单位', () => {
  const r = findUnitInText('退款金额（元）');
  assert.equal(r.unit, '元');
  assert.equal(r.via, 'parenthetical');
});

test('findUnitInText: 「单位：X」写法', () => {
  const r = findUnitInText('超时时间，单位：毫秒');
  assert.equal(r.unit, '毫秒');
  assert.equal(r.via, 'label');
});

test('findUnitInText: 「以 X 为单位」写法', () => {
  const r = findUnitInText('本工具以秒为单位返回耗时');
  assert.equal(r.unit, '秒');
  assert.equal(r.via, 'phrase');
});

test('findUnitInText: 括号内带「单位:」前缀也能识别', () => {
  const r = findUnitInText('大小（单位: MB）');
  assert.equal(r.unit, 'MB');
});

test('findUnitInText: 无单位信息返回 null', () => {
  assert.equal(findUnitInText('这是一个普通描述'), null);
  assert.equal(findUnitInText(''), null);
  assert.equal(findUnitInText(null), null);
});

test('extractFieldUnits: declared 优先级最高', () => {
  const tool = {
    name: 't',
    description: '',
    inputSchema: {
      type: 'object',
      properties: {
        amount: { type: 'number', 'x-unit': '分', description: '退款金额（元）' },
      },
    },
  };
  const units = extractFieldUnits(tool);
  assert.equal(units.get('amount').unit, '分');
  assert.equal(units.get('amount').via, 'declared');
});

test('extractFieldUnits: described 从参数描述里取单位', () => {
  const tool = {
    name: 't',
    description: '',
    inputSchema: { type: 'object', properties: { amount: { type: 'number', description: '退款金额（元）' } } },
  };
  const units = extractFieldUnits(tool);
  assert.equal(units.get('amount').unit, '元');
  assert.equal(units.get('amount').via, 'described');
});

test('extractFieldUnits: global 只作用于数值字段且不覆盖更精确声明', () => {
  const tool = {
    name: 't',
    description: '本工具以秒为单位。',
    inputSchema: {
      type: 'object',
      properties: {
        timeout: { type: 'number' },
        label: { type: 'string' },
        precise: { type: 'number', description: '耗时（毫秒）' },
      },
    },
  };
  const units = extractFieldUnits(tool);
  assert.equal(units.get('timeout').unit, '秒');
  assert.equal(units.get('timeout').via, 'global');
  assert.equal(units.has('label'), false, '字符串字段不套用全局单位');
  assert.equal(units.get('precise').unit, '毫秒');
  assert.equal(units.get('precise').via, 'described');
});

test('extractFieldUnits: 无 schema 时返回空 Map', () => {
  assert.equal(extractFieldUnits({ name: 't' }).size, 0);
  assert.equal(extractFieldUnits(null).size, 0);
});

test('isNumericField 识别数值型字段', () => {
  assert.equal(isNumericField({ type: 'number' }), true);
  assert.equal(isNumericField({ type: 'integer' }), true);
  assert.equal(isNumericField({ type: ['number', 'null'] }), true);
  assert.equal(isNumericField({ type: 'string' }), false);
  assert.equal(isNumericField(null), false);
});

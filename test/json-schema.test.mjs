import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  isPlainObject,
  schemaTypes,
  allowsNull,
  isUnconstrained,
  propertiesOf,
  requiredOf,
  enumOf,
  boundsOf,
  itemsOf,
  branchesOf,
  resolveSchemaPath,
  isTypeCompatible,
  isEnumCompatible,
  checkValueAgainstSchema,
  jsonTypeOf,
} from '../src/json-schema.mjs';

test('isPlainObject 排除 null 与数组', () => {
  assert.equal(isPlainObject({}), true);
  assert.equal(isPlainObject([]), false);
  assert.equal(isPlainObject(null), false);
  assert.equal(isPlainObject('x'), false);
});

test('schemaTypes 支持 string / 数组 / 缺失三种写法', () => {
  assert.deepEqual(schemaTypes({ type: 'string' }), ['string']);
  assert.deepEqual(schemaTypes({ type: ['string', 'null'] }), ['string', 'null']);
  assert.deepEqual(schemaTypes({}), ['any']);
  assert.deepEqual(schemaTypes(null), ['any']);
});

test('allowsNull 判断类型联合里是否含 null', () => {
  assert.equal(allowsNull({ type: ['string', 'null'] }), true);
  assert.equal(allowsNull({ type: 'string' }), false);
});

test('isUnconstrained 识别无约束 schema', () => {
  assert.equal(isUnconstrained({}), true);
  assert.equal(isUnconstrained({ type: 'any' }), true);
  assert.equal(isUnconstrained({ type: 'string' }), false);
});

test('propertiesOf / requiredOf / enumOf 对非法输入返回空值', () => {
  assert.deepEqual(propertiesOf({ properties: { a: {} } }), { a: {} });
  assert.deepEqual(propertiesOf({ properties: 'x' }), {});
  assert.deepEqual(propertiesOf(null), {});
  assert.deepEqual(requiredOf({ required: ['a'] }), ['a']);
  assert.deepEqual(requiredOf({ required: 'a' }), []);
  assert.equal(enumOf({ enum: ['a'] }).length, 1);
  assert.equal(enumOf({}), null, '缺失 enum 必须与空 enum 区分开');
});

test('boundsOf 读取 minimum/maximum 与 exclusive 变体', () => {
  assert.deepEqual(boundsOf({ minimum: 1, maximum: 9 }), { min: 1, max: 9 });
  assert.deepEqual(boundsOf({}), { min: null, max: null });
  assert.deepEqual(boundsOf({ exclusiveMinimum: 0 }), { min: 0, max: null });
  assert.deepEqual(boundsOf({ minimum: 5, exclusiveMinimum: 10 }), { min: 10, max: null });
  assert.deepEqual(boundsOf({ maximum: 5, exclusiveMaximum: 3 }), { min: null, max: 3 });
});

test('itemsOf 支持对象与数组两种 items 写法', () => {
  assert.deepEqual(itemsOf({ items: { type: 'string' } }), { type: 'string' });
  assert.deepEqual(itemsOf({ items: [{ type: 'string' }] }), { type: 'string' });
  assert.equal(itemsOf({}), null);
});

test('branchesOf 收集 anyOf 与 oneOf', () => {
  const s = { anyOf: [{ type: 'string' }], oneOf: [{ type: 'number' }] };
  assert.equal(branchesOf(s).length, 2);
  assert.deepEqual(branchesOf({}), []);
});

test('resolveSchemaPath 沿属性路径下钻', () => {
  const schema = {
    type: 'object',
    properties: {
      a: { type: 'object', properties: { b: { type: 'string' } } },
      list: { type: 'array', items: { type: 'number' } },
    },
  };
  assert.equal(resolveSchemaPath(schema, ['a', 'b']).type, 'string');
  assert.equal(resolveSchemaPath(schema, ['list']).type, 'array');
  assert.equal(resolveSchemaPath(schema, ['nope']), null);
});

test('isTypeCompatible: 旧类型集合必须是新集合的子集', () => {
  assert.equal(isTypeCompatible(['string'], ['string']).compatible, true);
  assert.equal(isTypeCompatible(['number'], ['number', 'integer']).compatible, true);
  assert.equal(isTypeCompatible(['integer'], ['number']).compatible, true, 'integer → number 是放宽');
  assert.equal(isTypeCompatible(['number'], ['integer']).compatible, false, 'number → integer 是收窄');
  assert.equal(isTypeCompatible(['string'], ['number']).compatible, false);
  assert.equal(isTypeCompatible(['any'], ['string']).compatible, true, 'any 不制造假阳性');
  assert.equal(isTypeCompatible(['string'], ['any']).compatible, true);
});

test('isTypeCompatible 失败时给出原因', () => {
  const r = isTypeCompatible(['string'], ['number']);
  assert.equal(r.compatible, false);
  assert.match(r.reason, /string/);
});

test('isEnumCompatible: 旧枚举必须被新枚举包含', () => {
  assert.equal(isEnumCompatible(['a', 'b'], ['a', 'b', 'c']).compatible, true);
  assert.equal(isEnumCompatible(['a', 'b'], ['a', 'b']).compatible, true);
  const r = isEnumCompatible(['a', 'b'], ['a']);
  assert.equal(r.compatible, false);
  assert.deepEqual(r.removed, ['b']);
});

test('isEnumCompatible: 新 schema 无 enum 视为放宽', () => {
  assert.equal(isEnumCompatible(['a'], null).compatible, true);
  assert.equal(isEnumCompatible(null, ['a']).compatible, true);
});

test('isEnumCompatible 用 JSON 序列化比较，区分 1 与 "1"', () => {
  assert.equal(isEnumCompatible([1], ['1']).compatible, false);
  assert.equal(isEnumCompatible([1], [1]).compatible, true);
});

test('jsonTypeOf 区分 integer 与 number', () => {
  assert.equal(jsonTypeOf(1), 'integer');
  assert.equal(jsonTypeOf(1.5), 'number');
  assert.equal(jsonTypeOf(null), 'null');
  assert.equal(jsonTypeOf([]), 'array');
  assert.equal(jsonTypeOf({}), 'object');
  assert.equal(jsonTypeOf('x'), 'string');
});

test('checkValueAgainstSchema: 缺必填参数报错', () => {
  const schema = { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] };
  const r = checkValueAgainstSchema(schema, {}, 'args');
  assert.equal(r.ok, false);
  assert.match(r.issues[0], /缺少必填参数/);
});

test('checkValueAgainstSchema: 类型不符报错并给出路径', () => {
  const schema = { type: 'object', properties: { a: { type: 'string' } } };
  const r = checkValueAgainstSchema(schema, { a: 5 }, 'args');
  assert.equal(r.ok, false);
  assert.match(r.issues[0], /args\.a/);
});

test('checkValueAgainstSchema: integer 满足 number 约束', () => {
  const schema = { type: 'object', properties: { n: { type: 'number' } } };
  assert.equal(checkValueAgainstSchema(schema, { n: 5 }, 'args').ok, true);
});

test('checkValueAgainstSchema: 枚举越界报错', () => {
  const schema = { type: 'object', properties: { s: { type: 'string', enum: ['x'] } } };
  const r = checkValueAgainstSchema(schema, { s: 'y' }, 'args');
  assert.equal(r.ok, false);
  assert.match(r.issues[0], /不在允许的枚举/);
});

test('checkValueAgainstSchema: 数值边界检查', () => {
  const schema = { type: 'object', properties: { n: { type: 'number', minimum: 1, maximum: 9 } } };
  assert.equal(checkValueAgainstSchema(schema, { n: 5 }, 'args').ok, true);
  assert.equal(checkValueAgainstSchema(schema, { n: 0 }, 'args').ok, false);
  assert.equal(checkValueAgainstSchema(schema, { n: 10 }, 'args').ok, false);
});

test('checkValueAgainstSchema: 递归校验嵌套对象', () => {
  const schema = {
    type: 'object',
    properties: { outer: { type: 'object', properties: { inner: { type: 'string' } }, required: ['inner'] } },
  };
  assert.equal(checkValueAgainstSchema(schema, { outer: { inner: 'v' } }, 'args').ok, true);
  const r = checkValueAgainstSchema(schema, { outer: {} }, 'args');
  assert.equal(r.ok, false);
  assert.match(r.issues[0], /args\.outer\.inner/);
});

test('checkValueAgainstSchema: 递归校验数组元素', () => {
  const schema = { type: 'object', properties: { list: { type: 'array', items: { type: 'number' } } } };
  assert.equal(checkValueAgainstSchema(schema, { list: [1, 2] }, 'args').ok, true);
  const r = checkValueAgainstSchema(schema, { list: [1, 'x'] }, 'args');
  assert.equal(r.ok, false);
  assert.match(r.issues[0], /args\.list\[1\]/);
});

test('checkValueAgainstSchema: 合法输入返回空 issues', () => {
  const schema = { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] };
  const r = checkValueAgainstSchema(schema, { a: 'v' }, 'args');
  assert.equal(r.ok, true);
  assert.deepEqual(r.issues, []);
});

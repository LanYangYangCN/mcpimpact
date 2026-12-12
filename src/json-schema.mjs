/**
 * json-schema.mjs —— JSON Schema 子集的操作原语（纯叶子模块）
 *
 * 只依赖标准库，不 import 任何其他内部模块。
 * 这里刻意不实现完整的 JSON Schema 2019-20：MCP 的 inputSchema 在实践中
 * 90% 是 object + properties + required + enum + type 这一档，
 * 把这部分做扎实比铺开做全更值钱。
 */

/** 是否是普通对象（排除 null 与数组）。 */
export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 取 schema 的 type。
 * 兼容两种写法：`"type": "string"` 与 `"type": ["string", "null"]`。
 * 返回字符串数组，永远不会是 null（无 type 视为 any → ["any"]）。
 */
export function schemaTypes(schema) {
  if (!isPlainObject(schema)) return ['any'];
  const t = schema.type;
  if (typeof t === 'string') return [t];
  if (Array.isArray(t)) return t.filter((x) => typeof x === 'string');
  return ['any'];
}

/** schema 是否允许 null。 */
export function allowsNull(schema) {
  return schemaTypes(schema).includes('null');
}

/** schema 是否完全没有约束类型（any）。 */
export function isUnconstrained(schema) {
  const types = schemaTypes(schema);
  return types.length === 0 || (types.length === 1 && types[0] === 'any');
}

/**
 * 取 schema 的 properties（永远返回对象，缺失时为空对象）。
 */
export function propertiesOf(schema) {
  if (!isPlainObject(schema)) return {};
  const props = schema.properties;
  return isPlainObject(props) ? props : {};
}

/**
 * 取 schema 的 required 字段列表（永远返回数组）。
 */
export function requiredOf(schema) {
  if (!isPlainObject(schema)) return [];
  const req = schema.required;
  if (!Array.isArray(req)) return [];
  return req.filter((x) => typeof x === 'string');
}

/**
 * 取 schema 的 enum 列表。若无 enum 返回 null（区别于 enum: [] 这种非法但存在的情况）。
 */
export function enumOf(schema) {
  if (!isPlainObject(schema)) return null;
  if (!Array.isArray(schema.enum)) return null;
  return schema.enum.slice();
}

/**
 * 数值边界。返回 { min, max }，缺失为 null。
 * 同时兼容 exclusiveMinimum / exclusiveMaximum。
 */
export function boundsOf(schema) {
  if (!isPlainObject(schema)) return { min: null, max: null };
  let min = typeof schema.minimum === 'number' ? schema.minimum : null;
  let max = typeof schema.maximum === 'number' ? schema.maximum : null;
  if (typeof schema.exclusiveMinimum === 'number') {
    min = min === null ? schema.exclusiveMinimum : Math.max(min, schema.exclusiveMinimum);
  }
  if (typeof schema.exclusiveMaximum === 'number') {
    max = max === null ? schema.exclusiveMaximum : Math.min(max, schema.exclusiveMaximum);
  }
  return { min, max };
}

/**
 * 取数组元素的 schema。items 可以是对象或数组（取第一个）。
 */
export function itemsOf(schema) {
  if (!isPlainObject(schema)) return null;
  const items = schema.items;
  if (isPlainObject(items)) return items;
  if (Array.isArray(items) && items.length > 0 && isPlainObject(items[0])) return items[0];
  return null;
}

/**
 * 取联合分支。anyOf / oneOf 都按"可选分支"处理（保守：只要有一个分支兼容就算兼容）。
 */
export function branchesOf(schema) {
  if (!isPlainObject(schema)) return [];
  const out = [];
  if (Array.isArray(schema.anyOf)) out.push(...schema.anyOf.filter(isPlainObject));
  if (Array.isArray(schema.oneOf)) out.push(...schema.oneOf.filter(isPlainObject));
  return out;
}

/**
 * 在 schema 树上按路径查找子 schema。
 * 路径形如 ['params', 'limit']，遇到 array 的 items 会自动下钻。
 */
export function resolveSchemaPath(schema, path) {
  let cur = schema;
  for (const seg of path) {
    if (!isPlainObject(cur)) return null;
    const props = propertiesOf(cur);
    if (Object.prototype.hasOwnProperty.call(props, seg)) {
      cur = props[seg];
      continue;
    }
    const items = itemsOf(cur);
    if (items) {
      cur = items;
      continue;
    }
    const branches = branchesOf(cur);
    if (branches.length > 0) {
      cur = branches[0];
      continue;
    }
    return null;
  }
  return isPlainObject(cur) ? cur : null;
}

/**
 * 类型兼容性矩阵。
 *
 * 语义：**旧 schema 允许的每一个值，新 schema 是否也允许**。
 * 只有"旧 ⊆ 新"才算兼容（安全）；反向是破坏性的（收窄）。
 *
 * 键 = 旧类型，值 = 能完整接受旧类型全部取值的新类型集合：
 *   old 'number'  → new 'number'      ✅ 同样的值空间
 *   old 'number'  → new 'integer'     ❌ 收窄：1.5 原本合法，现在不合法
 *   old 'integer' → new 'number'      ✅ 放宽：整数是数的子集
 *   old 'integer' → new 'integer'     ✅
 */
const TYPE_COMPAT = {
  'string': new Set(['string']),
  'number': new Set(['number']),
  'integer': new Set(['integer', 'number']),
  'boolean': new Set(['boolean']),
  'object': new Set(['object']),
  'array': new Set(['array']),
  'null': new Set(['null']),
};

/**
 * 判断旧类型集合的每个成员是否都被新类型集合接受。
 * @returns {{compatible: boolean, reason?: string}}
 */
export function isTypeCompatible(oldTypes, newTypes) {
  const o = oldTypes.filter((t) => t !== 'any');
  const n = newTypes.filter((t) => t !== 'any');
  if (o.length === 0 || n.length === 0) return { compatible: true };
  for (const t of o) {
    const allowed = TYPE_COMPAT[t];
    if (!allowed) continue; // 未知类型名，放行（不制造假阳性）
    const ok = n.some((nt) => allowed.has(nt));
    if (!ok) {
      return {
        compatible: false,
        reason: `旧类型 ${t} 在新 schema 中不受支持（新类型：${n.join('|') || '未声明'}）`,
      };
    }
  }
  // 新类型额外允许 null，而旧类型不含 null → 属于放宽，不算破坏
  return { compatible: true };
}

/**
 * 判断旧 enum 的每个值是否仍在新 enum 中。
 * @returns {{compatible: boolean, removed?: any[]}}
 */
export function isEnumCompatible(oldEnum, newEnum) {
  if (oldEnum === null) return { compatible: true };
  if (newEnum === null) return { compatible: true }; // 新 schema 无 enum 约束 → 放宽
  const newSet = new Set(newEnum.map((v) => JSON.stringify(v)));
  const removed = oldEnum.filter((v) => !newSet.has(JSON.stringify(v)));
  return { compatible: removed.length === 0, removed };
}

/**
 * 判断一个具体值是否符合 schema（子集校验，用于 validate 命令）。
 * 只校验 type / required / enum / 边界 / 嵌套一层数组元素。
 * @returns {{ok: boolean, issues: string[]}}
 */
export function checkValueAgainstSchema(schema, value, path = 'args') {
  const issues = [];
  if (!isPlainObject(schema)) return { ok: true, issues };

  const types = schemaTypes(schema);
  if (!isUnconstrained(schema)) {
    const actual = jsonTypeOf(value);
    // 正确的兼容方向：schema 说 number，则整数值合法；
    // schema 说 integer，则 1.5 这类值**不合法**（不能反过来宽松）。
    const ok = types.includes(actual) || (types.includes('number') && actual === 'integer');
    if (!ok) {
      issues.push(`${path}: 期望类型 ${types.join('|')}，实际为 ${actual}`);
      return { ok: false, issues };
    }
  }

  const enumValues = enumOf(schema);
  if (enumValues !== null) {
    const hit = enumValues.some((v) => JSON.stringify(v) === JSON.stringify(value));
    if (!hit) {
      issues.push(`${path}: 值 ${JSON.stringify(value)} 不在允许的枚举 ${JSON.stringify(enumValues)} 内`);
    }
  }

  const { min, max } = boundsOf(schema);
  if (typeof value === 'number') {
    if (min !== null && value < min) issues.push(`${path}: 值 ${value} 小于下界 ${min}`);
    if (max !== null && value > max) issues.push(`${path}: 值 ${value} 大于上界 ${max}`);
  }

  if (isPlainObject(value)) {
    for (const req of requiredOf(schema)) {
      if (!Object.prototype.hasOwnProperty.call(value, req)) {
        issues.push(`${path}.${req}: 缺少必填参数`);
      }
    }
    const props = propertiesOf(schema);
    for (const [key, sub] of Object.entries(props)) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      const subResult = checkValueAgainstSchema(sub, value[key], `${path}.${key}`);
      issues.push(...subResult.issues);
    }
  }

  if (Array.isArray(value)) {
    const itemSchema = itemsOf(schema);
    if (itemSchema) {
      value.forEach((item, i) => {
        const subResult = checkValueAgainstSchema(itemSchema, item, `${path}[${i}]`);
        issues.push(...subResult.issues);
      });
    }
  }

  return { ok: issues.length === 0, issues };
}

/**
 * JSON 值的运行时类型名（用于与 schema 的 type 比对）。
 */
export function jsonTypeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  const t = typeof value;
  if (t === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  if (t === 'object') return 'object';
  if (t === 'boolean') return 'boolean';
  if (t === 'string') return 'string';
  return t;
}

/**
 * units.mjs —— 量纲词典与单位提取（纯叶子模块）
 *
 * 只依赖标准库与 json-schema.mjs，不 import 任何其他内部模块。
 *
 * 为什么要做量纲：
 *   企业侧把 MCP 变更分为三类——结构破坏、语义漂移、权限放大。
 *   后两类的典型事故是「schema 一个字节都没变，但值的含义变了」：
 *     amount 参数，描述从「退款金额（元）」改成「退款金额（分）」，
 *     JSON Schema 完全兼容，所有 schema diff 工具都会报 "no change"，
 *     而历史调用里所有 amount=100（元）现在实际变成 100 分 —— 少退 99 元。
 *
 *   这一层靠 schema diff 是看不出来的，必须读"人写的文字"。
 */

/**
 * 量纲组。members 的因子是"1 个该单位 = 多少个基准单位"。
 */
export const UNIT_GROUPS = {
  currency_cny: {
    label: '人民币金额',
    base: '元',
    members: { '元': 1, '角': 0.1, '分': 0.01 },
  },
  duration: {
    label: '时长',
    base: '毫秒',
    members: { '毫秒': 1, '秒': 1000, '分钟': 60000, '小时': 3600000, '天': 86400000 },
  },
  data_size: {
    label: '数据大小',
    base: '字节',
    members: { '字节': 1, 'KB': 1024, 'MB': 1048576, 'GB': 1073741824, 'TB': 1099511627776 },
  },
  length: {
    label: '长度',
    base: '米',
    members: { '毫米': 0.001, '厘米': 0.01, '米': 1, '千米': 1000 },
  },
  ratio: {
    label: '比率',
    base: '比例',
    members: { '%': 0.01, '百分比': 0.01, '比例': 1, '百分点': 0.01 },
  },
};

/** 单位 token → { group, factor } 的反查表。 */
const UNIT_INDEX = (() => {
  const idx = new Map();
  for (const [groupName, group] of Object.entries(UNIT_GROUPS)) {
    for (const [unit, factor] of Object.entries(group.members)) {
      if (!idx.has(unit)) idx.set(unit, []);
      idx.get(unit).push({ group: groupName, factor, label: group.label });
    }
  }
  return idx;
})();

/**
 * 查一个单位 token 属于哪些量纲组。
 * @returns {Array<{group: string, factor: number, label: string}>}
 */
export function lookupUnit(token) {
  if (typeof token !== 'string') return [];
  const key = token.trim();
  return UNIT_INDEX.get(key) || [];
}

/**
 * 列出所有可识别的单位 token（用于 CLI 展示与自定义扩展比对）。
 */
export function knownUnits() {
  return [...UNIT_INDEX.keys()];
}

/**
 * 判断两个单位是否属于同一量纲组。
 */
export function sameDimension(unitA, unitB) {
  const a = lookupUnit(unitA);
  const b = lookupUnit(unitB);
  if (a.length === 0 || b.length === 0) return false;
  return a.some((x) => b.some((y) => x.group === y.group));
}

/**
 * 计算从旧单位换算到新单位的乘数。
 * 同量纲返回 oldUnit→newUnit 的因子比；不同量纲返回 null。
 */
export function conversionRatio(oldUnit, newUnit) {
  const a = lookupUnit(oldUnit);
  const b = lookupUnit(newUnit);
  for (const x of a) {
    for (const y of b) {
      if (x.group === y.group) {
        return { factor: y.factor / x.factor, group: x.group, label: x.label };
      }
    }
  }
  return null;
}

/**
 * 括号内的内容（支持中英文括号）。
 * @returns {Array<{text: string, start: number, end: number}>}
 */
export function extractParentheticals(text) {
  if (typeof text !== 'string' || !text) return [];
  const out = [];
  const re = /[（(]([^（()）]*)[)）]/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    out.push({ text: m[1], start: m.index, end: m.index + m[0].length });
  }
  return out;
}

/**
 * 从一段描述文本里找出单位。
 *
 * 支持的写法：
 *   「退款金额（元）」          → 元
 *   「退款金额(单位: 分)」      → 分
 *   「以秒为单位」              → 秒
 *   「单位：毫秒」              → 毫秒
 *   「timeout in milliseconds」  → （英文，走显式声明路径，不猜测）
 *
 * @returns {{unit: string, group: string, factor: number, via: string}|null}
 */
export function findUnitInText(text) {
  if (typeof text !== 'string' || !text) return null;

  // 1) 括号内优先
  for (const paren of extractParentheticals(text)) {
    const stripped = paren.text.replace(/^\s*单位\s*[:：]?\s*/, '').trim();
    const hits = lookupUnit(stripped);
    if (hits.length > 0) return { ...hits[0], unit: stripped, via: 'parenthetical' };
  }

  // 2) 「以 X 为单位」
  const m1 = text.match(/以\s*([^\s，。；、,;]{1,6}?)\s*为单位/);
  if (m1) {
    const hits = lookupUnit(m1[1]);
    if (hits.length > 0) return { ...hits[0], unit: m1[1], via: 'phrase' };
  }

  // 3) 「单位：X」
  const m2 = text.match(/单位\s*[:：]\s*([^\s，。；、,;)）]{1,6})/);
  if (m2) {
    const hits = lookupUnit(m2[1]);
    if (hits.length > 0) return { ...hits[0], unit: m2[1], via: 'label' };
  }

  return null;
}

/**
 * 提取字段级单位声明。
 *
 * 来源与置信度（从高到低）：
 *   declared  —— schema 里显式写了 x-unit / unit 扩展字段
 *   described —— 参数自己的 description 里带括号单位
 *   global    —— 工具描述里声明「以 X 为单位」
 *
 * @param {object} tool 归一化后的工具
 * @returns {Map<string, {unit: string, group: string, factor: number, via: string}>}
 */
export function extractFieldUnits(tool) {
  const out = new Map();
  const schema = tool?.inputSchema;
  if (!schema || typeof schema !== 'object') return out;

  const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};

  for (const [name, sub] of Object.entries(props)) {
    if (!sub || typeof sub !== 'object') continue;

    // declared：显式扩展字段
    const declared = sub['x-unit'] ?? sub.unit;
    if (typeof declared === 'string') {
      const hits = lookupUnit(declared);
      if (hits.length > 0) {
        out.set(name, { ...hits[0], unit: declared, via: 'declared' });
        continue;
      }
    }

    // described：参数描述里的括号单位
    if (typeof sub.description === 'string') {
      const found = findUnitInText(sub.description);
      if (found) {
        out.set(name, { ...found, via: 'described' });
        continue;
      }
    }
  }

  // global：工具描述里的全局单位声明（不覆盖更精确的字段级声明）
  const globalFound = findUnitInText(tool?.description || '');
  if (globalFound) {
    for (const [name, sub] of Object.entries(props)) {
      if (out.has(name)) continue;
      const types = sub?.type;
      const numeric = types === 'number' || types === 'integer';
      if (!numeric) continue;
      out.set(name, { ...globalFound, via: 'global' });
    }
  }

  return out;
}

/**
 * 判断字段是否为数值型（量纲漂移只可能发生在数值字段上）。
 */
export function isNumericField(schema) {
  if (!schema || typeof schema !== 'object') return false;
  const t = schema.type;
  if (t === 'number' || t === 'integer') return true;
  if (Array.isArray(t) && t.some((x) => x === 'number' || x === 'integer')) return true;
  return false;
}

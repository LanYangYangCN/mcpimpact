/**
 * semantic.mjs —— 语义层变更：描述改写与量纲漂移（纯叶子模块）
 *
 * 只依赖标准库与 json-schema.mjs / units.mjs / changes.mjs(RULES 表)，
 * 不 import 其他内部模块。
 *
 * 这一层是本项目与竞品的关键分界：
 *   竞品看到 schema 没变 → 报 "no change"；
 *   本项目看到「schema 没变但单位的含义变了」→ 报 breaking。
 */

import { propertiesOf, schemaTypes } from './json-schema.mjs';
import {
  extractFieldUnits,
  sameDimension,
  conversionRatio,
  isNumericField,
  lookupUnit,
} from './units.mjs';

/**
 * 检测量纲漂移。
 *
 * 触发条件（三条同时成立）：
 *   1. 同一字段在 old / new 两侧都有单位声明
 *   2. 两个单位不同
 *   3. 两个单位属于同一量纲组（可换算）且字段是数值型
 *
 * @returns {Array<object>} MC021 / MC023 变更列表
 */
export function detectUnitDrift(oldTool, newTool) {
  const changes = [];
  const oldUnits = extractFieldUnits(oldTool);
  const newUnits = extractFieldUnits(newTool);
  const oldProps = propertiesOf(oldTool?.inputSchema);
  const newProps = propertiesOf(newTool?.inputSchema);

  for (const [field, oldInfo] of oldUnits) {
    const newInfo = newUnits.get(field);
    if (!newInfo) {
      // 旧版声明了单位，新版不再声明 —— 信息丢失，无法自动判定，但必须提示
      changes.push({
        code: 'MC023',
        tool: newTool.name,
        path: `args.${field}`,
        message: `工具 ${newTool.name} 的参数 ${field} 不再声明单位（旧版为「${oldInfo.unit}」）`,
        confidence: 'certain',
        detail: { field, oldUnit: oldInfo.unit, newUnit: null, oldVia: oldInfo.via },
        remediation: `单位声明丢失，无法自动判断语义是否变化；请对照 server 变更说明人工确认 ${field} 的量纲`,
      });
      continue;
    }

    if (oldInfo.unit === newInfo.unit) continue;

    const numeric = isNumericField(oldProps[field]) || isNumericField(newProps[field]);
    if (!numeric) continue;

    const ratio = conversionRatio(oldInfo.unit, newInfo.unit);
    if (!ratio) {
      changes.push({
        code: 'MC023',
        tool: newTool.name,
        path: `args.${field}`,
        message: `工具 ${newTool.name} 的参数 ${field} 单位从「${oldInfo.unit}」变成「${newInfo.unit}」（跨量纲，无法自动换算）`,
        confidence: 'certain',
        detail: { field, oldUnit: oldInfo.unit, newUnit: newInfo.unit, oldVia: oldInfo.via, newVia: newInfo.via },
        remediation: `单位从 ${oldInfo.unit} 改为 ${newInfo.unit} 属于跨量纲变更，必须人工确定换算关系`,
      });
      continue;
    }

    // 置信度分级：
    //   declared —— schema 里显式写了 x-unit，是机器可读的事实
    //   described —— 参数描述里带括号单位，是人写的明确声明
    //   global —— 工具级「以 X 为单位」，套到每个数值字段上，可能张冠李戴
    // 前两类视为确定；只要掺进 global，就降级为待人工确认。
    const precise = oldInfo.via === 'declared' || newInfo.via === 'declared' ||
      oldInfo.via === 'described' || newInfo.via === 'described';
    const certainty = precise ? 'certain' : 'inferred';
    const direction = ratio.factor === 1
      ? '等价'
      : ratio.factor < 1
        ? `缩小 ${roundFactor(1 / ratio.factor)} 倍`
        : `放大 ${roundFactor(ratio.factor)} 倍`;

    changes.push({
      code: 'MC021',
      tool: newTool.name,
      path: `args.${field}`,
      message: `工具 ${newTool.name} 的参数 ${field} 量纲漂移：${oldInfo.unit} → ${newInfo.unit}（数值${direction}），schema 类型未变`,
      confidence: certainty,
      detail: {
        field,
        oldUnit: oldInfo.unit,
        newUnit: newInfo.unit,
        factor: ratio.factor,
        group: ratio.group,
        groupLabel: ratio.label,
        oldVia: oldInfo.via,
        newVia: newInfo.via,
        schemaTypeBefore: schemaTypes(oldProps[field]).join('|'),
        schemaTypeAfter: schemaTypes(newProps[field]).join('|'),
      },
      remediation:
        `JSON Schema 完全兼容，schema diff 检测不到这一条。历史调用里 ${field} 的值需乘以 ${ratio.factor}` +
        `（${oldInfo.unit} → ${newInfo.unit}）才能保持语义不变`,
    });
  }

  return changes;
}

/**
 * 描述文本的可读差异。
 *
 * 用 LCS 对"词/字"做对齐，输出 { type, text } 序列。
 * 中文按字切、英文数字按词切，保证差异片段可读。
 */
export function diffDescriptions(oldText, newText) {
  const a = segment(oldText || '');
  const b = segment(newText || '');
  if (a.length === 0 && b.length === 0) return [];

  const lcs = lcsMatrix(a, b);
  const out = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      pushSegment(out, 'equal', a[i]);
      i += 1;
      j += 1;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      pushSegment(out, 'remove', a[i]);
      i += 1;
    } else {
      pushSegment(out, 'add', b[j]);
      j += 1;
    }
  }
  while (i < a.length) {
    pushSegment(out, 'remove', a[i]);
    i += 1;
  }
  while (j < b.length) {
    pushSegment(out, 'add', b[j]);
    j += 1;
  }
  return out;
}

/**
 * 把描述切成片段：英文/数字按词，中文按字，空白单独保留。
 */
export function segment(text) {
  if (typeof text !== 'string' || !text) return [];
  return text.match(/[A-Za-z0-9_.]+|\s+|[\s\S]/g) || [];
}

/**
 * LCS 长度矩阵（滚动数组优化为完整矩阵，便于回溯）。
 */
function lcsMatrix(a, b) {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  return dp;
}

/**
 * 合并相邻同类片段，减少输出噪声。
 */
function pushSegment(out, type, text) {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.type === type) {
    last.text += text;
    return;
  }
  out.push({ type, text });
}

/**
 * 渲染文本差异为多行字符串。
 */
export function renderDiff(segments) {
  const lines = [];
  for (const seg of segments) {
    if (seg.type === 'equal') {
      lines.push(`  ${seg.text}`);
    } else if (seg.type === 'remove') {
      lines.push(`- ${seg.text}`);
    } else {
      lines.push(`+ ${seg.text}`);
    }
  }
  return lines.join('\n');
}

/**
 * 计算描述变化的"显著程度"，用于区分"改了个错别字"和"换了个语义"。
 *
 * 判据：被改动的字符数 / 原文长度。
 */
export function descriptionChangeRatio(oldText, newText) {
  const oldLen = (oldText || '').length;
  if (oldLen === 0) return newText ? 1 : 0;
  const segs = diffDescriptions(oldText, newText);
  let changed = 0;
  for (const s of segs) {
    if (s.type !== 'equal') changed += s.text.trim().length;
  }
  return changed / oldLen;
}

/**
 * 单位 token 是否被识别（供 CLI 校验用户自定义词典）。
 */
export function isKnownUnit(token) {
  return lookupUnit(token).length > 0;
}

/**
 * 格式化换算因子，去掉浮点噪声。
 */
function roundFactor(factor) {
  if (!Number.isFinite(factor)) return String(factor);
  const rounded = Math.round(factor * 1000) / 1000;
  return String(rounded);
}

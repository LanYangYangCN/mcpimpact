/**
 * changes.mjs —— 两个工具表面之间的变更检测（纯叶子模块）
 *
 * 只依赖标准库与 json-schema.mjs / surface.mjs，不 import 任何其他内部模块。
 *
 * 变更分三层，这是本项目最重要的分类设计（对应企业侧真实痛点）：
 *
 *   structural  结构性破坏 —— 调用会直接失败（参数校验错误 / 工具不存在）
 *   semantic    语义漂移   —— 调用会成功，但结果不是你要的（schema 往往完全兼容）
 *   permission  权限放大   —— 调用行为不变，但工具的实际能力变了（只读 → 可写）
 *
 * 关键点：竞品（mcp-surface-diff / mcp-contracts / mcp-observer）只做第一层，
 * 且第一层还停留在"schema 表面"——不区分这条变更是否真的影响到调用方。
 */

/* eslint-disable no-multi-spaces */

import {
  isPlainObject,
  schemaTypes,
  propertiesOf,
  requiredOf,
  enumOf,
  boundsOf,
  isTypeCompatible,
  isEnumCompatible,
  jsonTypeOf,
} from './json-schema.mjs';
import { indexTools } from './surface.mjs';
import { detectUnitDrift } from './semantic.mjs';

/**
 * 规则元数据表。code → 语义描述。
 * 影响分析阶段会读这张表，把「变更」翻译成「调用为什么坏」。
 */
export const RULES = {
  MC001: { kind: 'structural', severity: 'breaking', title: '工具被删除', affects: 'call-fails' },
  MC002: { kind: 'structural', severity: 'safe', title: '新增工具', affects: 'none' },
  MC003: { kind: 'structural', severity: 'breaking', title: '工具被重命名', affects: 'call-fails' },
  MC010: { kind: 'structural', severity: 'breaking', title: '新增必填参数', affects: 'call-fails' },
  MC011: { kind: 'structural', severity: 'safe', title: '必填参数被移除', affects: 'none' },
  MC012: { kind: 'structural', severity: 'breaking', title: '参数被重命名', affects: 'call-fails' },
  MC013: { kind: 'structural', severity: 'breaking', title: '参数类型收窄', affects: 'call-fails' },
  MC014: { kind: 'structural', severity: 'safe', title: '参数类型放宽', affects: 'none' },
  MC015: { kind: 'structural', severity: 'breaking', title: '枚举值被移除', affects: 'call-fails' },
  MC016: { kind: 'structural', severity: 'warning', title: '枚举值被新增', affects: 'behavior' },
  MC017: { kind: 'structural', severity: 'breaking', title: '数值下界收紧', affects: 'call-fails' },
  MC018: { kind: 'structural', severity: 'breaking', title: '数值上界收紧', affects: 'call-fails' },
  MC019: { kind: 'structural', severity: 'safe', title: '可选参数被移除', affects: 'none' },
  MC01A: { kind: 'structural', severity: 'breaking', title: '新增 additionalProperties:false', affects: 'call-fails' },
  MC01B: { kind: 'structural', severity: 'warning', title: 'outputSchema 变更', affects: 'behavior' },
  MC01C: { kind: 'structural', severity: 'safe', title: '新增可选参数', affects: 'none' },
  MC020: { kind: 'semantic', severity: 'warning', title: '工具描述被改写', affects: 'behavior' },
  MC021: { kind: 'semantic', severity: 'breaking', title: '量纲漂移', affects: 'wrong-value' },
  MC022: { kind: 'semantic', severity: 'warning', title: '默认值改变', affects: 'behavior' },
  MC023: { kind: 'semantic', severity: 'warning', title: '单位声明变化或消失', affects: 'behavior' },
  MC030: { kind: 'permission', severity: 'breaking', title: '只读声明被撤销', affects: 'escalation' },
  MC031: { kind: 'permission', severity: 'breaking', title: '新增破坏性操作声明', affects: 'escalation' },
  MC032: { kind: 'permission', severity: 'warning', title: '幂等性声明改变', affects: 'behavior' },
};

/**
 * 检测两个表面之间的全部变更。
 *
 * @param {object} oldSurface normalizeSurface 的输出
 * @param {object} newSurface normalizeSurface 的输出
 * @returns {Array<object>} 变更列表（顺序稳定）
 */
export function detectChanges(oldSurface, newSurface) {
  const oldTools = indexTools(oldSurface);
  const newTools = indexTools(newSurface);
  const changes = [];

  // 1) 先做重命名配对（删除+新增的推断），避免把重命名报成"删一个加一个"
  const { renames, removed, added } = pairTools(oldTools, newTools);

  for (const [from, to] of renames) {
    changes.push({
      code: 'MC003',
      tool: to,
      previousTool: from,
      path: 'tool',
      message: `工具 ${from} 被重命名为 ${to}`,
      confidence: 'inferred',
      detail: { from, to },
      remediation: `把所有对 ${from} 的调用改为调用 ${to}（参数结构未变，可直接替换工具名）`,
    });
  }

  for (const name of removed) {
    changes.push({
      code: 'MC001',
      tool: name,
      path: 'tool',
      message: `工具 ${name} 已从 server 中移除`,
      confidence: 'certain',
      detail: {},
      remediation: `改用替代工具，或在调用前拦截对 ${name} 的调用`,
    });
  }

  for (const name of added) {
    changes.push({
      code: 'MC002',
      tool: name,
      path: 'tool',
      message: `新增工具 ${name}`,
      confidence: 'certain',
      detail: {},
      remediation: '无需改动；确认是否需要接入',
    });
  }

  // 2) 逐工具比对（重命名的工具按新名字比对）
  const comparedOld = new Map();
  const renameTargets = new Set(renames.map(([, to]) => to));
  for (const [from, to] of renames) comparedOld.set(to, oldTools.get(from));
  for (const [name, tool] of oldTools) {
    if (renameTargets.has(name)) continue; // 已被重命名配对占用
    comparedOld.set(name, tool);
  }

  for (const [name, oldTool] of comparedOld) {
    const newTool = newTools.get(name);
    if (!newTool) continue; // 已在上面报过删除/重命名
    changes.push(...compareTool(oldTool, newTool));
    // 语义层：量纲漂移。schema 常常完全兼容，只有这一层能发现。
    changes.push(...detectUnitDrift(oldTool, newTool));
  }

  return sortChanges(changes);
}

/**
 * 把删除的工具与新增的工具做配对，识别重命名。
 *
 * 配对语义（重要）：
 *   同名的工具**默认就是同一个工具**。不能因为"改名 + 加了个参数"导致
 *   properties 集合变了，就把老工具判成"被删除"、新工具判成"新增"——
 *   那样增量升级会被报成一次删除 + 一次新增，比不做 diff 还糟。
 *   只有**在旧版本里存在、新版本里消失了**的名字，才有资格进入重命名推断。
 *
 * 判据（保守，避免误报）：
 *   - properties 键集合的 Jaccard 相似度 ≥ 0.8
 *   - required 集合完全一致
 *   - 工具描述的 token Jaccard 相似度 ≥ 0.5（有描述时）
 */
export function pairTools(oldTools, newTools) {
  const renames = [];
  const removed = [];
  const added = [];

  const oldNames = [...oldTools.keys()];
  const newNames = [...newTools.keys()];
  const newNameSet = new Set(newNames);

  // 1) 同名工具直接配对
  const commonOld = [];
  const vanishingOld = [];
  for (const name of oldNames) {
    if (newNameSet.has(name)) commonOld.push(name);
    else vanishingOld.push(name);
  }

  // 2) 新增的名字（同样名字已配对的不算新增）
  const candidates = newNames.filter((n) => !oldNames.includes(n));

  // 3) 消失的名字尝试在新增的名字里找重命名对应物
  const usedCandidates = new Set();
  for (const oldName of vanishingOld) {
    const oldTool = oldTools.get(oldName);
    let best = null;
    let bestScore = 0;
    for (const newName of candidates) {
      if (usedCandidates.has(newName)) continue;
      const score = renameScore(oldTool, newTools.get(newName));
      if (score > bestScore) {
        bestScore = score;
        best = newName;
      }
    }
    if (best && bestScore >= 0.8) {
      usedCandidates.add(best);
      renames.push([oldName, best]);
    } else {
      removed.push(oldName);
    }
  }

  for (const newName of candidates) {
    if (!usedCandidates.has(newName)) added.push(newName);
  }

  // 4) 同名配对结果：commonOld 保持不变，改名对单独产出
  return { renames, removed, added, common: commonOld };
}

/**
 * 重命名相似度打分（0~1）。
 */
export function renameScore(oldTool, newTool) {
  const oldProps = Object.keys(propertiesOf(oldTool.inputSchema)).sort();
  const newProps = Object.keys(propertiesOf(newTool.inputSchema)).sort();
  const propSim = jaccard(oldProps, newProps);
  if (propSim < 0.8) return propSim * 0.5;

  const oldReq = requiredOf(oldTool.inputSchema).slice().sort().join(',');
  const newReq = requiredOf(newTool.inputSchema).slice().sort().join(',');
  if (oldReq !== newReq) return propSim * 0.6;

  const descSim = jaccard(tokenize(oldTool.description), tokenize(newTool.description));
  if (oldTool.description && newTool.description && descSim < 0.5) return propSim * 0.7;

  return Math.min(1, propSim * 0.8 + descSim * 0.2);
}

/**
 * 比对单个工具的内部变更。
 */
export function compareTool(oldTool, newTool) {
  const changes = [];
  const toolName = newTool.name;

  // 描述改写
  if ((oldTool.description || '') !== (newTool.description || '')) {
    changes.push({
      code: 'MC020',
      tool: toolName,
      path: 'description',
      message: `工具 ${toolName} 的描述被改写`,
      confidence: 'certain',
      detail: {
        before: oldTool.description || '',
        after: newTool.description || '',
      },
      remediation: '描述是模型选择工具的依据，改写会改变工具选择行为；需复核新的选择条件',
    });
  }

  // annotations 变化
  changes.push(...compareAnnotations(oldTool, newTool));

  // inputSchema 变化
  const oldSchema = oldTool.inputSchema || { type: 'object', properties: {} };
  const newSchema = newTool.inputSchema || { type: 'object', properties: {} };
  changes.push(...compareSchema(oldSchema, newSchema, toolName));

  // outputSchema 变化
  if (JSON.stringify(oldTool.outputSchema) !== JSON.stringify(newTool.outputSchema)) {
    changes.push({
      code: 'MC01B',
      tool: toolName,
      path: 'outputSchema',
      message: `工具 ${toolName} 的 outputSchema 发生变化`,
      confidence: 'certain',
      detail: { before: oldTool.outputSchema, after: newTool.outputSchema },
      remediation: '返回值结构变了，解析返回值的代码需要同步调整',
    });
  }

  return changes;
}

/**
 * 比对 annotations。
 */
export function compareAnnotations(oldTool, newTool) {
  const changes = [];
  const a = oldTool.annotations || {};
  const b = newTool.annotations || {};

  if (a.readOnlyHint === true && b.readOnlyHint !== true) {
    changes.push({
      code: 'MC030',
      tool: newTool.name,
      path: 'annotations.readOnlyHint',
      message: `工具 ${newTool.name} 撤销了只读声明（readOnlyHint: true → ${b.readOnlyHint === null ? '未声明' : b.readOnlyHint}）`,
      confidence: 'certain',
      detail: { before: true, after: b.readOnlyHint },
      remediation: '该工具现在可能产生副作用；检查调用它的 agent 是否需要审批或沙箱',
    });
  }

  if (a.destructiveHint !== true && b.destructiveHint === true) {
    changes.push({
      code: 'MC031',
      tool: newTool.name,
      path: 'annotations.destructiveHint',
      message: `工具 ${newTool.name} 新增了破坏性操作声明（destructiveHint → true）`,
      confidence: 'certain',
      detail: { before: a.destructiveHint, after: true },
      remediation: '该工具可能删除或覆盖数据；复核调用方是否应改用其他工具或增加确认步骤',
    });
  }

  if (a.idempotentHint !== b.idempotentHint) {
    changes.push({
      code: 'MC032',
      tool: newTool.name,
      path: 'annotations.idempotentHint',
      message: `工具 ${newTool.name} 的幂等性声明改变（${a.idempotentHint} → ${b.idempotentHint}）`,
      confidence: 'certain',
      detail: { before: a.idempotentHint, after: b.idempotentHint },
      remediation: '若由幂等变为非幂等，重试逻辑可能产生重复副作用',
    });
  }

  return changes;
}

/**
 * 比对 inputSchema 的结构。
 */
export function compareSchema(oldSchema, newSchema, toolName) {
  const changes = [];
  const oldProps = propertiesOf(oldSchema);
  const newProps = propertiesOf(newSchema);
  const oldReq = new Set(requiredOf(oldSchema));
  const newReq = new Set(requiredOf(newSchema));

  // 必填集合变化
  for (const key of newReq) {
    if (!oldReq.has(key)) {
      changes.push({
        code: 'MC010',
        tool: toolName,
        path: `args.${key}`,
        message: `工具 ${toolName} 新增必填参数 ${key}`,
        confidence: 'certain',
        detail: { field: key, required: true },
        remediation: `所有对 ${toolName} 的调用都要补上 ${key} 参数`,
      });
    }
  }
  for (const key of oldReq) {
    if (!newReq.has(key)) {
      changes.push({
        code: 'MC011',
        tool: toolName,
        path: `args.${key}`,
        message: `工具 ${toolName} 的必填参数 ${key} 被移除`,
        confidence: 'certain',
        detail: { field: key, required: false },
        remediation: '无需改动；调用方仍可传该参数（若 server 开启 additionalProperties:false 则需删除）',
      });
    }
  }

  // 参数重命名推断（可选参数的 key 变化）
  const renamedParams = inferParamRenames(oldProps, newProps, oldReq, newReq);

  // 属性集合变化
  for (const key of Object.keys(oldProps)) {
    if (Object.prototype.hasOwnProperty.call(newProps, key)) continue;
    if (renamedParams.some((r) => r.from === key)) continue;
    changes.push({
      code: 'MC019',
      tool: toolName,
      path: `args.${key}`,
      message: `工具 ${toolName} 移除了参数 ${key}`,
      confidence: 'certain',
      detail: { field: key, required: oldReq.has(key) },
      remediation: oldReq.has(key)
        ? `从调用中删除 ${key}`
        : `确认 server 是否开启 additionalProperties:false；若是，需从调用中删除 ${key}`,
    });
  }

  // 属性新增
  for (const key of Object.keys(newProps)) {
    if (Object.prototype.hasOwnProperty.call(oldProps, key)) continue;
    if (renamedParams.some((r) => r.to === key)) continue;
    if (newReq.has(key)) continue; // MC010 已报
    changes.push({
      code: 'MC01C',
      tool: toolName,
      path: `args.${key}`,
      message: `工具 ${toolName} 新增可选参数 ${key}`,
      confidence: 'certain',
      detail: { field: key, required: false, added: true },
      remediation: '无需改动；可按需传入以获得更精确的行为',
    });
  }

  // 重命名参数
  for (const r of renamedParams) {
    changes.push({
      code: 'MC012',
      tool: toolName,
      path: `args.${r.from}`,
      message: `工具 ${toolName} 的参数 ${r.from} 被重命名为 ${r.to}`,
      confidence: 'inferred',
      detail: { field: r.from, newField: r.to },
      remediation: `把调用参数里的 ${r.from} 改名为 ${r.to}`,
    });
  }

  // 同名属性的类型 / 枚举 / 边界
  for (const key of Object.keys(oldProps)) {
    const oldSub = oldProps[key];
    const newSub = newProps[key];
    if (!isPlainObject(oldSub) || !isPlainObject(newSub)) continue;
    changes.push(...compareProperty(oldSub, newSub, key, toolName));
  }

  // additionalProperties
  if (oldSchema.additionalProperties !== false && newSchema.additionalProperties === false) {
    changes.push({
      code: 'MC01A',
      tool: toolName,
      path: 'inputSchema.additionalProperties',
      message: `工具 ${toolName} 开始拒绝 schema 之外的参数（additionalProperties → false）`,
      confidence: 'certain',
      detail: { before: oldSchema.additionalProperties ?? null, after: false },
      remediation: '清理调用中所有 schema 未声明的参数',
    });
  }

  return changes;
}

/**
 * 推断参数级重命名。
 *
 * 保守判据：属性数量差 ≤ 1，存在"旧独有 key"与"新独有 key"，
 * 且两者描述的 token Jaccard ≥ 0.5，或描述完全相同。
 */
export function inferParamRenames(oldProps, newProps, oldReq, newReq) {
  const oldOnly = Object.keys(oldProps).filter(
    (k) => !Object.prototype.hasOwnProperty.call(newProps, k),
  );
  const newOnly = Object.keys(newProps).filter(
    (k) => !Object.prototype.hasOwnProperty.call(oldProps, k),
  );
  if (oldOnly.length === 0 || newOnly.length === 0) return [];
  if (Math.abs(oldOnly.length - newOnly.length) > 1) return [];

  const out = [];
  const takenNew = new Set();

  for (const from of oldOnly) {
    let best = null;
    let bestScore = 0;
    for (const to of newOnly) {
      if (takenNew.has(to)) continue;
      // 必填状态必须一致，否则不是"改名"而是"改成了必填"。
      // 注意要拿旧名 from 与**新名 to** 分别查各自的 required 集合 ——
      // 用 from 去查新集合是错的：新集合里根本没有 from 这个 key。
      if (oldReq.has(from) !== newReq.has(to)) continue;
      const score = paramRenameScore(oldProps[from], newProps[to]);
      if (score > bestScore) {
        bestScore = score;
        best = to;
      }
    }
    if (best && bestScore >= 0.5) {
      takenNew.add(best);
      out.push({ from, to: best, score: bestScore });
    }
  }
  return out;
}

/**
 * 参数重命名相似度。
 */
export function paramRenameScore(oldSub, newSub) {
  if (!isPlainObject(oldSub) || !isPlainObject(newSub)) return 0;
  const oldDesc = typeof oldSub.description === 'string' ? oldSub.description : '';
  const newDesc = typeof newSub.description === 'string' ? newSub.description : '';
  if (oldDesc && newDesc) {
    if (oldDesc === newDesc) return 1;
    return jaccard(tokenize(oldDesc), tokenize(newDesc));
  }
  const oldTypes = schemaTypes(oldSub).join('|');
  const newTypes = schemaTypes(newSub).join('|');
  if (oldTypes && oldTypes === newTypes) return 0.6;
  return 0;
}

/**
 * 比对同名属性的类型 / 枚举 / 数值边界 / 默认值。
 */
export function compareProperty(oldSub, newSub, key, toolName) {
  const changes = [];

  // 类型
  const typeCheck = isTypeCompatible(schemaTypes(oldSub), schemaTypes(newSub));
  if (!typeCheck.compatible) {
    changes.push({
      code: 'MC013',
      tool: toolName,
      path: `args.${key}`,
      message: `工具 ${toolName} 的参数 ${key} 类型收窄：${schemaTypes(oldSub).join('|')} → ${schemaTypes(newSub).join('|')}`,
      confidence: 'certain',
      detail: {
        field: key,
        oldType: schemaTypes(oldSub),
        newType: schemaTypes(newSub),
        reason: typeCheck.reason,
      },
      remediation: `按新类型调整 ${key} 的取值`,
    });
  } else if (JSON.stringify(schemaTypes(oldSub)) !== JSON.stringify(schemaTypes(newSub))) {
    changes.push({
      code: 'MC014',
      tool: toolName,
      path: `args.${key}`,
      message: `工具 ${toolName} 的参数 ${key} 类型放宽：${schemaTypes(oldSub).join('|')} → ${schemaTypes(newSub).join('|')}`,
      confidence: 'certain',
      detail: { field: key, oldType: schemaTypes(oldSub), newType: schemaTypes(newSub) },
      remediation: '无需改动；旧调用仍然合法',
    });
  }

  // 枚举
  const enumCheck = isEnumCompatible(enumOf(oldSub), enumOf(newSub));
  if (!enumCheck.compatible) {
    changes.push({
      code: 'MC015',
      tool: toolName,
      path: `args.${key}`,
      message: `工具 ${toolName} 的参数 ${key} 移除了枚举值 ${JSON.stringify(enumCheck.removed)}`,
      confidence: 'certain',
      detail: { field: key, removed: enumCheck.removed },
      remediation: `把 ${key} 的取值改为新枚举允许的值`,
    });
  } else {
    const oldEnum = enumOf(oldSub);
    const newEnum = enumOf(newSub);
    if (oldEnum !== null && newEnum !== null) {
      const oldSet = new Set(oldEnum.map((v) => JSON.stringify(v)));
      const added = newEnum.filter((v) => !oldSet.has(JSON.stringify(v)));
      if (added.length > 0) {
        changes.push({
          code: 'MC016',
          tool: toolName,
          path: `args.${key}`,
          message: `工具 ${toolName} 的参数 ${key} 新增枚举值 ${JSON.stringify(added)}`,
          confidence: 'certain',
          detail: { field: key, added },
          remediation: '旧取值仍然合法；确认是否需要利用新值',
        });
      }
    }
  }

  // 数值边界
  const oldBounds = boundsOf(oldSub);
  const newBounds = boundsOf(newSub);
  if (newBounds.min !== null && (oldBounds.min === null || newBounds.min > oldBounds.min)) {
    changes.push({
      code: 'MC017',
      tool: toolName,
      path: `args.${key}`,
      message: `工具 ${toolName} 的参数 ${key} 下界收紧：${oldBounds.min ?? '无'} → ${newBounds.min}`,
      confidence: 'certain',
      detail: { field: key, oldMin: oldBounds.min, newMin: newBounds.min },
      remediation: `把 ${key} 的取值调整到 ≥ ${newBounds.min}`,
    });
  }
  if (newBounds.max !== null && (oldBounds.max === null || newBounds.max < oldBounds.max)) {
    changes.push({
      code: 'MC018',
      tool: toolName,
      path: `args.${key}`,
      message: `工具 ${toolName} 的参数 ${key} 上界收紧：${oldBounds.max ?? '无'} → ${newBounds.max}`,
      confidence: 'certain',
      detail: { field: key, oldMax: oldBounds.max, newMax: newBounds.max },
      remediation: `把 ${key} 的取值调整到 ≤ ${newBounds.max}`,
    });
  }

  // 默认值
  if (JSON.stringify(oldSub.default) !== JSON.stringify(newSub.default)) {
    changes.push({
      code: 'MC022',
      tool: toolName,
      path: `args.${key}`,
      message: `工具 ${toolName} 的参数 ${key} 默认值改变：${JSON.stringify(oldSub.default)} → ${JSON.stringify(newSub.default)}`,
      confidence: 'certain',
      detail: { field: key, before: oldSub.default, after: newSub.default },
      remediation: '不传该参数时的行为变了；显式传值以消除歧义',
    });
  }

  return changes;
}

/** 变更排序：破坏性优先，其次按工具名与路径，保证输出稳定。 */
export function sortChanges(changes) {
  const kindOrder = { structural: 0, permission: 1, semantic: 2 };
  const sevOrder = { breaking: 0, warning: 1, safe: 2 };
  return changes.slice().sort((a, b) => {
    const ka = kindOrder[RULES[a.code]?.kind] ?? 3;
    const kb = kindOrder[RULES[b.code]?.kind] ?? 3;
    if (ka !== kb) return ka - kb;
    const sa = sevOrder[RULES[a.code]?.severity] ?? 3;
    const sb = sevOrder[RULES[b.code]?.severity] ?? 3;
    if (sa !== sb) return sa - sb;
    if (a.tool !== b.tool) return a.tool < b.tool ? -1 : 1;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
}

/** 分词：中文按字、英文按词。用于相似度比较。 */
export function tokenize(text) {
  if (typeof text !== 'string' || !text) return [];
  const ascii = text.match(/[A-Za-z0-9_]+/g) || [];
  const cjk = text.match(/[一-鿿]/g) || [];
  return [...ascii.map((w) => w.toLowerCase()), ...cjk];
}

/** Jaccard 相似度。 */
export function jaccard(a, b) {
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size === 0 && sb.size === 0) return 1;
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const x of sa) if (sb.has(x)) inter += 1;
  const union = sa.size + sb.size - inter;
  return union === 0 ? 0 : inter / union;
}

/**
 * 统计变更按严重度分布。
 */
export function summarizeChanges(changes) {
  const bySeverity = { breaking: 0, warning: 0, safe: 0 };
  const byKind = { structural: 0, permission: 0, semantic: 0 };
  const byCode = {};
  for (const c of changes) {
    const meta = RULES[c.code];
    if (meta) {
      bySeverity[meta.severity] = (bySeverity[meta.severity] || 0) + 1;
      byKind[meta.kind] = (byKind[meta.kind] || 0) + 1;
    }
    byCode[c.code] = (byCode[c.code] || 0) + 1;
  }
  return { total: changes.length, bySeverity, byKind, byCode };
}

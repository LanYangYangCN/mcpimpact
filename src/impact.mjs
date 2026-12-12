/**
 * impact.mjs —— 消费侧影响分析（核心模块）
 *
 * 把「server 的变更」与「我的实际调用历史」做交集，回答三个问题：
 *   1. 这次升级打不打得着我？          → 影响面裁剪
 *   2. 具体哪几次调用会坏？坏成什么样？ → 实例级定位 + 失败模式区分
 *   3. 我该改什么？                     → 迁移建议
 *
 * 两条独立的证据层（互为校验，避免单一规则的漏判）：
 *   层一：变更规则 × 调用历史 —— 逐条规则判定受影响的具体调用
 *   层二：新 schema × 调用历史 —— 直接校验历史调用现在还能不能跑
 *
 * 失败模式区分（本项目的关键设计）：
 *   explicit —— server 会明确报错（改一下就好）
 *   silent   —— 调用"成功"但结果错了（金额少退、参数被悄悄忽略）
 * 后者危险得多，必须在报告里与前者分开列。
 */

import { isPlainObject, checkValueAgainstSchema, jsonTypeOf } from './json-schema.mjs';
import { indexTools, surfaceStats } from './surface.mjs';
import { detectChanges, RULES } from './changes.mjs';
import { indexCallsByTool, aggregateCalls, argValue } from './trace.mjs';

/**
 * 影响分析主入口。
 *
 * @param {object} oldSurface normalizeSurface 的输出
 * @param {object} newSurface normalizeSurface 的输出
 * @param {object} trace normalizeTrace 的输出
 * @param {{maxSamples?: number, includeUnaffected?: boolean}} [options]
 */
export function analyzeImpact(oldSurface, newSurface, trace, options = {}) {
  const maxSamples = options.maxSamples ?? 3;
  const changes = detectChanges(oldSurface, newSurface);
  const newTools = indexTools(newSurface);
  const callsByTool = indexCallsByTool(trace);

  const impacts = [];
  const unaffected = [];

  for (const change of changes) {
    const meta = RULES[change.code];
    if (!meta) continue;

    // 工具级变更：作用在该工具的全部历史调用上
    const targetTool = change.previousTool || change.tool;
    const toolCalls = callsByTool.get(targetTool) || [];

    // 参数级变更：只作用在该工具的调用里，再按参数精确筛选
    const { affected, unaffected: notAffected, reason, failureMode, remediation } =
      applyChangeToCall(change, toolCalls, newTools, newSurface);

    if (affected.length === 0) {
      unaffected.push({ ...change, kind: meta.kind, severity: meta.severity, title: meta.title });
      continue;
    }

    const agents = [...new Set(affected.map((c) => c.agent).filter(Boolean))];
    const aggregations = aggregateCalls(affected);

    impacts.push({
      code: change.code,
      kind: meta.kind,
      severity: meta.severity,
      affects: meta.affects,
      title: meta.title,
      tool: change.tool,
      previousTool: change.previousTool || null,
      path: change.path,
      message: change.message,
      confidence: change.confidence,
      failureMode: failureMode || 'explicit',
      reason: reason || '',
      remediation: remediation || change.remediation || '',
      affectedCount: affected.length,
      affectedCallIds: affected.map((c) => c.id),
      agents,
      agentCount: agents.length,
      distinctPatterns: aggregations.size,
      samples: pickSamples(affected, maxSamples),
      detail: change.detail || {},
    });
  }

  // 层二：独立证据 —— 直接用新 schema 校验全部历史调用
  const verification = verifyCalls(newSurface, trace);

  const summary = summarizeImpact(impacts, unaffected, changes, verification, oldSurface, newSurface, trace);

  return {
    impacts: impacts.sort(byRiskThenTool),
    unaffected: unaffected.sort((a, b) => (a.tool > b.tool ? 1 : a.tool < b.tool ? -1 : 0)),
    changes,
    verification,
    summary,
  };
}

/**
 * 把一条变更作用到一批历史上，返回受影响与不受影响的调用。
 *
 * @returns {{affected: Array, unaffected: Array, reason?: string, failureMode?: string, remediation?: string}}
 */
export function applyChangeToCall(change, calls, newTools, newSurface) {
  const affected = [];
  const unaffected = [];
  const noImpact = { affected, unaffected, reason: '', failureMode: 'explicit', remediation: change.remediation || '' };

  if (calls.length === 0) return noImpact;

  const newTool = newTools.get(change.tool);

  switch (change.code) {
    case 'MC001': // 工具被删除
    case 'MC003': { // 工具被重命名
      for (const call of calls) affected.push(call);
      return {
        affected,
        unaffected,
        reason: change.code === 'MC001'
          ? `工具已不存在，调用会直接返回 "tool not found" 类错误`
          : `工具已改名为 ${change.detail?.to ?? change.tool}，按旧名调用会返回 "tool not found" 类错误`,
        failureMode: 'explicit',
        remediation: change.remediation || '',
      };
    }

    case 'MC010': { // 新增必填参数
      const field = change.detail?.field;
      for (const call of calls) {
        if (call.args && Object.prototype.hasOwnProperty.call(call.args, field)) {
          unaffected.push(call);
        } else {
          affected.push(call);
        }
      }
      return {
        affected,
        unaffected,
        reason: `调用缺少新增的必填参数 ${field}，server 会返回参数校验错误`,
        failureMode: 'explicit',
        remediation: change.remediation || '',
      };
    }

    case 'MC012': { // 参数被重命名
      const { field, newField } = change.detail || {};
      const strict = newTool?.inputSchema?.additionalProperties === false;
      for (const call of calls) {
        const hasOld = call.args && Object.prototype.hasOwnProperty.call(call.args, field);
        const hasNew = call.args && Object.prototype.hasOwnProperty.call(call.args, newField);
        if (hasOld && !hasNew) affected.push(call);
        else unaffected.push(call);
      }
      return {
        affected,
        unaffected,
        reason: strict
          ? `参数 ${field} 已改名为 ${newField}，且 server 拒绝未知参数，调用会直接失败`
          : `参数 ${field} 已改名为 ${newField}，server 若未开启 additionalProperties:false 会**静默忽略**旧参数 —— 调用成功但参数丢失`,
        failureMode: strict ? 'explicit' : 'silent',
        remediation: change.remediation || '',
      };
    }

    case 'MC013': { // 类型收窄
      const { field, newType } = change.detail || {};
      const allowed = Array.isArray(newType) ? newType : [newType];
      for (const call of calls) {
        const value = argValue(call.args, field);
        if (value === undefined) {
          unaffected.push(call);
          continue;
        }
        const actual = jsonTypeOf(value);
        // 兼容方向不能反：schema 说 integer 时，1.5 是不合法的。
        const ok = allowed.includes(actual) || (allowed.includes('number') && actual === 'integer');
        if (ok) unaffected.push(call);
        else affected.push(call);
      }
      return {
        affected,
        unaffected,
        reason: `参数 ${field} 的取值 ${allowed.join('|')} 不再被新 schema 接受`,
        failureMode: 'explicit',
        remediation: change.remediation || '',
      };
    }

    case 'MC015': { // 枚举值被移除
      const { field, removed } = change.detail || {};
      const removedSet = new Set((removed || []).map((v) => JSON.stringify(v)));
      for (const call of calls) {
        const value = argValue(call.args, field);
        if (value === undefined) {
          unaffected.push(call);
          continue;
        }
        if (removedSet.has(JSON.stringify(value))) affected.push(call);
        else unaffected.push(call);
      }
      return {
        affected,
        unaffected,
        reason: `参数 ${field} 的取值 ${JSON.stringify(removed)} 已被新 schema 移除`,
        failureMode: 'explicit',
        remediation: change.remediation || '',
      };
    }

    case 'MC017': // 下界收紧
    case 'MC018': { // 上界收紧
      const { field } = change.detail || {};
      const bound = change.code === 'MC017' ? change.detail.newMin : change.detail.newMax;
      const cmp = change.code === 'MC017' ? (v) => v < bound : (v) => v > bound;
      for (const call of calls) {
        const value = argValue(call.args, field);
        if (typeof value !== 'number') {
          unaffected.push(call);
          continue;
        }
        if (cmp(value)) affected.push(call);
        else unaffected.push(call);
      }
      return {
        affected,
        unaffected,
        reason: `参数 ${field} 的取值超出新边界 ${bound}`,
        failureMode: 'explicit',
        remediation: change.remediation || '',
      };
    }

    case 'MC01A': { // additionalProperties:false
      const declared = Object.keys(newTool?.inputSchema?.properties || {});
      const declaredSet = new Set(declared);
      for (const call of calls) {
        const extra = Object.keys(call.args || {}).filter((k) => !declaredSet.has(k));
        if (extra.length > 0) affected.push(call);
        else unaffected.push(call);
      }
      return {
        affected,
        unaffected,
        reason: '调用中传入了新 schema 未声明的参数，server 现在会拒绝',
        failureMode: 'explicit',
        remediation: change.remediation || '',
      };
    }

    case 'MC021': { // 量纲漂移 —— 调用成功但值错了
      const { field } = change.detail || {};
      for (const call of calls) {
        const value = argValue(call.args, field);
        if (value === undefined) {
          unaffected.push(call);
          continue;
        }
        affected.push(call);
      }
      return {
        affected,
        unaffected,
        reason: `参数 ${field} 的数值含义已改变，旧值会被按新单位解释 —— 调用**成功**但业务结果错误`,
        failureMode: 'silent',
        remediation: change.remediation || '',
      };
    }

    case 'MC030': // 只读声明被撤销
    case 'MC031': // 新增破坏性操作声明
    case 'MC032': // 幂等性改变
      for (const call of calls) affected.push(call);
      return {
        affected,
        unaffected,
        reason: change.code === 'MC030'
          ? '该工具的调用现在可能产生副作用，但调用方拿不到任何提示'
          : change.code === 'MC031'
            ? '该工具现在声明会破坏数据，调用方的确认/审批策略需要相应调整'
            : '该工具的幂等性声明改变，重试逻辑可能产生重复副作用',
        failureMode: 'behavior',
        remediation: change.remediation || '',
      };

    case 'MC020': // 描述改写
    case 'MC016': // 枚举新增
    case 'MC022': // 默认值改变
    case 'MC01B': // outputSchema 变更
    case 'MC023': // 单位声明变化/消失
      for (const call of calls) affected.push(call);
      return {
        affected,
        unaffected,
        reason: change.code === 'MC020'
          ? '描述变了，模型选择该工具的条件可能改变（不报错，但行为会变）'
          : change.code === 'MC023'
            ? '单位声明发生变化，值的语义可能已改变，需要人工确认'
            : '该变更不直接导致调用失败，但会改变行为或返回结构',
        failureMode: 'behavior',
        remediation: change.remediation || '',
      };

    default:
      // safe 类变更（新增工具、类型放宽、必填移除等）不影响任何调用
      return noImpact;
  }
}

/**
 * 层二证据：直接用新 schema 校验历史调用。
 *
 * 这条路径独立于变更规则，能捕获"多条变更叠加"或"规则没覆盖到"的失效。
 */
export function verifyCalls(newSurface, trace) {
  const tools = indexTools(newSurface);
  const results = [];

  for (const call of trace.calls || []) {
    const tool = tools.get(call.tool);
    if (!tool) {
      results.push({
        callId: call.id,
        tool: call.tool,
        agent: call.agent,
        ok: false,
        issues: [`工具 ${call.tool} 不在新 surface 中`],
        failureMode: 'explicit',
      });
      continue;
    }
    const check = checkValueAgainstSchema(tool.inputSchema, call.args, 'args');
    results.push({
      callId: call.id,
      tool: call.tool,
      agent: call.agent,
      ok: check.ok,
      issues: check.issues,
      failureMode: check.ok ? 'none' : 'explicit',
    });
  }

  const failing = results.filter((r) => !r.ok);
  return {
    total: results.length,
    passing: results.length - failing.length,
    failing: failing.length,
    results,
  };
}

/**
 * 影响面裁剪统计 —— 这是本项目最有说服力的一组数字。
 */
export function summarizeImpact(impacts, unaffected, changes, verification, oldSurface, newSurface, trace) {
  const byKind = { structural: 0, permission: 0, semantic: 0 };
  const bySeverity = { breaking: 0, warning: 0, safe: 0 };
  const byFailureMode = { explicit: 0, silent: 0, behavior: 0 };

  for (const imp of impacts) {
    byKind[imp.kind] = (byKind[imp.kind] || 0) + 1;
    bySeverity[imp.severity] = (bySeverity[imp.severity] || 0) + 1;
    byFailureMode[imp.failureMode] = (byFailureMode[imp.failureMode] || 0) + 1;
  }

  const affectedCallIds = new Set();
  for (const imp of impacts) {
    for (const id of imp.affectedCallIds) affectedCallIds.add(id);
  }

  const totalCalls = (trace?.calls || []).length;
  const breakingImpacts = impacts.filter((i) => i.severity === 'breaking');
  const silentImpacts = impacts.filter((i) => i.failureMode === 'silent');
  const escalationImpacts = impacts.filter((i) => i.failureMode === 'behavior' && i.kind === 'permission');

  const oldStats = surfaceStats(oldSurface);
  const newStats = surfaceStats(newSurface);

  return {
    // 变更面
    totalChanges: changes.length,
    impactingChanges: impacts.length,
    unaffectedChanges: unaffected.length,
    // 影响面
    affectedCalls: affectedCallIds.size,
    totalCalls,
    affectedCallRate: totalCalls > 0 ? affectedCallIds.size / totalCalls : 0,
    traceToolCount: (trace?.calls || []).length
      ? new Set((trace.calls || []).map((c) => c.tool)).size
      : 0,
    // 分类
    byKind,
    bySeverity,
    byFailureMode,
    // 关键结论
    hasBreaking: breakingImpacts.length > 0,
    hasSilentCorruption: silentImpacts.length > 0,
    hasEscalation: escalationImpacts.length > 0,
    // 噪声裁剪比：多少变更与"我"无关
    noiseRatio: changes.length > 0 ? unaffected.length / changes.length : 0,
    // 层二证据
    verificationFailing: verification.failing,
    // 规模
    oldSurface: oldStats,
    newSurface: newStats,
    // 风险
    risk: computeRisk(impacts),
  };
}

/**
 * 风险打分。
 *
 * 维度参考企业侧的影响评估思路，但只用可从数据里直接算出来的东西：
 *   影响广度（调用次数） × 动作风险（annotations） × 失败模式（静默更糟）
 */
export function computeRisk(impacts) {
  let score = 0;
  const drivers = [];

  const breaking = impacts.filter((i) => i.severity === 'breaking');
  const silent = impacts.filter((i) => i.failureMode === 'silent');
  const escalation = impacts.filter((i) => i.kind === 'permission');

  if (breaking.length > 0) {
    score += 30;
    drivers.push(`${breaking.length} 项破坏性变更`);
  }
  if (silent.length > 0) {
    score += 30;
    drivers.push(`${silent.length} 项静默语义漂移（调用成功但结果错）`);
  }
  if (escalation.length > 0) {
    score += 20;
    drivers.push(`${escalation.length} 项权限变更`);
  }

  const maxAffected = impacts.reduce((max, i) => Math.max(max, i.affectedCount), 0);
  if (maxAffected > 0) {
    const breadth = Math.min(20, Math.round(Math.log2(maxAffected + 1) * 4));
    score += breadth;
    if (breadth > 0) drivers.push(`单条变更最多命中 ${maxAffected} 次历史调用`);
  }

  const multiAgent = impacts.filter((i) => i.agentCount > 1).length;
  if (multiAgent > 0) {
    score += Math.min(10, multiAgent * 2);
    drivers.push(`${multiAgent} 项变更同时影响多个调用方`);
  }

  score = Math.min(100, score);
  const level = score >= 70 ? 'critical' : score >= 45 ? 'high' : score >= 20 ? 'medium' : 'low';

  return { score, level, drivers };
}

/**
 * 风险排序：分高的在前，其次按影响调用数。
 */
function byRiskThenTool(a, b) {
  const ra = riskOf(a);
  const rb = riskOf(b);
  if (ra !== rb) return rb - ra;
  if (a.affectedCount !== b.affectedCount) return b.affectedCount - a.affectedCount;
  if (a.tool !== b.tool) return a.tool < b.tool ? -1 : 1;
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

/**
 * 单条影响的局部风险分（用于排序，不代表总体风险）。
 */
export function riskOf(impact) {
  let score = 0;
  if (impact.severity === 'breaking') score += 40;
  else if (impact.severity === 'warning') score += 15;
  if (impact.failureMode === 'silent') score += 25;
  if (impact.failureMode === 'behavior') score += 5;
  if (impact.kind === 'permission') score += 15;
  score += Math.min(20, Math.round(Math.log2(impact.affectedCount + 1) * 4));
  return score;
}

/**
 * 挑选样例调用（用于报告里展示"具体哪几次调用坏了"）。
 */
function pickSamples(calls, max) {
  return calls.slice(0, max).map((call) => ({
    callId: call.id,
    agent: call.agent || '(未标注调用方)',
    args: call.args,
    at: call.at || '',
  }));
}

/**
 * 生成迁移计划：把影响按"要改什么"聚合，而不是按"哪条变更"。
 *
 * 输出形如：
 *   - 把对 `create_refund` 的 12 次调用的参数 `amount` 乘以 0.01
 *   - 把对 `search` 的 8 次调用补上必填参数 `limit`
 */
export function buildMigrationPlan(impacts) {
  const groups = new Map();

  for (const imp of impacts) {
    const key = `${imp.code}::${imp.tool}::${imp.path}`;
    if (!groups.has(key)) {
      groups.set(key, {
        action: actionFor(imp),
        code: imp.code,
        kind: imp.kind,
        tool: imp.tool,
        path: imp.path,
        severity: imp.severity,
        failureMode: imp.failureMode,
        affectedCount: 0,
        affectedCallIds: [],
        agents: [],
        remediation: imp.remediation,
        detail: imp.detail,
      });
    }
    const g = groups.get(key);
    g.affectedCount += imp.affectedCount;
    g.affectedCallIds.push(...imp.affectedCallIds);
    for (const a of imp.agents) {
      if (!g.agents.includes(a)) g.agents.push(a);
    }
  }

  const steps = [...groups.values()].map((g) => ({ ...g, action: g.action }));
  steps.sort((a, b) => {
    const order = { critical: 0, breaking: 1, warning: 2, safe: 3 };
    const oa = order[a.severity] ?? 3;
    const ob = order[b.severity] ?? 3;
    if (oa !== ob) return oa - ob;
    if (a.failureMode !== b.failureMode) return a.failureMode === 'silent' ? -1 : 1;
    return b.affectedCount - a.affectedCount;
  });
  return steps;
}

/**
 * 为一条影响生成一句可执行的迁移动作。
 */
export function actionFor(impact) {
  const d = impact.detail || {};
  switch (impact.code) {
    case 'MC010':
      return `给 ${impact.tool} 的每次调用补上必填参数 ${d.field}`;
    case 'MC012':
      return `把 ${impact.tool} 调用参数里的 ${d.field} 改名为 ${d.newField}`;
    case 'MC013':
      return `按新类型调整 ${impact.tool} 的参数 ${d.field}`;
    case 'MC015':
      return `把 ${impact.tool} 的参数 ${d.field} 改为新枚举允许的值`;
    case 'MC017':
    case 'MC018':
      return `把 ${impact.tool} 的参数 ${d.field} 调整到新边界内`;
    case 'MC021':
      return `把 ${impact.tool} 调用中 ${d.field} 的值乘以 ${d.factor}（${d.oldUnit} → ${d.newUnit}）`;
    case 'MC001':
      return `停止调用已删除的工具 ${impact.tool}，改用替代工具`;
    case 'MC003':
      return `把对 ${impact.previousTool} 的调用改为调用 ${impact.tool}`;
    case 'MC01A':
      return `清理 ${impact.tool} 调用中 schema 未声明的参数`;
    case 'MC030':
    case 'MC031':
      return `复核 ${impact.tool} 的调用方策略：权限/副作用声明已变，需要审批或沙箱`;
    case 'MC020':
      return `复核 ${impact.tool} 的描述改动是否改变了工具选择行为`;
    case 'MC022':
      return `为 ${impact.tool} 的参数 ${impact.detail?.field ?? ''} 显式传值，消除默认值歧义`;
    case 'MC016':
      return `确认 ${impact.tool} 的参数 ${impact.detail?.field ?? ''} 是否需要启用新枚举值 ${JSON.stringify(impact.detail?.added ?? [])}`;
    case 'MC01B':
      return `调整解析 ${impact.tool} 返回值的代码`;
    case 'MC023':
      return `人工确认 ${impact.tool} 的参数 ${d.field ?? ''} 量纲是否变化`;
    default:
      return impact.remediation || `复核 ${impact.tool} 的 ${impact.path}`;
  }
}

/**
 * 导出工具集合，供 CLI 与 demo 使用。
 */
export { RULES };
export { isPlainObject };

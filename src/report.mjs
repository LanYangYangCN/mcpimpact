/**
 * report.mjs —— 报告渲染（text / json / markdown）
 *
 * 不 import 其他内部模块（除 impact 的 buildMigrationPlan）。
 *
 * 渲染的分层刻意对应"消费方读报告的顺序"：
 *   1. 先给结论（打不打得着我、有没有静默事故）
 *   2. 再给必须改的动作（迁移计划）
 *   3. 最后才是逐条明细与证据
 */

import { buildMigrationPlan } from './impact.mjs';
import { RULES } from './changes.mjs';

const FAILURE_LABEL = {
  explicit: '显式失败',
  silent: '静默错误',
  behavior: '行为变化',
};

const SEVERITY_LABEL = {
  breaking: '破坏性',
  warning: '警告',
  safe: '安全',
};

const RISK_LABEL = {
  critical: '严重',
  high: '高',
  medium: '中',
  low: '低',
};

/**
 * 渲染成纯文本报告。
 */
export function renderText(result, options = {}) {
  const lines = [];
  const s = result.summary;

  lines.push('════════════════════════════════════════════════════════════');
  lines.push(' MCP 消费侧影响分析报告');
  lines.push('════════════════════════════════════════════════════════════');
  lines.push(
    ` server : ${s.oldSurface.server}${s.oldSurface.serverVersion ? ` v${s.oldSurface.serverVersion}` : ''}` +
    ` → ${s.newSurface.server}${s.newSurface.serverVersion ? ` v${s.newSurface.serverVersion}` : ''}`,
  );
  lines.push(` 工具数 : ${s.oldSurface.toolCount} → ${s.newSurface.toolCount}`);
  lines.push(` 调用历史: ${s.totalCalls} 次，覆盖 ${s.traceToolCount ?? 0} 个工具`);
  lines.push('');

  // 结论
  lines.push('── 结论 ' + '─'.repeat(57));
  lines.push(` 风险等级: ${RISK_LABEL[s.risk.level]}（${s.risk.score}/100）`);
  const verdict = buildVerdict(s);
  lines.push(` 判定    : ${verdict}`);
  for (const d of s.risk.drivers) lines.push(`   · ${d}`);
  lines.push('');

  // 三个关键结论
  lines.push('── 关键信号 ' + '─'.repeat(55));
  lines.push(` ${s.hasBreaking ? '✗' : '✓'} 破坏性变更 : ${s.bySeverity.breaking} 项`);
  lines.push(` ${s.hasSilentCorruption ? '✗' : '✓'} 静默语义漂移: ${s.byFailureMode.silent} 项（调用成功但结果错）`);
  lines.push(` ${s.hasEscalation ? '✗' : '✓'} 权限变更     : ${s.byKind.permission} 项`);
  lines.push('');

  // 影响面
  lines.push('── 影响面 ' + '─'.repeat(57));
  lines.push(` 变更总数    : ${s.totalChanges}`);
  lines.push(` 影响到我的  : ${s.impactingChanges}`);
  lines.push(` 与我无关    : ${s.unaffectedChanges}  （占 ${(s.noiseRatio * 100).toFixed(1)}%，已被裁剪）`);
  lines.push(` 受影响调用  : ${s.affectedCalls} / ${s.totalCalls}` +
    `  (${(s.affectedCallRate * 100).toFixed(1)}%)`);
  lines.push('');

  // 迁移计划（即使为空也要显示，让读者知道"检查过、无需改动"）
  const plan = buildMigrationPlan(result.impacts);
  lines.push('── 迁移计划 ' + '─'.repeat(55));
  if (plan.length === 0) {
    lines.push(' 无需改动：本次变更不影响你的任何历史调用。');
  } else {
    plan.forEach((step, i) => {
      lines.push(` ${String(i + 1).padStart(2)}. [${SEVERITY_LABEL[step.severity]}/${FAILURE_LABEL[step.failureMode]}] ${step.action}`);
      lines.push(`      影响 ${step.affectedCount} 次调用` +
        (step.agents.length ? `，调用方: ${step.agents.join(', ')}` : ''));
      if (step.detail?.factor !== undefined) {
        lines.push(`      换算: ${step.detail.oldUnit} → ${step.detail.newUnit}（× ${step.detail.factor}）`);
      }
    });
  }
  lines.push('');

  // 明细
  if (result.impacts.length > 0) {
    lines.push('── 受影响明细 ' + '─'.repeat(53));
    for (const imp of result.impacts) {
      lines.push('');
      lines.push(` [${imp.code}] ${imp.message}`);
      lines.push(`   规则     : ${imp.title}（${imp.kind} / ${SEVERITY_LABEL[imp.severity]}）`);
      lines.push(`   失败模式 : ${FAILURE_LABEL[imp.failureMode]} —— ${imp.reason}`);
      lines.push(`   影响     : ${imp.affectedCount} 次调用，${imp.distinctPatterns} 种参数组合，` +
        `${imp.agentCount} 个调用方`);
      lines.push(`   建议     : ${imp.remediation}`);
      if (imp.samples.length > 0) {
        lines.push('   样例调用 :');
        for (const s2 of imp.samples) {
          lines.push(`     - ${s2.callId} @ ${s2.agent} args=${JSON.stringify(s2.args)}`);
        }
      }
    }
    lines.push('');
  }

  // 层二证据
  const v = result.verification;
  lines.push('── 独立校验（新 schema × 历史调用）' + '─'.repeat(33));
  lines.push(` 通过 ${v.passing} / ${v.total}` + (v.failing > 0 ? `，失败 ${v.failing}` : '，无失效'));
  if (v.failing > 0) {
    for (const r of v.results.filter((x) => !x.ok).slice(0, 5)) {
      lines.push(`   ✗ ${r.callId} (${r.tool}) ${r.issues.join('; ')}`);
    }
  }
  lines.push('');

  // 裁剪掉的变更
  if (result.unaffected.length > 0 && options.showUnaffected !== false) {
    lines.push('── 与我无关的变更（已裁剪）' + '─'.repeat(43));
    const byTool = new Map();
    for (const c of result.unaffected) {
      if (!byTool.has(c.tool)) byTool.set(c.tool, []);
      byTool.get(c.tool).push(c);
    }
    for (const [tool, list] of [...byTool.entries()].sort()) {
      const codes = list.map((c) => c.code).join(', ');
      lines.push(` ${tool}: ${list.length} 项 (${codes})`);
    }
    lines.push('');
  }

  lines.push('════════════════════════════════════════════════════════════');
  return lines.join('\n');
}

/**
 * 一句话结论。
 */
export function buildVerdict(summary) {
  if (summary.impactingChanges === 0) {
    return `本次变更不影响你的任何历史调用（${summary.totalChanges} 项变更全部落在未使用的工具上）`;
  }
  const parts = [];
  if (summary.bySeverity.breaking > 0) parts.push(`${summary.bySeverity.breaking} 项破坏性变更会打到你`);
  if (summary.byFailureMode.silent > 0) {
    parts.push(`${summary.byFailureMode.silent} 项静默漂移会悄悄改掉调用结果`);
  }
  if (summary.byKind.permission > 0) parts.push(`${summary.byKind.permission} 项权限变更需要复核策略`);
  if (parts.length === 0) parts.push(`${summary.impactingChanges} 项变更影响行为但不致命`);
  return `${parts.join('；')}；共命中 ${summary.affectedCalls}/${summary.totalCalls} 次历史调用`;
}

/**
 * 渲染成 Markdown（适合贴进 PR / issue）。
 */
export function renderMarkdown(result) {
  const lines = [];
  const s = result.summary;

  lines.push('# MCP 消费侧影响分析报告');
  lines.push('');
  lines.push(`> **${buildVerdict(s)}**`);
  lines.push('');
  lines.push(`- Server：\`${s.oldSurface.server}\` → \`${s.newSurface.server}\``);
  lines.push(`- 工具数：${s.oldSurface.toolCount} → ${s.newSurface.toolCount}`);
  lines.push(`- 变更：${s.totalChanges} 项，其中 ${s.impactingChanges} 项影响到本消费方`);
  lines.push(`- 裁剪：${s.unaffectedChanges} 项变更与本消费方无关（${(s.noiseRatio * 100).toFixed(1)}%）`);
  lines.push(`- 受影响调用：${s.affectedCalls} / ${s.totalCalls}（${(s.affectedCallRate * 100).toFixed(1)}%）`);
  lines.push(`- 风险：**${RISK_LABEL[s.risk.level]}**（${s.risk.score}/100）`);
  lines.push('');

  if (s.risk.drivers.length > 0) {
    lines.push('风险构成：');
    for (const d of s.risk.drivers) lines.push(`- ${d}`);
    lines.push('');
  }

  const plan = buildMigrationPlan(result.impacts);
  lines.push('## 迁移计划');
  lines.push('');
  if (plan.length === 0) {
    lines.push('无需改动：本次变更不影响本消费方的任何历史调用。');
    lines.push('');
  } else {
    lines.push('| # | 动作 | 影响调用 | 失败模式 | 调用方 |');
    lines.push('|---|---|---|---|---|');
    plan.forEach((step, i) => {
      lines.push(`| ${i + 1} | ${step.action} | ${step.affectedCount} | ${FAILURE_LABEL[step.failureMode]} | ${step.agents.join(' / ') || '-'} |`);
    });
    lines.push('');
  }

  if (result.impacts.length > 0) {
    lines.push('## 受影响明细');
    lines.push('');
    for (const imp of result.impacts) {
      lines.push(`### ${imp.code} · ${imp.tool}`);
      lines.push('');
      lines.push(`${imp.message}`);
      lines.push('');
      lines.push(`- 规则：${imp.title}（${imp.kind} / ${SEVERITY_LABEL[imp.severity]}）`);
      lines.push(`- 失败模式：**${FAILURE_LABEL[imp.failureMode]}** —— ${imp.reason}`);
      lines.push(`- 影响：${imp.affectedCount} 次调用 / ${imp.distinctPatterns} 种参数组合 / ${imp.agentCount} 个调用方`);
      lines.push(`- 建议：${imp.remediation}`);
      if (imp.samples.length > 0) {
        lines.push('- 样例：');
        for (const s2 of imp.samples) {
          lines.push(`  - \`${s2.callId}\` @ ${s2.agent} → \`${JSON.stringify(s2.args)}\``);
        }
      }
      lines.push('');
    }
  }

  const v = result.verification;
  lines.push('## 独立校验');
  lines.push('');
  lines.push(`用新 schema 直接校验历史调用：${v.passing}/${v.total} 通过，${v.failing} 失败。`);
  lines.push('');
  if (v.failing > 0) {
    lines.push('| 调用 | 工具 | 问题 |');
    lines.push('|---|---|---|');
    for (const r of v.results.filter((x) => !x.ok)) {
      lines.push(`| \`${r.callId}\` | ${r.tool} | ${r.issues.join('; ')} |`);
    }
    lines.push('');
  }

  lines.push('## 规则说明');
  lines.push('');
  lines.push('| 规则 | 类型 | 严重度 | 含义 |');
  lines.push('|---|---|---|---|');
  for (const [code, meta] of Object.entries(RULES)) {
    lines.push(`| ${code} | ${meta.kind} | ${SEVERITY_LABEL[meta.severity]} | ${meta.title} |`);
  }
  lines.push('');

  return lines.join('\n');
}

/**
 * 渲染成 JSON（机器可读）。
 */
export function renderJson(result) {
  return JSON.stringify(result, null, 2);
}

/**
 * 按格式渲染。
 */
export function render(result, format = 'text', options = {}) {
  if (format === 'json') return renderJson(result);
  if (format === 'markdown' || format === 'md') return renderMarkdown(result);
  return renderText(result, options);
}

/**
 * 纯 diff 视图（只列变更，不做影响分析）—— 对标竞品的输出形态。
 */
export function renderDiffOnly(changes, options = {}) {
  const lines = [];
  const counts = { breaking: 0, warning: 0, safe: 0 };
  for (const c of changes) {
    const meta = RULES[c.code];
    if (meta) counts[meta.severity] = (counts[meta.severity] || 0) + 1;
  }

  lines.push('── 工具表面差异 ' + '─'.repeat(49));
  for (const c of changes) {
    const meta = RULES[c.code];
    const label = meta ? meta.severity.toUpperCase() : 'INFO';
    const tag = c.confidence === 'inferred' ? ' (推断)' : '';
    lines.push(` [${label}] ${c.code} ${c.message}${tag}`);
    if (options.verbose && c.remediation) lines.push(`        → ${c.remediation}`);
  }
  lines.push('');
  lines.push(` 汇总: ${counts.breaking} 破坏性, ${counts.warning} 警告, ${counts.safe} 安全`);
  lines.push('');
  lines.push(' 提示: 以上是 server 表面层面的差异，不区分是否影响你的实际调用。');
  lines.push('       用 `mcpimpact impact` 可算出哪些变更真的打到你。');
  return lines.join('\n');
}

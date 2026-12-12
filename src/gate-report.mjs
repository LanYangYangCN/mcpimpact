/**
 * gate-report.mjs —— 门禁结果渲染
 *
 * 单独成模块而不是塞进 report.mjs：门禁报告的读者是 CI，
 * 结构与「给人看的报告」完全不同 —— CI 要的是**第一屏就有结论**。
 */

import { APPROVAL, IMPACT, VERDICT, EVIDENCE } from './gate.mjs';

const VERDICT_LABEL = {
  [VERDICT.PASS]: '放行',
  [VERDICT.BLOCKED]: '阻断',
  [VERDICT.EVIDENCE_UNTRUSTED]: '证据不可信',
};

const IMPACT_LABEL = {
  [IMPACT.BLOCKING]: '阻断性',
  [IMPACT.SILENT]: '静默错误',
  [IMPACT.NON_IMPACTING]: '与我无关',
};

const APPROVAL_LABEL = {
  [APPROVAL.APPROVED]: '已批准',
  [APPROVAL.STALE]: '批准过期',
  [APPROVAL.QUORUM_MISSING]: '人数不足',
  [APPROVAL.UNAPPROVED]: '未批准',
};

/**
 * 渲染门禁报告。
 *
 * @param {object} result evaluateGate 的输出
 * @param {object} [opts] { showAll: boolean }
 */
export function renderGate(result, opts = {}) {
  const s = result.summary;
  const lines = [];

  lines.push('════════════════════════════════════════════════════════════');
  lines.push(' MCP 契约门禁');
  lines.push('════════════════════════════════════════════════════════════');
  lines.push('');

  // ── 第一屏：结论 ──────────────────────────────────────────────
  const vlabel = VERDICT_LABEL[result.verdict] || result.verdict;
  lines.push(` 门禁结论  ${vlabel}`);
  if (result.verdict === VERDICT.EVIDENCE_UNTRUSTED) {
    lines.push('          ⚠ 证据不可信 —— 下面的红绿结论不可作为判据，请先修账本');
  }
  lines.push('');

  // ── 三层 ──────────────────────────────────────────────────────
  lines.push('── 三层结论 ' + '─'.repeat(51));
  lines.push(` 证据层  ${result.evidence.trusted ? '可信（哈希链完整、签名可验）' : '不可信'}`);
  lines.push(` 审批层  已批准 ${s.approved} · 未批准 ${s.unapproved} · 过期 ${s.stale} · 人数不足 ${s.quorumMissing}`);
  lines.push(` 影响层  阻断性 ${s.blocking} · 静默错误 ${s.silent} · 与我无关 ${s.nonImpacting}`);
  lines.push(` 噪声比  ${(s.noiseRatio * 100).toFixed(1)}%（本次变更中与我无关的占比）`);
  lines.push('');

  if (!result.evidence.trusted) {
    lines.push('── 证据问题 ' + '─'.repeat(51));
    for (const issue of result.evidence.issues) lines.push(`   ✗ ${issue}`);
    lines.push('');
  }

  // ── 阻断项 ────────────────────────────────────────────────────
  if (result.blockers.length) {
    lines.push('── 阻断项 ' + '─'.repeat(53));
    for (const row of result.blockers) {
      lines.push(`   ✗ [${row.code}] ${row.tool}${row.path ? ` · ${row.path}` : ''}`);
      lines.push(`     ${row.message}`);
      lines.push(`     影响 ${IMPACT_LABEL[row.impact]} · ${APPROVAL_LABEL[row.approval]} · ${row.gateNote}`);
      if (row.affectedCount) lines.push(`     受影响调用 ${row.affectedCount} 次`);
      if (row.remediation) lines.push(`     修复 ${row.remediation}`);
      lines.push(`     指纹 ${row.fingerprint.slice(0, 16)}…`);
      lines.push('');
    }
  }

  // ── 已批准待修复 ──────────────────────────────────────────────
  if (result.warnings.length) {
    lines.push('── 已批准，待修复 ' + '─'.repeat(45));
    for (const row of result.warnings) {
      lines.push(`   ! [${row.code}] ${row.tool}${row.path ? ` · ${row.path}` : ''}`);
      lines.push(`     ${row.message}`);
      lines.push(`     ${row.gateNote}`);
      if (row.affectedCount) lines.push(`     受影响调用 ${row.affectedCount} 次`);
      if (row.remediation) lines.push(`     修复 ${row.remediation}`);
      lines.push('');
    }
  }

  // ── 噪声 ──────────────────────────────────────────────────────
  if (opts.showAll && result.informational.length) {
    lines.push('── 与我无关的变更 ' + '─'.repeat(43));
    for (const row of result.informational) {
      lines.push(`   · [${row.code}] ${row.tool} — ${row.title}`);
    }
    lines.push('');
  }

  lines.push('════════════════════════════════════════════════════════════');
  return lines.join('\n');
}

/**
 * 渲染成 Markdown（贴 PR 评论用）。
 */
export function renderGateMarkdown(result) {
  const s = result.summary;
  const lines = [];
  const vlabel = VERDICT_LABEL[result.verdict] || result.verdict;

  lines.push('## MCP 契约门禁');
  lines.push('');
  lines.push(`**结论：${vlabel}**`);
  lines.push('');
  if (result.verdict === VERDICT.EVIDENCE_UNTRUSTED) {
    lines.push('> ⚠ 证据不可信 —— 下面的红绿结论不可作为判据');
    lines.push('');
  }
  lines.push('| 层 | 结果 |');
  lines.push('|---|---|');
  lines.push(`| 证据层 | ${result.evidence.trusted ? '可信' : '不可信'} |`);
  lines.push(`| 审批层 | 已批准 ${s.approved} · 未批准 ${s.unapproved} · 过期 ${s.stale} · 人数不足 ${s.quorumMissing} |`);
  lines.push(`| 影响层 | 阻断性 ${s.blocking} · 静默错误 ${s.silent} · 与我无关 ${s.nonImpacting} |`);
  lines.push('');
  lines.push(`噪声比 ${(s.noiseRatio * 100).toFixed(1)}%`);
  lines.push('');

  if (result.blockers.length) {
    lines.push('### 阻断项');
    lines.push('');
    lines.push('| 规则 | 工具 | 影响 | 审批 | 修复 |');
    lines.push('|---|---|---|---|---|');
    for (const row of result.blockers) {
      lines.push(
        `| ${row.code} | ${row.tool} | ${IMPACT_LABEL[row.impact]} | ${APPROVAL_LABEL[row.approval]} | ${row.remediation || '—'} |`,
      );
    }
    lines.push('');
  }
  return lines.join('\n');
}

export { VERDICT_LABEL, IMPACT_LABEL, APPROVAL_LABEL, EVIDENCE };

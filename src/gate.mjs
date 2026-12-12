/**
 * gate.mjs —— CI 门禁决策引擎
 *
 * 把「变更 × 你的实际调用历史 × 审批账本」三者相乘，产出一个**门禁结论**。
 *
 * ── 三层结论模型（这是本模块的核心）──────────────────────────────
 *
 *   证据层  TRUSTED / UNTRUSTED   —— 账本没被改过吗？签名验得过吗？
 *   审批层  APPROVED / STALE / UNAPPROVED / QUORUM_MISSING
 *   影响层  BLOCKING / SILENT / NON_IMPACTING
 *
 * 证据层优先于审批层，审批层**不能替代**影响层。
 *
 * 最容易做错的地方：以为「批准了就放行」。
 * 但批准只说明「我知道这个变更，要改」，
 * 不说明「改完了」—— agent 该坏还是坏。
 * 所以最终结论是两层组合：
 *
 *   审批层通过 且 影响层为 NON_IMPACTING → 放行（绿）
 *   审批层通过 但 影响层为 BLOCKING/SILENT → 仍然红，但标注「已批准，待修复」
 *   审批层不通过 且 影响层为 BLOCKING/SILENT → 红，「未批准」
 *   影响层为 NON_IMPACTING → 与我无关，不阻断（这是 mcpimpact 的看家本领）
 *
 * ── 为什么证据不可信要单列一个退出码 ─────────────────────────────
 *
 * 证据不可信时，「门禁红了」这个结论本身就不值得信 ——
 * 可能是账本被人改了，也可能只是签名算法不匹配。
 * 把它和「确实发现了破坏性变更」混成一个红，开发者会去修一个不存在的问题。
 *
 * 项目族铁律第 6 条：退出码语义分级 0/1/2/3。
 */

import { detectChanges, RULES } from './changes.mjs';
import { analyzeImpact } from './impact.mjs';
import {
  changeFingerprint,
  surfaceFingerprint,
  verifyLedger,
  approvalStatus,
} from './ledger.mjs';
import { baselineMatches } from './lockfile.mjs';

/** 证据层结论 */
export const EVIDENCE = Object.freeze({
  TRUSTED: 'TRUSTED',
  UNTRUSTED: 'UNTRUSTED',
});

/** 审批层结论 */
export const APPROVAL = Object.freeze({
  APPROVED: 'APPROVED',
  STALE: 'STALE',
  UNAPPROVED: 'UNAPPROVED',
  QUORUM_MISSING: 'QUORUM_MISSING',
});

/** 影响层结论 */
export const IMPACT = Object.freeze({
  BLOCKING: 'BLOCKING',
  SILENT: 'SILENT',
  NON_IMPACTING: 'NON_IMPACTING',
});

/** 门禁最终结论 */
export const VERDICT = Object.freeze({
  PASS: 'PASS',
  BLOCKED: 'BLOCKED',
  EVIDENCE_UNTRUSTED: 'EVIDENCE_UNTRUSTED',
});

/**
 * 门禁策略。
 *
 * 注意 `requireApprovalFor` 的语义：只有「会打到你」的变更才需要审批。
 * 与我无关的变更不需要任何人签字 —— 否则审批流会立刻变成负担，
 * 大家就会开始批量批准，审批也就失去意义了。
 */
export const DEFAULT_POLICY = Object.freeze({
  /** 哪些影响层结论需要审批 */
  requireApprovalFor: ['BLOCKING', 'SILENT'],
  /** 已批准但影响未修复时是否仍然阻断（默认 true：批准 ≠ 修好了） */
  blockUntilFixed: true,
  /** 没有锁文件时的行为：'open' 放行（无基线可校验），'closed' 一律阻断 */
  withoutLock: 'open',
});

/**
 * 主入口：门禁判定。
 *
 * @param {object} opts
 * @param {object} opts.oldSurface normalizeSurface 的输出（升级前）
 * @param {object} opts.newSurface normalizeSurface 的输出（升级后）
 * @param {object} [opts.trace]    normalizeTrace 的输出（消费侧调用历史）
 * @param {object} [opts.lock]     锁文件（readLock 的输出）
 * @param {object} [opts.policy]   策略（DEFAULT_POLICY 的覆盖）
 * @returns {object} 门禁结果
 */
export function evaluateGate(opts) {
  const { oldSurface, newSurface, trace, lock } = opts || {};
  const policy = { ...DEFAULT_POLICY, ...(opts.policy || {}) };

  const changes = detectChanges(oldSurface, newSurface);
  const baselineFp = surfaceFingerprint(oldSurface);
  const targetFp = surfaceFingerprint(newSurface);

  // ── 证据层 ──────────────────────────────────────────────────────
  const ledger = lock?.ledger || null;
  // 链头锚点从锁文件外层传入 —— 用于查出「尾部截断」这种改法
  const ledgerCheck = ledger ? verifyLedger(ledger, lock?.head) : {
    trustworthy: true, chainOk: true, signaturesOk: true,
    brokenAt: null, issues: [], validRecords: 0,
  };

  // 基线是否匹配：锁文件记的基线 vs 本次升级的起点
  const baseline = lock ? baselineMatches(lock, oldSurface) : {
    matches: true, expected: '', actual: baselineFp, reason: '没有锁文件，跳过基线校验',
  };

  const evidenceIssues = [...ledgerCheck.issues];
  if (lock && !baseline.matches) {
    // 基线不匹配不是「证据不可信」—— 它是「批准过期」，
    // 由审批层处理。证据层只回答「账本本身可不可信」。
    evidenceIssues.push(`基线不匹配：${baseline.reason}`);
  }

  // ── 影响层 ──────────────────────────────────────────────────────
  // 复用 v0.1.0 的影响分析：变更 × 调用历史
  const impactResult = trace
    ? analyzeImpact(oldSurface, newSurface, trace, { maxSamples: 2 })
    : null;

  const impactByCode = new Map();
  if (impactResult) {
    for (const imp of impactResult.impacts) {
      // 同一 code + tool 可能有多条，用 code+tool+path 做键
      const key = `${imp.code}::${imp.tool}::${imp.path || ''}`;
      impactByCode.set(key, imp);
    }
  }

  const rows = [];
  for (const change of changes) {
    const meta = RULES[change.code];
    const fp = changeFingerprint(change);
    const key = `${change.code}::${change.tool}::${change.path || ''}`;
    const imp = impactByCode.get(key);

    // 影响层
    let impact = IMPACT.NON_IMPACTING;
    if (imp) {
      if (imp.failureMode === 'silent' || imp.failureMode === 'wrong-value') {
        impact = IMPACT.SILENT;
      } else if (imp.failureMode === 'explicit' || imp.failureMode === 'escalation') {
        impact = IMPACT.BLOCKING;
      } else {
        impact = IMPACT.BLOCKING;
      }
    }

    // 审批层
    let approval = {
      status: APPROVAL.UNAPPROVED,
      approvals: 0,
      need: lock?.quorum ?? 1,
      approvers: [],
      stale: 0,
      reason: '没有锁文件，无法核对审批',
    };
    if (ledger) {
      approval = approvalStatus(ledger, fp, baselineFp, lock?.quorum);
    }

    // 只有「会打到我」的变更才需要审批
    const needsApproval = policy.requireApprovalFor.includes(impact);

    rows.push({
      code: change.code,
      kind: meta?.kind ?? 'unknown',
      severity: meta?.severity ?? 'warning',
      title: meta?.title ?? change.code,
      tool: change.tool,
      previousTool: change.previousTool || null,
      path: change.path,
      message: change.message,
      fingerprint: fp,
      impact,
      approval: approval.status,
      approvalDetail: approval,
      needsApproval,
      affectedCount: imp?.affectedCount ?? 0,
      failureMode: imp?.failureMode ?? null,
      remediation: imp?.remediation || change.remediation || '',
      agents: imp?.agents ?? [],
    });
  }

  // 排序：需要处理的排前面，按影响 → 审批 → 规则码 → 工具名
  rows.sort((a, b) => {
    const impactRank = { [IMPACT.SILENT]: 0, [IMPACT.BLOCKING]: 1, [IMPACT.NON_IMPACTING]: 2 };
    if (impactRank[a.impact] !== impactRank[b.impact]) return impactRank[a.impact] - impactRank[b.impact];
    const apprRank = {
      [APPROVAL.UNAPPROVED]: 0, [APPROVAL.STALE]: 1,
      [APPROVAL.QUORUM_MISSING]: 2, [APPROVAL.APPROVED]: 3,
    };
    if (apprRank[a.approval] !== apprRank[b.approval]) return apprRank[a.approval] - apprRank[b.approval];
    if (a.code !== b.code) return a.code < b.code ? -1 : 1;
    if (a.tool !== b.tool) return a.tool < b.tool ? -1 : 1;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });

  // ── 最终结论 ────────────────────────────────────────────────────
  const evidenceTrusted = ledgerCheck.trustworthy;
  const withoutLock = !lock;

  const blockers = [];
  const warnings = [];
  const informational = [];

  for (const row of rows) {
    if (row.impact === IMPACT.NON_IMPACTING) {
      informational.push(row);
      continue;
    }
    const approvalOk = row.approval === APPROVAL.APPROVED;
    if (approvalOk) {
      // 已批准，但影响还没修复 → 默认仍然阻断
      if (policy.blockUntilFixed) {
        warnings.push({ ...row, gateNote: '已批准，但影响尚未修复 —— 批准不等于修好了' });
      } else {
        informational.push({ ...row, gateNote: '已批准' });
      }
      continue;
    }
    blockers.push({ ...row, gateNote: approvalNote(row.approval) });
  }

  let verdict = VERDICT.PASS;
  if (!evidenceTrusted) {
    verdict = VERDICT.EVIDENCE_UNTRUSTED;
  } else if (withoutLock && policy.withoutLock === 'closed') {
    verdict = VERDICT.BLOCKED;
  } else if (blockers.length > 0) {
    verdict = VERDICT.BLOCKED;
  } else if (policy.blockUntilFixed && warnings.length > 0) {
    // 关键：已批准 ≠ 已修复。
    // 批准只说明「我知道这个变更，要改」，不说明「改完了」——
    // agent 该坏还是坏。所以默认仍然阻断，只是提示「已批准，待修复」。
    verdict = VERDICT.BLOCKED;
  }

  const summary = {
    verdict,
    evidenceTrusted,
    evidenceIssues,
    chainOk: ledgerCheck.chainOk,
    signaturesOk: ledgerCheck.signaturesOk,
    baselineMatches: baseline.matches,
    baselineReason: baseline.reason,
    baselineFp,
    targetFp,
    totalChanges: changes.length,
    blocking: rows.filter((r) => r.impact === IMPACT.BLOCKING).length,
    silent: rows.filter((r) => r.impact === IMPACT.SILENT).length,
    nonImpacting: rows.filter((r) => r.impact === IMPACT.NON_IMPACTING).length,
    approved: rows.filter((r) => r.approval === APPROVAL.APPROVED).length,
    unapproved: rows.filter((r) => r.approval === APPROVAL.UNAPPROVED).length,
    stale: rows.filter((r) => r.approval === APPROVAL.STALE).length,
    quorumMissing: rows.filter((r) => r.approval === APPROVAL.QUORUM_MISSING).length,
    blockerCount: blockers.length,
    warningCount: warnings.length,
    noiseRatio: rows.length ? rows.filter((r) => r.impact === IMPACT.NON_IMPACTING).length / rows.length : 1,
  };

  return {
    verdict,
    policy,
    evidence: {
      trusted: evidenceTrusted,
      chainOk: ledgerCheck.chainOk,
      signaturesOk: ledgerCheck.signaturesOk,
      brokenAt: ledgerCheck.brokenAt,
      issues: evidenceIssues,
      validRecords: ledgerCheck.validRecords,
      baseline,
    },
    summary,
    rows,
    blockers,
    warnings,
    informational,
  };
}

function approvalNote(status) {
  switch (status) {
    case APPROVAL.UNAPPROVED: return '未批准 —— 这次变更还没有任何审批记录';
    case APPROVAL.STALE: return '批准已过期 —— server 在批准之后又变过，需要重新审批';
    case APPROVAL.QUORUM_MISSING: return '审批人数不足 —— 还没达到法定人数';
    default: return '已批准';
  }
}

/**
 * 门禁结论 → 退出码。
 *
 * 0 放行 / 1 门禁失败 / 2 用法错误 / 3 证据不可信
 *
 * 3 与 1 分开是项目族铁律：证据不可信时，红灯的结论本身不值得信。
 *
 * @param {object} result evaluateGate 的输出
 * @param {object} [opts] { failOn: 'any'|'blocking'|'silent'|'none' }
 */
export function gateExitCode(result, opts = {}) {
  const failOn = opts.failOn || 'any';
  if (failOn === 'none') return 0;

  // 证据不可信优先：先说「我不知道」，再说别的
  if (!result.evidence.trusted) return 3;

  // 待修复的项在 blockUntilFixed 策略下同样算失败
  const blockUntilFixed = result.policy?.blockUntilFixed !== false;
  const failing = [
    ...result.blockers,
    ...(blockUntilFixed ? result.warnings : []),
  ];

  if (failOn === 'blocking') {
    return failing.some((r) => r.impact === IMPACT.BLOCKING) ? 1 : 0;
  }
  if (failOn === 'silent') {
    return failing.some((r) => r.impact === IMPACT.SILENT) ? 1 : 0;
  }
  return failing.length > 0 ? 1 : 0;
}

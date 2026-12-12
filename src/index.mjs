/**
 * index.mjs —— mcpimpact 的公开 API
 *
 * 典型用法：
 *
 *   import { analyzeImpact, normalizeSurface, normalizeTrace } from 'mcpimpact';
 *
 *   const oldSurface = normalizeSurface(oldToolsListJson);
 *   const newSurface = normalizeSurface(newToolsListJson);
 *   const trace = normalizeTrace(callsJson);
 *   const result = analyzeImpact(oldSurface, newSurface, trace);
 *   console.log(result.summary.risk.level);   // 'critical' | 'high' | 'medium' | 'low'
 *
 * 零运行时依赖，只用 Node 内置模块。
 */

export { normalizeSurface, normalizeTool, indexTools, surfaceStats } from './surface.mjs';
export {
  isPlainObject,
  schemaTypes,
  propertiesOf,
  requiredOf,
  enumOf,
  boundsOf,
  isTypeCompatible,
  isEnumCompatible,
  checkValueAgainstSchema,
  jsonTypeOf,
} from './json-schema.mjs';
export { detectChanges, compareTool, compareSchema, RULES, summarizeChanges } from './changes.mjs';
export {
  detectUnitDrift,
  diffDescriptions,
  descriptionChangeRatio,
} from './semantic.mjs';
export {
  UNIT_GROUPS,
  knownUnits,
  lookupUnit,
  sameDimension,
  conversionRatio,
  extractFieldUnits,
  findUnitInText,
} from './units.mjs';
export {
  normalizeTrace,
  normalizeCall,
  indexCallsByTool,
  aggregateCalls,
  callFingerprint,
  stableStringify,
  argValue,
  setArgValue,
} from './trace.mjs';
export {
  analyzeImpact,
  applyChangeToCall,
  verifyCalls,
  summarizeImpact,
  computeRisk,
  buildMigrationPlan,
  actionFor,
} from './impact.mjs';
export { render, renderText, renderJson, renderMarkdown, renderDiffOnly, buildVerdict } from './report.mjs';

// ── 第二周迭代（v0.2.0）：审批账本 + CI 门禁 ──────────────────────
export {
  changeFingerprint,
  surfaceFingerprint,
  createApproval,
  approvalPayload,
  signApproval,
  verifyApproval,
  verifyLedger,
  approvalStatus,
  appendApproval,
  createLedger,
  chainHead,
  recordHash,
  keyId,
  inspectPublicKey,
  publicKeyFromPrivate,
  approvedChanges,
  sha256,
  GENESIS_HASH,
} from './ledger.mjs';
export {
  createLock,
  readLock,
  writeLock,
  normalizeLock,
  lockDigest,
  baselineMatches,
  withLedger,
  LOCK_VERSION,
} from './lockfile.mjs';
export {
  evaluateGate,
  gateExitCode,
  EVIDENCE,
  APPROVAL,
  IMPACT,
  VERDICT,
  DEFAULT_POLICY,
} from './gate.mjs';
export { renderGate, renderGateMarkdown } from './gate-report.mjs';
export {
  listServers,
  getServer,
  listVersions,
  parseServerRef,
  normalizeEntry,
  compareVersionDesc,
  pickRemote,
} from './registry.mjs';

export const VERSION = '0.2.0';

#!/usr/bin/env node
/**
 * cli.mjs —— 命令行入口
 *
 * 子命令：
 *   diff     只做工具表面差异（对标 schema diff 类工具）
 *   impact   消费侧影响分析（核心：变更 × 你的实际调用历史）
 *   plan     只输出迁移计划
 *   verify   用当前 schema 校验历史调用还能不能跑
 *   rules    列出全部规则
 *
 * 第二周迭代新增（v0.2.0）：
 *   gate     CI 门禁：变更 × 调用历史 × 审批账本 → 三层结论 + 退出码
 *   approve  对一次变更签署审批（Ed25519，多方 + 法定人数）
 *   ledger   查看/校验审批账本
 *   lock     创建或更新契约锁文件
 *   registry 查官方 MCP registry 的 server 版本
 *
 * 退出码：
 *   0  通过（无影响，或达到 --fail-on 阈值之外）
 *   1  发现问题（有影响 / 校验失败 / 显式差异 / 门禁阻断）
 *   2  用法错误
 *   3  证据不可信（签名验不过 / 哈希链断裂）—— 与 1 分开
 *
 * 注意：统一用 process.exitCode 而不是 process.exit()，
 * 否则管道场景下 Node 可能丢掉尚未 flush 的 stdout。
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

import { normalizeSurface } from './surface.mjs';
import { normalizeTrace } from './trace.mjs';
import { detectChanges, RULES, summarizeChanges } from './changes.mjs';
import { analyzeImpact, verifyCalls, buildMigrationPlan } from './impact.mjs';
import { render, renderText, renderDiffOnly } from './report.mjs';
import {
  createApproval, appendApproval, verifyLedger, changeFingerprint,
  surfaceFingerprint, publicKeyFromPrivate, keyId,
} from './ledger.mjs';
import {
  createLock, readLock, writeLock, normalizeLock, withLedger,
} from './lockfile.mjs';
import { evaluateGate, gateExitCode, VERDICT } from './gate.mjs';
import { renderGate, renderGateMarkdown } from './gate-report.mjs';
import { listServers, getServer, listVersions, parseServerRef } from './registry.mjs';

const USAGE = `mcpimpact —— MCP 消费侧影响分析器

用法:
  mcpimpact diff    --old <old.json> --new <new.json> [--format text|json]
  mcpimpact impact  --old <old.json> --new <new.json> --trace <trace.json> [--format text|json|markdown]
  mcpimpact plan    --old <old.json> --new <new.json> --trace <trace.json>
  mcpimpact verify  --new <new.json> --trace <trace.json> [--format text|json]
  mcpimpact rules   [--format text|json]

  mcpimpact gate    --old <old.json> --new <new.json> [--trace <trace.json>] [--lock <lock.json>]
  mcpimpact approve --old <old.json> --new <new.json> --lock <lock.json> --key <private.pem> [--code <MCxxx>]
  mcpimpact ledger  --lock <lock.json> [--format text|json]
  mcpimpact lock    --old <old.json> [--lock <lock.json>] --server <id> [--quorum <n>]
  mcpimpact registry <server-id> [--versions] [--limit <n>]

选项:
  --old <path>       升级前的 tools/list 快照（JSON）
  --new <path>       升级后的 tools/list 快照（JSON）
  --trace <path>     消费侧调用历史（JSON）
  --lock <path>      契约锁文件（mcpimpact lock 创建）
  --key <path>       审批人私钥（Ed25519 PEM）
  --server <id>      server 标识（registry id，如 io.example/payments）
  --code <MCxxx>     只批准这一条规则码的变更（可重复指定）
  --note <text>      审批备注（不参与签名）
  --quorum <n>       法定人数（默认 1）
  --format <fmt>     text（默认） | json | markdown
  --out <path>       把结果写到文件而不是标准输出
  --samples <n>      每条影响展示的样例调用数（默认 3）
  --fail-on <mode>   什么情况算失败: any（默认）| blocking | silent | none
  --without-lock     open（默认，放行）| closed（无锁文件一律阻断）
  --show-all         报告里也列出与本次消费方无关的变更
  --quiet            不打印报告，只用退出码
  -h, --help         显示帮助

输入格式:
  --old/--new 接受原始 JSON-RPC 响应 {"result":{"tools":[...]}}、{"tools":[...]}
               或直接的工具数组。
  --trace 接受 [{"method":"tools/call","params":{"name":..,"arguments":{..}}}]、
               [{"tool":..,"args":{..}}] 或 {"calls":[...]}。

退出码:
  0 通过 · 1 发现问题 · 2 用法错误 · 3 证据不可信
`;

/**
 * 解析命令行参数。
 */
export function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      args._.push(token);
      continue;
    }
    const key = token.slice(2);
    if (key === 'help' || key === 'h') {
      args.help = true;
      continue;
    }
    if (key === 'quiet') {
      args.quiet = true;
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      args[key] = true;
    } else {
      // 同名参数重复出现时聚成数组（--code MC001 --code MC021 → ['MC001','MC021']）
      if (Object.prototype.hasOwnProperty.call(args, key)) {
        args[key] = [].concat(args[key], next);
      } else {
        args[key] = next;
      }
      i += 1;
    }
  }
  return args;
}

/**
 * 把命令行参数解析成正整数。命令行拿到的都是字符串，
 * 直接用 Number.isFinite('2') 会得到 false —— 数字选项必须先转数字。
 */
function intArg(value, fallback) {
  if (value === undefined || value === true) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function readJson(path, label) {
  if (!path) throw new UsageError(`缺少 ${label} 参数（--${label} <path>）`);
  const full = resolve(String(path));
  let text;
  try {
    text = readFileSync(full, 'utf8');
  } catch (err) {
    throw new UsageError(`读取 ${label} 文件失败：${full}（${err.message}）`);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new UsageError(`解析 ${label} JSON 失败：${full}（${err.message}）`);
  }
}

class UsageError extends Error {}

function output(text, args) {
  if (args.out) {
    const full = resolve(String(args.out));
    writeFileSync(full, `${text}\n`, 'utf8');
    if (!args.quiet) process.stderr.write(`已写入 ${full}\n`);
  } else if (!args.quiet) {
    process.stdout.write(`${text}\n`);
  }
}

/**
 * 主流程。返回退出码（Promise —— registry 子命令需要网络）。
 */
export async function run(argv) {
  const args = parseArgs(argv);
  const command = args._[0];

  if (args.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (!command) {
    process.stdout.write(USAGE);
    return 2;
  }

  try {
    switch (command) {
      case 'diff':
        return cmdDiff(args);
      case 'impact':
        return cmdImpact(args);
      case 'plan':
        return cmdPlan(args);
      case 'verify':
        return cmdVerify(args);
      case 'rules':
        return cmdRules(args);
      case 'gate':
        return cmdGate(args);
      case 'approve':
        return cmdApprove(args);
      case 'ledger':
        return cmdLedger(args);
      case 'lock':
        return cmdLock(args);
      case 'registry':
        return await cmdRegistry(args);
      default:
        process.stderr.write(`未知子命令：${command}\n\n${USAGE}`);
        return 2;
    }
  } catch (err) {
    if (err instanceof UsageError) {
      process.stderr.write(`用法错误：${err.message}\n\n${USAGE}`);
      return 2;
    }
    throw err;
  }
}

function cmdDiff(args) {
  const oldSurface = normalizeSurface(readJson(args.old, 'old'));
  const newSurface = normalizeSurface(readJson(args.new, 'new'));
  const changes = detectChanges(oldSurface, newSurface);
  const summary = summarizeChanges(changes);

  if (args.format === 'json') {
    output(JSON.stringify({ changes, summary }, null, 2), args);
  } else {
    output(renderDiffOnly(changes, { verbose: Boolean(args.verbose) }), args);
  }

  if (args['fail-on'] === 'none') return 0;
  return summary.bySeverity.breaking > 0 ? 1 : 0;
}

function cmdImpact(args) {
  const oldSurface = normalizeSurface(readJson(args.old, 'old'));
  const newSurface = normalizeSurface(readJson(args.new, 'new'));
  const trace = normalizeTrace(readJson(args.trace, 'trace'));

  const samples = args.samples !== undefined ? Number(args.samples) : 3;
  const result = analyzeImpact(oldSurface, newSurface, trace, { maxSamples: Number.isFinite(samples) ? samples : 3 });

  const format = args.format || 'text';
  output(render(result, format, { showUnaffected: !args.quiet }), args);

  return decideExit(result, args);
}

function cmdPlan(args) {
  const oldSurface = normalizeSurface(readJson(args.old, 'old'));
  const newSurface = normalizeSurface(readJson(args.new, 'new'));
  const trace = normalizeTrace(readJson(args.trace, 'trace'));
  const result = analyzeImpact(oldSurface, newSurface, trace, { maxSamples: 0 });
  const plan = buildMigrationPlan(result.impacts);

  if (args.format === 'json') {
    output(JSON.stringify({ plan, summary: result.summary }, null, 2), args);
    return decideExit(result, args);
  }

  const lines = [];
  lines.push('════════════════════════════════════════════════════════════');
  lines.push(' MCP 消费侧迁移计划');
  lines.push('════════════════════════════════════════════════════════════');
  if (plan.length === 0) {
    lines.push('');
    lines.push(' 无需改动：本次变更不影响你的任何历史调用。');
  } else {
    plan.forEach((step, i) => {
      lines.push('');
      lines.push(` ${String(i + 1).padStart(2)}. ${step.action}`);
      lines.push(`     规则 ${step.code} · ${step.severity} · 影响 ${step.affectedCount} 次调用`);
      if (step.detail?.factor !== undefined) {
        lines.push(`     换算 ${step.detail.oldUnit} → ${step.detail.newUnit}（× ${step.detail.factor}）`);
      }
      if (step.agents.length) lines.push(`     调用方 ${step.agents.join(', ')}`);
      if (step.remediation) lines.push(`     说明 ${step.remediation}`);
    });
  }
  lines.push('');
  lines.push('════════════════════════════════════════════════════════════');
  output(lines.join('\n'), args);
  return decideExit(result, args);
}

function cmdVerify(args) {
  const newSurface = normalizeSurface(readJson(args.new, 'new'));
  const trace = normalizeTrace(readJson(args.trace, 'trace'));
  const verification = verifyCalls(newSurface, trace);

  if (args.format === 'json') {
    output(JSON.stringify(verification, null, 2), args);
  } else {
    const lines = [];
    lines.push('── 调用历史校验（新 schema）' + '─'.repeat(41));
    lines.push(` 通过 ${verification.passing} / ${verification.total}，失败 ${verification.failing}`);
    for (const r of verification.results.filter((x) => !x.ok)) {
      lines.push(`   ✗ ${r.callId} (${r.tool}${r.agent ? ` @ ${r.agent}` : ''})`);
      for (const issue of r.issues) lines.push(`       ${issue}`);
    }
    lines.push('');
    output(lines.join('\n'), args);
  }

  if (args['fail-on'] === 'none') return 0;
  return verification.failing > 0 ? 1 : 0;
}

function cmdRules(args) {
  if (args.format === 'json') {
    output(JSON.stringify(RULES, null, 2), args);
    return 0;
  }
  const lines = [];
  lines.push('── 规则表 ' + '─'.repeat(57));
  lines.push(' 规则   类型        严重度    失败模式    含义');
  const modeOf = {
    'call-fails': '显式失败',
    'wrong-value': '静默错误',
    escalation: '行为变化',
    behavior: '行为变化',
    none: '无',
  };
  for (const [code, meta] of Object.entries(RULES)) {
    lines.push(
      ` ${code.padEnd(6)} ${meta.kind.padEnd(11)} ${meta.severity.padEnd(9)} ${modeOf[meta.affects].padEnd(10)} ${meta.title}`,
    );
  }
  lines.push('');
  output(lines.join('\n'), args);
  return 0;
}

/**
 * 读锁文件（可选 —— 没有锁文件时 gate 走「无基线可校验」路径）。
 */
function readLockIfPresent(args) {
  if (!args.lock) return null;
  return readLock(String(args.lock));
}

/**
 * 读锁文件，但文件不存在时返回 null（用于 lock / approve 这类
 * 「没有就新建」的场景）。文件存在但坏了 → 抛错（不能默默新建覆盖）。
 */
function readLockIfExists(args) {
  if (!args.lock) return null;
  if (!existsSync(resolve(String(args.lock)))) return null;
  return readLock(String(args.lock));
}

/**
 * gate —— CI 门禁。
 *
 * 结论分三层，最终退出码见 gateExitCode。
 */
function cmdGate(args) {
  const oldSurface = normalizeSurface(readJson(args.old, 'old'));
  const newSurface = normalizeSurface(readJson(args.new, 'new'));
  const trace = args.trace ? normalizeTrace(readJson(args.trace, 'trace')) : null;
  const lock = readLockIfPresent(args);

  const policy = {};
  if (args['without-lock']) policy.withoutLock = String(args['without-lock']);
  if (args['block-until-fixed'] === 'false') policy.blockUntilFixed = false;

  const result = evaluateGate({ oldSurface, newSurface, trace, lock, policy });

  const format = args.format || 'text';
  if (format === 'json') {
    output(JSON.stringify(result, null, 2), args);
  } else if (format === 'markdown') {
    output(renderGateMarkdown(result), args);
  } else {
    output(renderGate(result, { showAll: Boolean(args['show-all']) }), args);
  }

  return gateExitCode(result, { failOn: args['fail-on'] || 'any' });
}

/**
 * approve —— 对一次变更签署审批。
 *
 * 只批「会打到我」的变更（需要 --trace 才能判断影响）。
 * 与我无关的变更不需要任何人签字 —— 否则审批流会立刻变成负担。
 */
function cmdApprove(args) {
  if (!args.key) throw new UsageError('approve 需要 --key <private.pem>');
  const oldSurface = normalizeSurface(readJson(args.old, 'old'));
  const newSurface = normalizeSurface(readJson(args.new, 'new'));
  const trace = args.trace ? normalizeTrace(readJson(args.trace, 'trace')) : null;
  const lock = readLockIfPresent(args);
  if (!lock) throw new UsageError('approve 需要 --lock <lock.json>');

  let privateKeyPem;
  try {
    privateKeyPem = readFileSync(resolve(String(args.key)), 'utf8');
  } catch (err) {
    throw new UsageError(`读取私钥失败：${err.message}`);
  }

  // 只批「会打到我」的变更（需要 --trace 才能判断影响）。
  // 与我无关的变更不需要任何人签字 —— 否则审批流会立刻变成负担，
  // 大家就会开始批量批准，审批也就失去意义了。
  const changes = detectChanges(oldSurface, newSurface);
  let candidates = changes.filter((c) => {
    const meta = RULES[c.code];
    if (!meta || meta.severity === 'safe') return false;
    if (args.code) {
      const wanted = Array.isArray(args.code) ? args.code : [args.code];
      return wanted.includes(c.code);
    }
    return true;
  });

  // 有调用历史时，进一步裁剪到「确实打得到我」的变更
  if (trace) {
    const impactResult = analyzeImpact(oldSurface, newSurface, trace, { maxSamples: 0 });
    const impacting = new Set(
      impactResult.impacts.map((i) => `${i.code}::${i.tool}::${i.path || ''}`),
    );
    const narrowed = candidates.filter(
      (c) => impacting.has(`${c.code}::${c.tool}::${c.path || ''}`),
    );
    // 裁剪后为空但原来不为空 → 说明这些变更全都不影响我
    if (narrowed.length === 0) {
      process.stderr.write(
        `这些变更都不影响你的调用历史，无需审批（候选 ${candidates.length} 条，命中 0 条）\n`,
      );
      return 0;
    }
    candidates = narrowed;
  }

  if (candidates.length === 0) {
    process.stderr.write('没有需要审批的变更（只批 breaking / warning 级；--code 可进一步限定）\n');
    return 0;
  }

  const baselineFp = surfaceFingerprint(oldSurface);
  const publicKeyPem = publicKeyFromPrivate(privateKeyPem);
  const approverId = keyId(publicKeyPem);

  let ledger = normalizeLock(lock).ledger;
  ledger.quorum = intArg(args.quorum, ledger.quorum);

  const appended = [];
  for (const change of candidates) {
    const fp = changeFingerprint(change);
    const approval = createApproval({
      privateKeyPem,
      changeFp: fp,
      baselineFp,
      ledgerId: ledger.id,
      note: args.note,
      at: args.at || new Date().toISOString(),
    });
    ledger = appendApproval(ledger, approval);
    appended.push({ code: change.code, tool: change.tool, path: change.path, fingerprint: fp });
  }

  // 把审批人登记进账本（公钥必须留在仓库里，私钥绝不能）
  const approvers = { ...(ledger.approvers || {}) };
  approvers[approverId] = {
    publicKeyPem,
    label: args.label || approverId,
  };
  ledger = { ...ledger, approvers };

  const nextLock = withLedger(lock, ledger);
  writeLock(String(args.lock), nextLock);

  const lines = [];
  lines.push(`── 已签署 ${appended.length} 条审批 ` + '─'.repeat(41));
  for (const a of appended) {
    lines.push(`   [${a.code}] ${a.tool}${a.path ? ` · ${a.path}` : ''}  指纹 ${a.fingerprint.slice(0, 16)}…`);
  }
  lines.push('');
  lines.push(` 审批人 ${approverId}${args.label ? `（${args.label}）` : ''} · 法定人数 ${ledger.quorum}`);
  lines.push(` 锁文件 ${resolve(String(args.lock))}`);
  lines.push('');
  output(lines.join('\n'), args);
  return 0;
}

/**
 * ledger —— 查看/校验审批账本。
 */
function cmdLedger(args) {
  const lock = readLockIfPresent(args);
  if (!lock) throw new UsageError('ledger 需要 --lock <lock.json>');
  const ledger = normalizeLock(lock).ledger;
  const check = verifyLedger(ledger, lock.head);

  if (args.format === 'json') {
    output(JSON.stringify({ ledger, check }, null, 2), args);
    return check.trustworthy ? 0 : 3;
  }

  const lines = [];
  lines.push('── 审批账本 ' + '─'.repeat(53));
  lines.push(` 账本 ID   ${ledger.id}`);
  lines.push(` 法定人数  ${ledger.quorum}`);
  lines.push(` 记录数    ${ledger.records.length}`);
  lines.push(` 完整性    ${check.trustworthy ? '可信（哈希链完整、签名全部可验）' : '不可信'}`);
  lines.push('');
  if (check.issues.length) {
    lines.push(' 问题：');
    for (const issue of check.issues) lines.push(`   ✗ ${issue}`);
    lines.push('');
  }
  if (ledger.records.length) {
    lines.push(' 记录：');
    for (const [i, rec] of ledger.records.entries()) {
      const who = ledger.approvers?.[rec.approver]?.label || rec.approver;
      lines.push(`   ${String(i + 1).padStart(3)}. ${rec.change.slice(0, 16)}…  审批人 ${who}`);
      if (rec.note) lines.push(`       备注 ${rec.note}`);
    }
    lines.push('');
  }
  lines.push(' 审批人登记表：');
  for (const [id, info] of Object.entries(ledger.approvers || {})) {
    lines.push(`   ${id}  ${info.label || ''}`);
  }
  lines.push('');
  output(lines.join('\n'), args);
  return check.trustworthy ? 0 : 3;
}

/**
 * lock —— 创建或更新契约锁文件。
 */
function cmdLock(args) {
  const oldSurface = normalizeSurface(readJson(args.old, 'old'));
  const existing = readLockIfExists(args);
  const quorum = intArg(args.quorum, existing?.quorum ?? 1);

  const lock = createLock({
    server: args.server || existing?.server || 'unknown',
    baselineSurface: oldSurface,
    quorum,
    approvers: existing?.approvers,
    ledger: existing?.ledger,
  });
  // 保留已有账本的记录（重新 lock 不该抹掉审批历史）
  const merged = normalizeLock({ ...lock, ledger: existing?.ledger || lock.ledger });
  merged.quorum = quorum;
  merged.ledger.quorum = quorum;

  const path = args.lock || './mcpimpact.lock.json';
  writeLock(String(path), merged);

  const lines = [];
  lines.push('── 契约锁文件 ' + '─'.repeat(51));
  lines.push(` 文件    ${resolve(String(path))}`);
  lines.push(` server  ${merged.server}`);
  lines.push(` 基线    ${merged.baseline}`);
  lines.push(` 法定人数 ${merged.quorum}`);
  lines.push(` 已有审批 ${merged.ledger.records.length} 条`);
  lines.push('');
  output(lines.join('\n'), args);
  return 0;
}

/**
 * registry —— 查官方 MCP registry。
 */
async function cmdRegistry(args) {
  const ref = args._[1] || args.server;
  if (!ref) throw new UsageError('registry 需要一个 server 标识（如 io.example/payments）');

  if (args.versions) {
    const { name } = parseServerRef(ref);
    const versions = await listVersions(name);
    if (args.format === 'json') {
      output(JSON.stringify({ server: name, versions }, null, 2), args);
      return 0;
    }
    const lines = [];
    lines.push(`── ${name} 的全部版本 ` + '─'.repeat(43));
    for (const v of versions) {
      lines.push(`   ${v.version.padEnd(14)} ${v.isLatest ? '(latest)' : ''} ${v.status || ''} ${v.publishedAt ? v.publishedAt.slice(0, 10) : ''}`);
    }
    lines.push('');
    output(lines.join('\n'), args);
    return 0;
  }

  const entry = await getServer(ref);
  if (args.format === 'json') {
    output(JSON.stringify(entry, null, 2), args);
    return 0;
  }
  const lines = [];
  lines.push('── registry 条目 ' + '─'.repeat(49));
  lines.push(` 名称    ${entry.name}`);
  lines.push(` 版本    ${entry.version}${entry.isLatest ? '（latest）' : ''}`);
  lines.push(` 状态    ${entry.status || '—'}`);
  lines.push(` 发布于  ${entry.publishedAt ? entry.publishedAt.slice(0, 10) : '—'}`);
  if (entry.remotes.length) {
    lines.push(' 远端：');
    for (const r of entry.remotes) lines.push(`   ${r.type}  ${r.url}`);
  }
  lines.push('');
  output(lines.join('\n'), args);
  return 0;
}

/**
 * 退出码判定。--fail-on 控制什么算"有问题"。
 */
function decideExit(result, args) {
  const mode = args['fail-on'] || 'any';
  if (mode === 'none') return 0;
  const s = result.summary;
  if (mode === 'breaking') {
    return s.bySeverity.breaking > 0 ? 1 : 0;
  }
  if (mode === 'silent') {
    return s.byFailureMode.silent > 0 ? 1 : 0;
  }
  if (s.impactingChanges > 0 || s.verificationFailing > 0) return 1;
  return 0;
}

const invokedDirectly = process.argv[1] && process.argv[1].endsWith('cli.mjs');
if (invokedDirectly) {
  // run 现在是 async（registry 子命令要网络），用 .then 而不是 await，
  // 保证 process.exitCode 在退出前一定被赋值。
  run(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (err) => {
      process.stderr.write(`运行失败：${err && err.message ? err.message : err}\n`);
      process.exitCode = 2;
    },
  );
}

export { USAGE };

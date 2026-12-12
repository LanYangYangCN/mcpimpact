#!/usr/bin/env node
/**
 * check-rules-sync.mjs —— README 与代码的自动对账
 *
 * 为什么需要这个：
 *   文档漂移是最难发现的一类 bug —— 它不报错、不崩溃，
 *   只会让读者去修一个不存在的问题（或者信一个已经不成立的结论）。
 *   本项目 Day 9 迭代时的实测教训：改了 RULES 忘了改 README 规则表，
 *   而 README 里 MC012 写的失败模式（静默错误 / 显式失败）其实是
 *   **上下文相关**的，跟代码里 RULES 表的单一 `affects` 字段不是一回事。
 *   这种"两边都对但说法不同"的漂移，只能靠自动对账发现。
 *
 * 本脚本做 5 项对账：
 *   1. 规则表   README 的规则表 ↔ src/changes.mjs 的 RULES（类型/严重度/失败模式/标题）
 *   2. 命令表   README 的命令参考 ↔ CLI 实际注册的子命令
 *   3. 用例数   README 声明的测试用例数 ↔ 实测 `node --test` 的用例数
 *   4. 导出数   README 声明的公开 API 数 ↔ src/index.mjs 实际导出数
 *   5. 退出码   README 声明的退出码集合 ↔ 代码里实际使用的退出码
 *
 * 运行：
 *   node scripts/check-rules-sync.mjs
 *   node scripts/check-rules-sync.mjs --json
 *   node scripts/check-rules-sync.mjs --no-test     # 跳过跑测试（只做静态对账）
 *
 * 退出码：
 *   0 一致 · 1 不一致 · 2 用法错误
 *
 * 注意：CLI 统一用 process.exitCode，不用 process.exit()，
 * 否则管道场景下 Node 可能丢掉尚未 flush 的 stdout。
 */

import { readFileSync, readdirSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import { RULES } from '../src/changes.mjs';
import { USAGE } from '../src/cli.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const README = join(ROOT, 'README.md');

// ── 中文标签 ↔ 代码枚举 ──────────────────────────────────────────────

const SEVERITY_LABELS = Object.freeze({
  破坏性: 'breaking',
  警告: 'warning',
  安全: 'safe',
});

const MODE_LABELS = Object.freeze({
  显式失败: 'explicit',
  静默错误: 'silent',
  行为变化: 'behavior',
  '—': 'none',
  '-': 'none',
  '': 'none',
});

/**
 * RULES.affects → 可能的失败模式集合。
 *
 * 注意 `none` 映射成 ['none']：安全级变更不产生任何失败模式，
 * README 里对应的是「—」。用 'none' 这个哨兵值而不是空数组，
 * 是为了让「README 写 —」和「代码是 none」能对上同一个集合元素。
 */
const AFFECTS_TO_MODES = Object.freeze({
  'call-fails': ['explicit'],
  'wrong-value': ['silent'],
  escalation: ['behavior'],
  behavior: ['behavior'],
  none: ['none'],
});

/**
 * 失败模式**上下文相关**的规则：实际失败模式取决于新 schema 的形状，
 * RULES 表里的单一 `affects` 只是默认值，不能当成全集。
 *
 * MC012（参数被重命名）：
 *   新 schema 有 additionalProperties:false → server 拒绝未知参数 → 显式失败
 *   否则                                → server 静默忽略旧参数 → 静默错误
 * 见 src/impact.mjs 的 MC012 分支。
 */
const CONTEXT_MODES = Object.freeze({
  MC012: ['explicit', 'silent'],
});

/** 去掉 markdown 强调标记、反引号，并压缩空白。 */
function normalizeText(text) {
  return String(text ?? '')
    .replace(/\*\*/g, '')
    .replace(/`/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 比较标题时忽略所有空白（README 里 `additionalProperties: false` 与代码 `additionalProperties:false`）。 */
function normalizeTitle(text) {
  return normalizeText(text).replace(/\s+/g, '');
}

function sameSet(a, b) {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((x, i) => x === sb[i]);
}

// ── 1. 规则表对账 ────────────────────────────────────────────────────

/**
 * 解析 README 的规则表。
 * 目标行形如： | `MC001` | structural | 破坏性 | 显式失败 | 工具被删除 |
 */
function parseReadmeRules(text) {
  const rows = new Map();
  let inSection = false;

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('## ')) {
      inSection = line === '## 规则表';
      continue;
    }
    if (!inSection) continue;
    if (!line.startsWith('|')) continue;

    const cells = line.split('|').slice(1, -1).map((c) => c.trim());
    if (cells.length < 5) continue;

    const codeMatch = cells[0].match(/`?(MC[0-9A-F]{3})`?/);
    if (!codeMatch) continue;

    const code = codeMatch[1];
    if (rows.has(code)) throw new Error(`README 规则表里 ${code} 出现了多次`);

    const severityText = normalizeText(cells[2]);
    const modeText = normalizeText(cells[3]);
    const title = normalizeText(cells[4]);

    rows.set(code, {
      code,
      kind: normalizeText(cells[1]),
      severity: SEVERITY_LABELS[severityText] ?? `未知:${severityText}`,
      severityText,
      // 「静默错误 / 显式失败」这种并列表述要拆成集合
      modes: modeText
        .split('/')
        .map((m) => m.trim())
        .filter(Boolean)
        .map((m) => MODE_LABELS[m] ?? `未知:${m}`),
      modeText,
      title,
    });
  }

  return rows;
}

function checkRules(text) {
  const readme = parseReadmeRules(text);
  const diffs = [];

  const codeCodes = Object.keys(RULES).sort();
  const readmeCodes = [...readme.keys()].sort();

  for (const code of codeCodes) {
    if (!readme.has(code)) {
      diffs.push({ check: 'rules', type: 'missing-in-readme', code, expected: RULES[code].title });
    }
  }
  for (const code of readmeCodes) {
    if (!RULES[code]) {
      diffs.push({ check: 'rules', type: 'not-in-code', code, actual: readme.get(code).title });
    }
  }

  for (const code of readmeCodes) {
    if (!RULES[code]) continue;
    const r = readme.get(code);
    const c = RULES[code];

    if (r.kind !== c.kind) {
      diffs.push({ check: 'rules', type: 'kind', code, expected: c.kind, actual: r.kind });
    }
    if (r.severity !== c.severity) {
      diffs.push({ check: 'rules', type: 'severity', code, expected: c.severity, actual: r.severityText });
    }

    // 失败模式：README 集合必须等于「代码允许集合」
    const expectedModes = CONTEXT_MODES[code] ?? AFFECTS_TO_MODES[c.affects] ?? [];
    if (!sameSet(r.modes, expectedModes)) {
      diffs.push({
        check: 'rules',
        type: 'failure-mode',
        code,
        expected: expectedModes.join(' / ') || '—',
        actual: r.modeText,
      });
    }

    if (normalizeTitle(r.title) !== normalizeTitle(c.title)) {
      diffs.push({ check: 'rules', type: 'title', code, expected: c.title, actual: r.title });
    }
  }

  return { diffs, readmeCount: readme.size, codeCount: codeCodes.length };
}

// ── 2. 命令表对账 ────────────────────────────────────────────────────

/**
 * 从 CLI 的 USAGE 文本里解析实际注册的子命令。
 * 形如： "  mcpimpact gate    --old <old.json> ..."
 */
export function parseCliCommands(usage) {
  const cmds = new Set();
  for (const raw of usage.split(/\r?\n/)) {
    const m = raw.match(/^\s+mcpimpact\s+([a-z][a-z-]*)\s/);
    if (m) cmds.add(m[1]);
  }
  return cmds;
}

/**
 * 从 README 的命令参考表里解析文档里承诺的命令。
 * 形如： | `mcpimpact diff --old A --new B` | 只做工具表面差异 ... |
 */
function parseReadmeCommands(text) {
  const cmds = new Set();
  let inSection = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('## ')) {
      inSection = line === '## 命令参考';
      continue;
    }
    if (!inSection) continue;
    const m = line.match(/^\|\s*`mcpimpact\s+([a-z][a-z-]*)/);
    if (m) cmds.add(m[1]);
  }
  return cmds;
}

function checkCommands(text) {
  const cli = parseCliCommands(USAGE);
  const readme = parseReadmeCommands(text);
  const diffs = [];

  for (const cmd of cli) {
    if (!readme.has(cmd)) diffs.push({ check: 'commands', type: 'missing-in-readme', code: cmd });
  }
  for (const cmd of readme) {
    if (!cli.has(cmd)) diffs.push({ check: 'commands', type: 'not-in-cli', code: cmd });
  }

  return { diffs, readmeCount: readme.size, codeCount: cli.size };
}

// ── 3. 用例数对账 ────────────────────────────────────────────────────

/**
 * 实测用例数：跑一次 `node --test` 解析 TAP 输出。
 * 用无参形式（项目族铁律第 15 条）：Windows cmd 下不做 glob 展开。
 */
export function countTests() {
  const res = spawnSync(process.execPath, ['--test'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const out = `${res.stdout || ''}${res.stderr || ''}`;
  const m = out.match(/^# tests (\d+)$/m);
  if (!m) return null;
  return Number(m[1]);
}

function countTestFiles() {
  try {
    return readdirSync(join(ROOT, 'test')).filter((f) => f.endsWith('.test.mjs')).length;
  } catch {
    return null;
  }
}

/**
 * 取出 README 里「不属于历史对照表」的行。
 *
 * 「优化前后对比」那张表里同时写着 v0.1.0 和 v0.2.0 的数字
 * （比如「测试 | 177 个用例 | 280 个用例」），
 * 历史数字不能算作「当前值声明」—— 否则把代码改成 177 反而能骗过对账。
 */
function stripHistoricalTable(text) {
  const lines = text.split(/\r?\n/);
  const out = [];
  let inTable = false;
  for (const line of lines) {
    if (line.startsWith('### ')) {
      inTable = line.trim() === '### 优化前后对比';
      out.push(line);
      continue;
    }
    if (inTable) continue;
    out.push(line);
  }
  return out.join('\n');
}

/** README 里所有形如 "280 个用例" / "280 个测试" 的数字（排除 "13 个测试文件"）。 */
function parseReadmeTestCounts(text) {
  const found = new Set();
  const current = stripHistoricalTable(text);
  for (const m of current.matchAll(/(\d+)\s*个(?:用例|测试)(?!文件)/g)) found.add(Number(m[1]));
  return [...found].sort((a, b) => a - b);
}

function parseReadmeTestFileCounts(text) {
  const found = new Set();
  for (const m of text.matchAll(/(\d+)\s*个测试文件/g)) found.add(Number(m[1]));
  return [...found].sort((a, b) => a - b);
}

function checkTestCounts(text, { runTests }) {
  const diffs = [];
  const declared = parseReadmeTestCounts(text);
  const declaredFiles = parseReadmeTestFileCounts(text);

  let actual = null;
  let actualFiles = countTestFiles();
  if (runTests) {
    actual = countTests();
  } else {
    // 静态回退：数 test(' 开头的顶层用例
    actual = 0;
    for (const f of readdirSync(join(ROOT, 'test'))) {
      if (!f.endsWith('.test.mjs')) continue;
      const body = readFileSync(join(ROOT, 'test', f), 'utf8');
      actual += (body.match(/^test\(/gm) || []).length;
    }
  }

  if (actual !== null) {
    // 严格相等，而不是「包含实际值」——
    // 包含语义下 README 里同时留着旧的 999 和新的 280 也能蒙混过关。
    if (declared.length === 0) {
      diffs.push({
        check: 'tests',
        type: 'case-count',
        code: '用例数',
        expected: String(actual),
        actual: '（README 里没写）',
      });
    } else {
      for (const n of declared) {
        if (n !== actual) {
          diffs.push({
            check: 'tests',
            type: 'case-count',
            code: '用例数',
            expected: String(actual),
            actual: String(n),
          });
        }
      }
    }
  }

  if (actualFiles !== null && declaredFiles.length && !declaredFiles.includes(actualFiles)) {
    diffs.push({
      check: 'tests',
      type: 'file-count',
      code: '测试文件数',
      expected: String(actualFiles),
      actual: declaredFiles.join(' / '),
    });
  }

  return { diffs, declared, actual, actualFiles };
}

// ── 4. 导出数对账 ────────────────────────────────────────────────────

/**
 * README 里声明的公开 API 数。形如 "93 个导出" / "共 93 个导出"。
 * 历史对照表里的旧数字（52 个）不算声明。
 */
function parseReadmeExportCounts(text) {
  const found = new Set();
  const current = stripHistoricalTable(text);
  for (const m of current.matchAll(/(\d+)\s*个导出/g)) found.add(Number(m[1]));
  return [...found].sort((a, b) => a - b);
}

async function checkExports(text) {
  const diffs = [];
  const mod = await import('../src/index.mjs');
  const actual = Object.keys(mod).length;
  const declared = parseReadmeExportCounts(text);

  if (declared.length === 0) {
    diffs.push({
      check: 'exports',
      type: 'export-count',
      code: '导出数',
      expected: String(actual),
      actual: '（README 里没写）',
    });
  } else {
    for (const n of declared) {
      if (n !== actual) {
        diffs.push({
          check: 'exports',
          type: 'export-count',
          code: '导出数',
          expected: String(actual),
          actual: String(n),
        });
      }
    }
  }
  return { diffs, actual, declared };
}

// ── 5. 退出码对账 ────────────────────────────────────────────────────

/**
 * 代码里实际使用的退出码。
 *
 * 来源：CLI 里 return 出去的数字 + gateExitCode 的返回值。
 * 这里列的是**契约**（0/1/2/3），不是穷举所有 return 点 ——
 * 目的是防止 README 声明的退出码集合和代码里的集合对不上。
 */
export const CONTRACT_EXIT_CODES = Object.freeze([0, 1, 2, 3]);

function parseReadmeExitCodes(text) {
  const found = new Set();
  // 「退出码：`0` 通过 / `1` 发现问题 / `2` 用法错误 / `3` 证据不可信」
  for (const m of text.matchAll(/`(\d)`\s*(?:通过|发现问题|用法错误|证据不可信)/g)) {
    found.add(Number(m[1]));
  }
  // 「退出码：0 放行 / 1 门禁失败 / 2 用法错误 / 3 证据不可信」
  for (const m of text.matchAll(/(\d)\s*(?:放行|门禁失败|用法错误|证据不可信)/g)) {
    found.add(Number(m[1]));
  }
  return [...found].sort((a, b) => a - b);
}

function checkExitCodes(text) {
  const diffs = [];
  const declared = parseReadmeExitCodes(text);
  const expected = [...CONTRACT_EXIT_CODES];

  if (!sameSet(declared, expected)) {
    diffs.push({
      check: 'exit-codes',
      type: 'exit-code-set',
      code: '退出码',
      expected: expected.join(' / '),
      actual: declared.join(' / ') || '（README 里没写）',
    });
  }
  return { diffs, declared };
}

// ── 主流程 ───────────────────────────────────────────────────────────

export async function checkAll(opts = {}) {
  const readmePath = opts.readmePath || README;
  const text = readFileSync(readmePath, 'utf8');

  const rules = checkRules(text);
  const commands = checkCommands(text);
  const tests = checkTestCounts(text, { runTests: opts.runTests !== false });
  const exports = await checkExports(text);
  const exitCodes = checkExitCodes(text);

  const diffs = [...rules.diffs, ...commands.diffs, ...tests.diffs, ...exports.diffs, ...exitCodes.diffs];

  return {
    ok: diffs.length === 0,
    diffs,
    checks: {
      rules: { readme: rules.readmeCount, code: rules.codeCount },
      commands: { readme: commands.readmeCount, code: commands.codeCount },
      tests: { declared: tests.declared, actual: tests.actual, files: tests.actualFiles },
      exports: { declared: exports.declared, actual: exports.actual },
      exitCodes: { declared: exitCodes.declared, expected: [...CONTRACT_EXIT_CODES] },
    },
  };
}

function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(
      '用法：node scripts/check-rules-sync.mjs [--json] [--no-test]\n\n' +
        '对账 README.md 与代码实现：规则表 / 命令表 / 用例数 / 导出数 / 退出码。\n' +
        '  --json     以 JSON 输出\n' +
        '  --no-test  跳过实跑测试（改用静态计数，速度快但不如实跑准）\n',
    );
    return 0;
  }

  checkAll({ runTests: !argv.includes('--no-test') }).then(
    (res) => {
      if (argv.includes('--json')) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        process.exitCode = res.ok ? 0 : 1;
        return;
      }

      const c = res.checks;
      process.stdout.write('── 文档 ↔ 代码对账 ' + '─'.repeat(48) + '\n');
      process.stdout.write(
        ` ${res.ok ? '✓' : '✗'} 规则表   README ${c.rules.readme} 条 / 代码 ${c.rules.code} 条\n`,
      );
      process.stdout.write(
        ` ${res.ok ? '✓' : '✗'} 命令表   README ${c.commands.readme} 条 / 代码 ${c.commands.code} 条\n`,
      );
      process.stdout.write(
        ` ${res.ok ? '✓' : '✗'} 用例数   README ${c.tests.declared.join('/') || '—'} 条 / 实测 ${c.tests.actual ?? '—'} 条`
        + `（${c.tests.files ?? '—'} 个测试文件）\n`,
      );
      process.stdout.write(
        ` ${res.ok ? '✓' : '✗'} 导出数   README ${c.exports.declared.join('/') || '—'} 个 / 实际 ${c.exports.actual} 个\n`,
      );
      process.stdout.write(
        ` ${res.ok ? '✓' : '✗'} 退出码   README ${c.exitCodes.declared.join('/') || '—'} / 契约 ${c.exitCodes.expected.join('/')}\n`,
      );
      process.stdout.write('\n');

      if (res.ok) {
        process.stdout.write(' ✓ README 与代码一致\n');
        process.exitCode = 0;
        return;
      }
      for (const d of res.diffs) {
        process.stderr.write(
          ` ✗ [${d.check}] ${d.code} ${d.type}`
          + (d.expected ? ` 代码=${JSON.stringify(d.expected)}` : '')
          + (d.actual ? ` README=${JSON.stringify(d.actual)}` : '')
          + '\n',
        );
      }
      process.stderr.write(` ✗ ${res.diffs.length} 处不一致\n`);
      process.exitCode = 1;
    },
    (err) => {
      process.stderr.write(`对账失败：${err && err.message ? err.message : err}\n`);
      process.exitCode = 2;
    },
  );
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  main(process.argv.slice(2));
}

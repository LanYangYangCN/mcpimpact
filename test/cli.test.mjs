import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseArgs } from '../src/cli.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, '..', 'src', 'cli.mjs');
const FIXTURES = join(here, '..', 'examples', 'fixtures');

/** 运行 CLI，返回 { code, stdout, stderr }。 */
function runCli(args, opts = {}) {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      ...opts,
    });
    return { code: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      code: err.status === undefined ? 1 : err.status,
      stdout: err.stdout || '',
      stderr: err.stderr || '',
    };
  }
}

const OLD = join(FIXTURES, 'old-surface.json');
const NEW = join(FIXTURES, 'new-surface.json');
const TRACE = join(FIXTURES, 'trace.json');

// ── 参数解析 ───────────────────────────────────────────────────────────

test('parseArgs 解析长选项与取值', () => {
  const a = parseArgs(['impact', '--old', 'a.json', '--new', 'b.json']);
  assert.equal(a._[0], 'impact');
  assert.equal(a.old, 'a.json');
  assert.equal(a.new, 'b.json');
});

test('parseArgs 处理布尔开关与无值选项', () => {
  const a = parseArgs(['--quiet', '--help']);
  assert.equal(a.quiet, true);
  assert.equal(a.help, true);
});

test('parseArgs 位置参数进 _ 数组', () => {
  const a = parseArgs(['rules']);
  assert.deepEqual(a._, ['rules']);
});

// ── diff 子命令 ────────────────────────────────────────────────────────

test('CLI diff 输出表面差异并以 1 退出（有破坏性变更）', () => {
  const r = runCli(['diff', '--old', OLD, '--new', NEW]);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /MC010/);
  assert.match(r.stdout, /汇总/);
});

test('CLI diff --format json 输出可解析 JSON', () => {
  const r = runCli(['diff', '--old', OLD, '--new', NEW, '--format', 'json']);
  const parsed = JSON.parse(r.stdout);
  assert.ok(Array.isArray(parsed.changes));
  assert.ok(parsed.summary.total > 0);
});

test('CLI diff 在无破坏性变更时以 0 退出', () => {
  const r = runCli(['diff', '--old', OLD, '--new', OLD]);
  assert.equal(r.code, 0);
});

test('CLI diff --fail-on none 始终以 0 退出', () => {
  const r = runCli(['diff', '--old', OLD, '--new', NEW, '--fail-on', 'none']);
  assert.equal(r.code, 0);
});

// ── impact 子命令 ──────────────────────────────────────────────────────

test('CLI impact 输出完整报告并以 1 退出', () => {
  const r = runCli(['impact', '--old', OLD, '--new', NEW, '--trace', TRACE]);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /MCP 消费侧影响分析报告/);
  assert.match(r.stdout, /量纲漂移/);
  assert.match(r.stdout, /迁移计划/);
});

test('CLI impact --format json 输出结构化结果', () => {
  const r = runCli(['impact', '--old', OLD, '--new', NEW, '--trace', TRACE, '--format', 'json']);
  const parsed = JSON.parse(r.stdout);
  assert.ok(parsed.impacts.length > 0);
  assert.ok(parsed.summary.impactingChanges > 0);
  assert.ok(parsed.summary.affectedCalls > 0);
});

test('CLI impact --format markdown 输出 Markdown', () => {
  const r = runCli(['impact', '--old', OLD, '--new', NEW, '--trace', TRACE, '--format', 'markdown']);
  assert.match(r.stdout, /^# MCP 消费侧影响分析报告/);
});

test('CLI impact --quiet 不打印报告', () => {
  const r = runCli(['impact', '--old', OLD, '--new', NEW, '--trace', TRACE, '--quiet']);
  assert.equal(r.stdout.trim(), '');
  assert.equal(r.code, 1, '退出码仍反映问题');
});

test('CLI impact --samples 控制样例数量', () => {
  const one = runCli(['impact', '--old', OLD, '--new', NEW, '--trace', TRACE, '--format', 'json', '--samples', '1']);
  const many = runCli(['impact', '--old', OLD, '--new', NEW, '--trace', TRACE, '--format', 'json']);
  const oneParsed = JSON.parse(one.stdout);
  const manyParsed = JSON.parse(many.stdout);
  const withSamples = (p) => p.impacts.filter((i) => i.samples.length > 0);
  assert.ok(withSamples(oneParsed).every((i) => i.samples.length <= 1));
  assert.ok(withSamples(manyParsed).length > 0);
});

test('CLI impact --fail-on silent 只在静默错误时失败', () => {
  const r = runCli(['impact', '--old', OLD, '--new', NEW, '--trace', TRACE, '--fail-on', 'silent', '--quiet']);
  assert.equal(r.code, 1, 'fixture 里有量纲漂移');
});

test('CLI impact --fail-on none 始终以 0 退出', () => {
  const r = runCli(['impact', '--old', OLD, '--new', NEW, '--trace', TRACE, '--fail-on', 'none', '--quiet']);
  assert.equal(r.code, 0);
});

test('CLI impact --out 把结果写入文件', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcpimpact-'));
  const out = join(dir, 'report.txt');
  try {
    const r = runCli(['impact', '--old', OLD, '--new', NEW, '--trace', TRACE, '--out', out]);
    assert.equal(r.code, 1);
    const text = readFileSync(out, 'utf8');
    assert.match(text, /MCP 消费侧影响分析报告/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── plan / verify / rules ──────────────────────────────────────────────

test('CLI plan 输出迁移计划', () => {
  const r = runCli(['plan', '--old', OLD, '--new', NEW, '--trace', TRACE]);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /MCP 消费侧迁移计划/);
  assert.match(r.stdout, /乘以/);
});

test('CLI plan --format json 输出计划数组', () => {
  const r = runCli(['plan', '--old', OLD, '--new', NEW, '--trace', TRACE, '--format', 'json']);
  const parsed = JSON.parse(r.stdout);
  assert.ok(Array.isArray(parsed.plan));
  assert.ok(parsed.plan.length > 0);
});

test('CLI verify 校验历史调用并以 1 退出（有失效调用）', () => {
  const r = runCli(['verify', '--new', NEW, '--trace', TRACE]);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /失败/);
});

test('CLI verify --format json 输出逐条结果', () => {
  const r = runCli(['verify', '--new', NEW, '--trace', TRACE, '--format', 'json']);
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.total, 18);
  assert.ok(parsed.failing > 0);
});

test('CLI rules 列出全部规则', () => {
  const r = runCli(['rules']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /MC001/);
  assert.match(r.stdout, /MC021/);
});

test('CLI rules --format json 输出规则表', () => {
  const r = runCli(['rules', '--format', 'json']);
  const parsed = JSON.parse(r.stdout);
  assert.ok(parsed.MC001);
  assert.ok(parsed.MC021);
  assert.equal(parsed.MC021.kind, 'semantic');
});

// ── 用法错误 ───────────────────────────────────────────────────────────

test('CLI 缺少参数时以 2 退出并给出提示', () => {
  const r = runCli(['impact', '--old', OLD]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /用法错误/);
});

test('CLI 文件不存在时以 2 退出', () => {
  const r = runCli(['diff', '--old', '/no/such/file.json', '--new', NEW]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /读取/);
});

test('CLI JSON 格式错误时以 2 退出', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcpimpact-'));
  const bad = join(dir, 'bad.json');
  try {
    writeFileSync(bad, '{ not json', 'utf8');
    const r = runCli(['diff', '--old', bad, '--new', NEW]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /解析/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI 未知子命令以 2 退出', () => {
  const r = runCli(['nope']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /未知子命令/);
});

test('CLI 无参数时打印帮助并以 2 退出', () => {
  const r = runCli([]);
  assert.equal(r.code, 2);
  assert.match(r.stdout, /用法/);
});

test('CLI --help 以 0 退出', () => {
  const r = runCli(['--help']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /mcpimpact/);
});

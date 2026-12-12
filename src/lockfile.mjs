/**
 * lockfile.mjs —— 契约锁文件（纯叶子模块）
 *
 * 零内部 import。只依赖 node:crypto 与 node:fs。
 *
 * ── 锁文件钉的是什么 ──────────────────────────────────────────────
 *
 * 不是钉「工具列表长什么样」（那是 legion-lock 的做法），而是钉**一次升级的起点**：
 *
 *   baseline —— 升级前的工具表面指纹
 *
 * 因为审批记录里带了 baseline，所以能回答：
 *   「server 又改了一次，你上次那个批准还作数吗？」
 * 答案：不作数。因为这次的升级前表面已经不是当初批准时的那一个了。
 *
 * 这就是「钉变更事件」与「钉工具列表」的本质差别：
 *   钉工具列表 → 只能回答「现在和我批准的快照一样吗」
 *   钉变更事件 → 能回答「你批的那次变更，还覆盖得了现在这次升级吗」
 *
 * ── 文件格式 ──────────────────────────────────────────────────────
 *
 * {
 *   "v": 1,
 *   "server": "io.example/payments",
 *   "baseline": "<surfaceFingerprint>",
 *   "quorum": 2,
 *   "approvers": { "<keyId>": { "publicKeyPem": "...", "label": "张三" } },
 *   "ledger": { "v":1, "id":"...", "quorum":2, "approvers":{...}, "records":[...] }
 * }
 *
 * 锁文件与账本放在同一个文件里（单文件，便于 CI 里只传一个东西）。
 * 也可以只给锁文件不给账本 —— 那时所有变更都是「未批准」。
 */

import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { resolve } from 'node:path';

import { sha256, stableStringify, surfaceFingerprint, chainHead } from './ledger.mjs';

/** 锁文件格式版本 */
export const LOCK_VERSION = 1;

/**
 * 创建一个锁文件。
 *
 * @param {object} opts
 * @param {string} opts.server        server 标识（registry id 或自定义名）
 * @param {object} opts.baselineSurface 升级前的工具表面（normalizeSurface 的输出）
 * @param {number} [opts.quorum]      法定人数
 * @param {object} [opts.approvers]   审批人登记表
 * @param {object} [opts.ledger]      账本
 * @returns {object}
 */
export function createLock(opts = {}) {
  const baseline = opts.baselineSurface
    ? surfaceFingerprint(opts.baselineSurface)
    : String(opts.baseline || '');
  const quorum = Number.isFinite(opts.quorum) ? opts.quorum : 1;
  const approvers = opts.approvers ? { ...opts.approvers } : {};

  const ledger = opts.ledger || {
    v: 1,
    id: String(opts.server || 'default'),
    quorum,
    approvers: { ...approvers },
    records: [],
  };

  return {
    v: LOCK_VERSION,
    server: String(opts.server || 'unknown'),
    baseline,
    quorum,
    approvers,
    // 链头锚点存在账本**外面** —— 哈希链单独查不出尾部截断
    // （删掉末尾几条，前缀仍是合法链），必须有外部锚点才能发现。
    head: chainHead(ledger.records),
    ledger,
  };
}

/**
 * 读取锁文件。
 *
 * @param {string} path
 * @returns {object}
 */
export function readLock(path) {
  const full = resolve(String(path));
  let text;
  try {
    text = readFileSync(full, 'utf8');
  } catch (err) {
    throw new Error(`读取锁文件失败：${full}（${err.message}）`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`解析锁文件 JSON 失败：${full}（${err.message}）`);
  }
  return normalizeLock(parsed);
}

/**
 * 写入锁文件（原子写：先写临时文件再 rename，避免 CI 中断留下半个文件）。
 */
export function writeLock(path, lock) {
  const full = resolve(String(path));
  const tmp = `${full}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(lock, null, 2)}\n`, 'utf8');
  // 用 rename 覆盖：同一文件系统内是原子的
  renameSync(tmp, full);
  return full;
}

/**
 * 规范化锁文件：补齐缺失字段，并让账本的 approvers 与顶层一致。
 */
export function normalizeLock(raw) {
  const lock = raw && typeof raw === 'object' ? { ...raw } : {};
  lock.v = Number.isFinite(lock.v) ? lock.v : LOCK_VERSION;
  lock.server = String(lock.server || 'unknown');
  lock.baseline = String(lock.baseline || '');
  const approvers = lock.approvers && typeof lock.approvers === 'object' ? lock.approvers : {};
  lock.approvers = approvers;
  const quorum = Number.isFinite(lock.quorum) ? lock.quorum : 1;
  lock.quorum = quorum;

  const ledger = lock.ledger && typeof lock.ledger === 'object' ? { ...lock.ledger } : {};
  ledger.v = Number.isFinite(ledger.v) ? ledger.v : 1;
  ledger.id = String(ledger.id || lock.server);
  ledger.quorum = Number.isFinite(ledger.quorum) ? ledger.quorum : quorum;
  ledger.approvers = ledger.approvers && typeof ledger.approvers === 'object'
    ? ledger.approvers
    : { ...approvers };
  ledger.records = Array.isArray(ledger.records) ? ledger.records : [];
  lock.ledger = ledger;

  // 链头锚点：优先用文件里已有的（外部锚定，用于查尾部截断），
  // 没有才按当前记录算。写入时会由 withLedger 刷新。
  if (typeof lock.head !== 'string' || lock.head === '') {
    lock.head = chainHead(lock.ledger.records);
  }

  return lock;
}

/**
 * 锁文件自身的完整性摘要。
 *
 * 用于「锁文件被人改过吗」的粗查 —— 严格校验靠账本的哈希链，
 * 这里只保证锁文件的外层结构没被篡改。
 */
export function lockDigest(lock) {
  return sha256(
    stableStringify({
      v: lock.v,
      server: lock.server,
      baseline: lock.baseline,
      quorum: lock.quorum,
      approvers: Object.keys(lock.approvers || {}).sort(),
      head: chainHead(lock.ledger?.records || []),
    }),
  );
}

/**
 * 基线是否匹配。
 *
 * @param {object} lock 锁文件
 * @param {object} baselineSurface 实际的升级前表面
 * @returns {{matches: boolean, expected: string, actual: string, reason: string}}
 */
export function baselineMatches(lock, baselineSurface) {
  const expected = String(lock?.baseline || '');
  const actual = baselineSurface ? surfaceFingerprint(baselineSurface) : '';
  if (!expected) {
    return {
      matches: false,
      expected,
      actual,
      reason: '锁文件没有记录基线，无法判断当前升级是否就是被批准的那次',
    };
  }
  if (expected === actual) {
    return {
      matches: true,
      expected,
      actual,
      reason: '当前升级的起点与批准时的基线一致',
    };
  }
  return {
    matches: false,
    expected,
    actual,
    reason: '当前升级的起点与批准时的基线不同（server 在批准之后又变过），历史批准不适用于本次升级',
  };
}

/**
 * 把账本写回锁文件（保持两者的 approvers / quorum 一致）。
 */
export function withLedger(lock, ledger) {
  const next = normalizeLock({ ...lock, ledger });
  // 顶层登记的审批人 = 账本登记的审批人（并集），避免「公钥在账本里但不在顶层」
  const merged = { ...(lock.approvers || {}) };
  for (const [id, info] of Object.entries(ledger?.approvers || {})) {
    merged[id] = info;
  }
  next.approvers = merged;
  next.ledger.approvers = { ...merged };
  next.quorum = Number.isFinite(next.ledger.quorum) ? next.ledger.quorum : next.quorum;
  // 刷新链头锚点：追加审批后链头变了，锚点必须跟着变，
  // 否则下次校验会误报「记录被截断」。
  next.head = chainHead(next.ledger.records);
  return next;
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';

import {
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
  keyId,
  inspectPublicKey,
  publicKeyFromPrivate,
  approvedChanges,
  GENESIS_HASH,
} from '../src/ledger.mjs';

/** 生成一对 Ed25519 密钥。 */
function makeKey(label = '') {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    priv: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    pub: publicKey.export({ type: 'spki', format: 'pem' }),
    label,
  };
}

const change = (over = {}) => ({
  code: 'MC010',
  tool: 'create_refund',
  previousTool: null,
  path: 'args.idempotency_key',
  detail: { field: 'idempotency_key', required: true },
  ...over,
});

// ── 变更指纹 ─────────────────────────────────────────────────────────

test('changeFingerprint 是纯函数：同样输入永远同样输出', () => {
  const c = change();
  assert.equal(changeFingerprint(c), changeFingerprint({ ...c }));
});

test('changeFingerprint 区分同规则码的不同参数', () => {
  const a = change({ path: 'args.x', detail: { field: 'x', required: true } });
  const b = change({ path: 'args.y', detail: { field: 'y', required: true } });
  assert.notEqual(changeFingerprint(a), changeFingerprint(b));
});

test('changeFingerprint 区分同参数的不同前后值', () => {
  const a = change({ detail: { before: 1, after: 2 } });
  const b = change({ detail: { before: 1, after: 3 } });
  assert.notEqual(changeFingerprint(a), changeFingerprint(b));
});

test('changeFingerprint 区分不同工具', () => {
  const a = change({ tool: 'a' });
  const b = change({ tool: 'b' });
  assert.notEqual(changeFingerprint(a), changeFingerprint(b));
});

test('changeFingerprint 对非法输入抛错', () => {
  assert.throws(() => changeFingerprint(null), TypeError);
  assert.throws(() => changeFingerprint(undefined), TypeError);
});

test('surfaceFingerprint 只覆盖契约字段，忽略 server 元数据', () => {
  const tools = [{ name: 'a', description: 'd', inputSchema: { type: 'object' } }];
  const s1 = { server: { name: 'x', version: '1' }, tools };
  const s2 = { server: { name: 'y', version: '9' }, tools };
  assert.equal(surfaceFingerprint(s1), surfaceFingerprint(s2));
});

test('surfaceFingerprint 对工具内容变化敏感', () => {
  const a = { tools: [{ name: 'a', description: 'd', inputSchema: { type: 'object' } }] };
  const b = { tools: [{ name: 'a', description: 'CHANGED', inputSchema: { type: 'object' } }] };
  assert.notEqual(surfaceFingerprint(a), surfaceFingerprint(b));
});

test('surfaceFingerprint 与工具顺序无关', () => {
  const mk = (tools) => ({ tools });
  const a = mk([{ name: 'x' }, { name: 'y' }]);
  const b = mk([{ name: 'y' }, { name: 'x' }]);
  assert.equal(surfaceFingerprint(a), surfaceFingerprint(b));
});

// ── 公钥与身份 ───────────────────────────────────────────────────────

test('keyId 对同一把钥匙稳定，对不同钥匙不同', () => {
  const a = makeKey();
  const b = makeKey();
  assert.equal(keyId(a.pub), keyId(a.pub));
  assert.notEqual(keyId(a.pub), keyId(b.pub));
});

test('keyId 对 CRLF 换行不敏感（Windows 上存的 PEM 也能对上）', () => {
  const a = makeKey();
  const crlf = a.pub.replace(/\n/g, '\r\n');
  assert.equal(keyId(crlf), keyId(a.pub));
});

test('inspectPublicKey 接受 Ed25519，拒绝垃圾输入', () => {
  const a = makeKey();
  const ok = inspectPublicKey(a.pub);
  assert.equal(ok.ok, true);
  assert.equal(ok.id, keyId(a.pub));
  const bad = inspectPublicKey('not a pem');
  assert.equal(bad.ok, false);
  assert.ok(bad.error);
});

test('inspectPublicKey 拒绝非 Ed25519 公钥', () => {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  const res = inspectPublicKey(pem);
  assert.equal(res.ok, false);
  assert.match(res.error, /ed25519/);
});

test('publicKeyFromPrivate 能推出对应公钥', () => {
  const a = makeKey();
  assert.equal(keyId(publicKeyFromPrivate(a.priv)), keyId(a.pub));
});

test('publicKeyFromPrivate 拒绝非 Ed25519 私钥', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  assert.throws(() => publicKeyFromPrivate(pem), TypeError);
});

// ── 签名 ─────────────────────────────────────────────────────────────

test('Ed25519 签名可验签', () => {
  const a = makeKey();
  const payload = approvalPayload('fp', 'base', 'ledger');
  const sig = signApproval(a.priv, payload);
  assert.equal(verifyApproval(a.pub, payload, sig), true);
});

test('签名是确定性的（重签得到同样的字节）', () => {
  const a = makeKey();
  const payload = approvalPayload('fp', 'base', 'ledger');
  assert.equal(signApproval(a.priv, payload), signApproval(a.priv, payload));
});

test('换一把钥匙验签失败', () => {
  const a = makeKey();
  const b = makeKey();
  const payload = approvalPayload('fp', 'base', 'ledger');
  assert.equal(verifyApproval(b.pub, payload, signApproval(a.priv, payload)), false);
});

test('改负载任一字段验签失败', () => {
  const a = makeKey();
  const payload = approvalPayload('fp', 'base', 'ledger');
  const sig = signApproval(a.priv, payload);
  assert.equal(verifyApproval(a.pub, approvalPayload('fp2', 'base', 'ledger'), sig), false);
  assert.equal(verifyApproval(a.pub, approvalPayload('fp', 'base2', 'ledger'), sig), false);
  assert.equal(verifyApproval(a.pub, approvalPayload('fp', 'base', 'ledger2'), sig), false);
});

test('签名负载不含时间戳与备注（保证重签幂等）', () => {
  const payload = approvalPayload('fp', 'base', 'ledger');
  assert.equal('at' in payload, false);
  assert.equal('note' in payload, false);
  assert.equal('approver' in payload, false);
  assert.equal(payload.change, 'fp');
  assert.equal(payload.baseline, 'base');
});

test('验签对垃圾签名返回 false 而不是抛错', () => {
  const a = makeKey();
  const payload = approvalPayload('fp', 'base', 'ledger');
  assert.equal(verifyApproval(a.pub, payload, 'garbage'), false);
  assert.equal(verifyApproval(a.pub, payload, ''), false);
  assert.equal(verifyApproval('bad pem', payload, 'x'), false);
});

// ── 审批记录与账本 ───────────────────────────────────────────────────

test('createApproval 产出可验签的记录', () => {
  const a = makeKey();
  const fp = changeFingerprint(change());
  const rec = createApproval({ privateKeyPem: a.priv, changeFp: fp, baselineFp: 'BASE', ledgerId: 'L' });
  assert.equal(rec.change, fp);
  assert.equal(rec.baseline, 'BASE');
  assert.equal(rec.approver, keyId(a.pub));
  assert.equal(rec.prevHash, GENESIS_HASH);
  const payload = approvalPayload(rec.change, rec.baseline, rec.ledger);
  assert.equal(verifyApproval(a.pub, payload, rec.signature), true);
});

test('createApproval 对缺参数抛错', () => {
  const a = makeKey();
  assert.throws(() => createApproval({ privateKeyPem: a.priv, baselineFp: 'B' }), TypeError);
  assert.throws(() => createApproval({ changeFp: 'x' }), TypeError);
});

test('appendApproval 把记录接上哈希链', () => {
  const a = makeKey();
  const fp = changeFingerprint(change());
  let ledger = createLedger({ id: 'L', approvers: { [keyId(a.pub)]: { publicKeyPem: a.pub } } });
  assert.equal(chainHead(ledger.records), GENESIS_HASH);

  ledger = appendApproval(ledger, createApproval({ privateKeyPem: a.priv, changeFp: fp, baselineFp: 'B', ledgerId: 'L' }));
  assert.equal(ledger.records.length, 1);
  assert.equal(ledger.records[0].prevHash, GENESIS_HASH);

  const fp2 = changeFingerprint(change({ tool: 'other' }));
  ledger = appendApproval(ledger, createApproval({ privateKeyPem: a.priv, changeFp: fp2, baselineFp: 'B', ledgerId: 'L' }));
  assert.equal(ledger.records[1].prevHash, chainHead([ledger.records[0]]));
});

test('appendApproval 不修改原账本（不可变风格）', () => {
  const a = makeKey();
  const ledger = createLedger({ id: 'L' });
  const next = appendApproval(ledger, createApproval({ privateKeyPem: a.priv, changeFp: 'x', baselineFp: 'B', ledgerId: 'L' }));
  assert.equal(ledger.records.length, 0);
  assert.equal(next.records.length, 1);
});

// ── 账本校验 ─────────────────────────────────────────────────────────

test('verifyLedger 对完整账本报可信', () => {
  const a = makeKey();
  const fp = changeFingerprint(change());
  let ledger = createLedger({ id: 'L', approvers: { [keyId(a.pub)]: { publicKeyPem: a.pub } } });
  ledger = appendApproval(ledger, createApproval({ privateKeyPem: a.priv, changeFp: fp, baselineFp: 'B', ledgerId: 'L' }));
  const check = verifyLedger(ledger);
  assert.equal(check.trustworthy, true);
  assert.equal(check.validRecords, 1);
  assert.deepEqual(check.issues, []);
});

test('verifyLedger 检出链被改（删掉中间一条）', () => {
  const a = makeKey();
  let ledger = createLedger({ id: 'L', approvers: { [keyId(a.pub)]: { publicKeyPem: a.pub } } });
  for (const tool of ['a', 'b', 'c']) {
    const fp = changeFingerprint(change({ tool }));
    ledger = appendApproval(ledger, createApproval({ privateKeyPem: a.priv, changeFp: fp, baselineFp: 'B', ledgerId: 'L' }));
  }
  const tampered = { ...ledger, records: [ledger.records[0], ledger.records[2]] };
  const check = verifyLedger(tampered);
  assert.equal(check.trustworthy, false);
  assert.equal(check.chainOk, false);
  assert.ok(check.issues.length > 0);
});

test('verifyLedger 检出签名被篡改', () => {
  const a = makeKey();
  const fp = changeFingerprint(change());
  let ledger = createLedger({ id: 'L', approvers: { [keyId(a.pub)]: { publicKeyPem: a.pub } } });
  ledger = appendApproval(ledger, createApproval({ privateKeyPem: a.priv, changeFp: fp, baselineFp: 'B', ledgerId: 'L' }));
  const tampered = {
    ...ledger,
    records: [{ ...ledger.records[0], signature: Buffer.alloc(64, 7).toString('base64') }],
  };
  const check = verifyLedger(tampered);
  assert.equal(check.trustworthy, false);
  assert.equal(check.signaturesOk, false);
});

test('verifyLedger 检出审批人不在登记表里', () => {
  const a = makeKey();
  const fp = changeFingerprint(change());
  let ledger = createLedger({ id: 'L', approvers: {} });
  ledger = appendApproval(ledger, createApproval({ privateKeyPem: a.priv, changeFp: fp, baselineFp: 'B', ledgerId: 'L' }));
  const check = verifyLedger(ledger);
  assert.equal(check.trustworthy, false);
  assert.equal(check.validRecords, 0);
});

test('verifyLedger 对非法结构不崩', () => {
  const check = verifyLedger(null);
  assert.equal(check.trustworthy, false);
  assert.ok(check.issues.length > 0);
});

test('verifyLedger 对空账本报可信', () => {
  const check = verifyLedger(createLedger({ id: 'L' }));
  assert.equal(check.trustworthy, true);
  assert.equal(check.validRecords, 0);
});

test('verifyLedger 靠链头锚点查出尾部截断', () => {
  const a = makeKey();
  let ledger = createLedger({ id: 'L', approvers: { [keyId(a.pub)]: { publicKeyPem: a.pub } } });
  for (const tool of ['a', 'b', 'c']) {
    const fp = changeFingerprint(change({ tool }));
    ledger = appendApproval(ledger, createApproval({ privateKeyPem: a.priv, changeFp: fp, baselineFp: 'B', ledgerId: 'L' }));
  }
  const head = chainHead(ledger.records);

  // 截掉末尾一条 —— 剩下的前缀本身仍是合法链，只有锚点能发现
  const truncated = { ...ledger, records: ledger.records.slice(0, 2) };
  assert.equal(verifyLedger(truncated).trustworthy, true, '没有锚点时尾部截断查不出来（这是哈希链的固有性质）');
  const withAnchor = verifyLedger(truncated, head);
  assert.equal(withAnchor.trustworthy, false);
  assert.match(withAnchor.issues.join(' '), /链头/);
});

test('verifyLedger 链头锚点正确时不影响结论', () => {
  const a = makeKey();
  let ledger = createLedger({ id: 'L', approvers: { [keyId(a.pub)]: { publicKeyPem: a.pub } } });
  ledger = appendApproval(ledger, createApproval({ privateKeyPem: a.priv, changeFp: 'fp', baselineFp: 'B', ledgerId: 'L' }));
  const head = chainHead(ledger.records);
  assert.equal(verifyLedger(ledger, head).trustworthy, true);
});

// ── 审批状态 ─────────────────────────────────────────────────────────

test('approvalStatus：无记录 → UNAPPROVED', () => {
  const st = approvalStatus(createLedger({ id: 'L' }), 'fp', 'BASE', 1);
  assert.equal(st.status, 'UNAPPROVED');
  assert.equal(st.approvals, 0);
});

test('approvalStatus：票数不足 → QUORUM_MISSING', () => {
  const a = makeKey();
  const b = makeKey();
  let ledger = createLedger({
    id: 'L', quorum: 2,
    approvers: { [keyId(a.pub)]: { publicKeyPem: a.pub }, [keyId(b.pub)]: { publicKeyPem: b.pub } },
  });
  ledger = appendApproval(ledger, createApproval({ privateKeyPem: a.priv, changeFp: 'fp', baselineFp: 'BASE', ledgerId: 'L' }));
  const st = approvalStatus(ledger, 'fp', 'BASE', 2);
  assert.equal(st.status, 'QUORUM_MISSING');
  assert.equal(st.approvals, 1);
  assert.equal(st.need, 2);
});

test('approvalStatus：票数够了 → APPROVED', () => {
  const a = makeKey();
  const b = makeKey();
  let ledger = createLedger({
    id: 'L', quorum: 2,
    approvers: { [keyId(a.pub)]: { publicKeyPem: a.pub }, [keyId(b.pub)]: { publicKeyPem: b.pub } },
  });
  ledger = appendApproval(ledger, createApproval({ privateKeyPem: a.priv, changeFp: 'fp', baselineFp: 'BASE', ledgerId: 'L' }));
  ledger = appendApproval(ledger, createApproval({ privateKeyPem: b.priv, changeFp: 'fp', baselineFp: 'BASE', ledgerId: 'L' }));
  const st = approvalStatus(ledger, 'fp', 'BASE', 2);
  assert.equal(st.status, 'APPROVED');
  assert.equal(st.approvals, 2);
  assert.deepEqual(st.approvers.slice().sort(), [keyId(a.pub), keyId(b.pub)].sort());
});

test('approvalStatus：同一把钥匙重复签只算一票', () => {
  const a = makeKey();
  let ledger = createLedger({ id: 'L', quorum: 2, approvers: { [keyId(a.pub)]: { publicKeyPem: a.pub } } });
  const fp = changeFingerprint(change());
  ledger = appendApproval(ledger, createApproval({ privateKeyPem: a.priv, changeFp: fp, baselineFp: 'BASE', ledgerId: 'L' }));
  ledger = appendApproval(ledger, createApproval({ privateKeyPem: a.priv, changeFp: fp, baselineFp: 'BASE', ledgerId: 'L' }));
  const st = approvalStatus(ledger, fp, 'BASE', 2);
  assert.equal(st.status, 'QUORUM_MISSING');
  assert.equal(st.approvals, 1);
});

test('approvalStatus：基线变了 → STALE（旧批准不再适用）', () => {
  const a = makeKey();
  const fp = changeFingerprint(change());
  let ledger = createLedger({ id: 'L', quorum: 1, approvers: { [keyId(a.pub)]: { publicKeyPem: a.pub } } });
  ledger = appendApproval(ledger, createApproval({ privateKeyPem: a.priv, changeFp: fp, baselineFp: 'OLD_BASE', ledgerId: 'L' }));
  const st = approvalStatus(ledger, fp, 'NEW_BASE', 1);
  assert.equal(st.status, 'STALE');
  assert.equal(st.approvals, 0);
  assert.equal(st.stale, 1);
  assert.match(st.reason, /又改了一次|基线/);
});

test('approvalStatus：签名坏了的不算票', () => {
  const a = makeKey();
  const fp = changeFingerprint(change());
  let ledger = createLedger({ id: 'L', quorum: 1, approvers: { [keyId(a.pub)]: { publicKeyPem: a.pub } } });
  ledger = appendApproval(ledger, createApproval({ privateKeyPem: a.priv, changeFp: fp, baselineFp: 'BASE', ledgerId: 'L' }));
  const tampered = {
    ...ledger,
    records: [{ ...ledger.records[0], signature: Buffer.alloc(64, 1).toString('base64') }],
  };
  const st = approvalStatus(tampered, fp, 'BASE', 1);
  assert.notEqual(st.status, 'APPROVED');
});

test('approvedChanges 列出被批过的指纹', () => {
  const a = makeKey();
  let ledger = createLedger({ id: 'L', approvers: { [keyId(a.pub)]: { publicKeyPem: a.pub } } });
  ledger = appendApproval(ledger, createApproval({ privateKeyPem: a.priv, changeFp: 'fp1', baselineFp: 'B', ledgerId: 'L' }));
  ledger = appendApproval(ledger, createApproval({ privateKeyPem: a.priv, changeFp: 'fp2', baselineFp: 'B', ledgerId: 'L' }));
  const set = approvedChanges(ledger);
  assert.equal(set.size, 2);
  assert.ok(set.has('fp1'));
});

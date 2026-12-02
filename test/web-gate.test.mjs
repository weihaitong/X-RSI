// HMAC 人工门：签发/验签（op|runId|payloadHash|expiresAt 自包含 token）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { issueGate, verifyGate } from '../src/web/gate.ts';

const secret = randomBytes(32);
const base = { op: 'approve', runId: 'r1', payloadHash: 'abc123', secret, ttlMs: 60_000, now: 1_700_000_000_000 };

test('issue/verify round-trip ok', () => {
  const token = issueGate(base);
  assert.equal(verifyGate(token, base).ok, true);
});

test('payloadHash / runId / op mismatch all rejected', () => {
  const token = issueGate(base);
  assert.equal(verifyGate(token, { ...base, payloadHash: 'other' }).ok, false);
  assert.equal(verifyGate(token, { ...base, payloadHash: 'other' }).reason, 'mismatch');
  assert.equal(verifyGate(token, { ...base, runId: 'r2' }).reason, 'mismatch');
  assert.equal(verifyGate(token, { ...base, op: 'run' }).reason, 'mismatch');
});

test('tampered signature → bad-signature', () => {
  const token = issueGate(base);
  const tampered = token.slice(0, -2) + (token.endsWith('aa') ? 'bb' : 'aa');
  assert.equal(verifyGate(tampered, base).ok, false);
  assert.equal(verifyGate(tampered, base).reason, 'bad-signature');
});

test('expired → expired', () => {
  const token = issueGate(base);
  assert.equal(verifyGate(token, { ...base, now: base.now + 60_001 }).ok, false);
  assert.equal(verifyGate(token, { ...base, now: base.now + 60_001 }).reason, 'expired');
});

test('wrong secret → bad-signature', () => {
  const token = issueGate(base);
  assert.equal(verifyGate(token, { ...base, secret: randomBytes(32) }).reason, 'bad-signature');
});

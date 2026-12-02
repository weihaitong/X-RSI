// HMAC 人工门：变更操作（approve/run/resume）必须携带由浏览器端点签发的短期 token。
// 模型侧（Pi 工具）拿不到 secret、无法自行签发——对齐参考实现的 human-gate 模式。

import { createHmac, timingSafeEqual } from 'node:crypto';

export type GateOp = 'approve' | 'run' | 'resume';

export type GateIssueOpts = {
  op: GateOp;
  runId: string;
  payloadHash: string;
  secret: Buffer;
  ttlMs: number;
  now: number;
};

export type GateVerifyOpts = GateIssueOpts;

export type GateVerifyResult = { ok: true } | { ok: false; reason: 'bad-signature' | 'expired' | 'mismatch' };

function sign(secret: Buffer, msg: string): string {
  return createHmac('sha256', secret).update(msg).digest('base64url');
}

/** 自包含 token：`op.runId.payloadHash.expiresAt.signature`。 */
export function issueGate(opts: GateIssueOpts): string {
  const expiresAt = opts.now + opts.ttlMs;
  const payload = `${opts.op}.${opts.runId}.${opts.payloadHash}.${expiresAt}`;
  return `${payload}.${sign(opts.secret, payload)}`;
}

export function verifyGate(token: string, opts: GateVerifyOpts): GateVerifyResult {
  const parts = token.split('.');
  if (parts.length !== 5) return { ok: false, reason: 'bad-signature' };
  const [op, runId, payloadHash, expiresAtText, sig] = parts;
  const payload = `${op}.${runId}.${payloadHash}.${expiresAtText}`;
  const expected = sign(opts.secret, payload);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: 'bad-signature' };
  const expiresAt = Number(expiresAtText);
  if (!Number.isFinite(expiresAt) || opts.now >= expiresAt) return { ok: false, reason: 'expired' };
  if (op !== opts.op || runId !== opts.runId || payloadHash !== opts.payloadHash) return { ok: false, reason: 'mismatch' };
  return { ok: true };
}

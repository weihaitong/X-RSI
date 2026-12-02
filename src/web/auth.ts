// 鉴权：启动 token（登录凭据）+ 签名会话 cookie + Origin/Host/CSRF 校验。
// 三个秘密（token/cookieKey/gateKey）每次启动随机生成；无配置 token 时由 launch 层
// 生成随机 token 并打印（对齐参考实现的 BootCapabilityToken 模式），loopback 也不留免登录分支。

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export type BootSecrets = {
  /** 用户登录用的明文 token。 */
  token: string;
  /** 会话 cookie 的 HMAC 签名密钥（32B）。 */
  cookieKey: Buffer;
  /** 人工门 gate token 的 HMAC 签名密钥（32B，见 gate.ts）。 */
  gateKey: Buffer;
};

export function newBootSecrets(): BootSecrets {
  const alpha = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  let token = '';
  for (let i = 0; i < 32; i += 1) token += alpha[Math.floor(Math.random() * alpha.length)];
  return { token, cookieKey: randomBytes(32), gateKey: randomBytes(32) };
}

export function verifyBootToken(secrets: BootSecrets, candidate: string): boolean {
  if (!candidate || candidate.length !== secrets.token.length) return false;
  const a = Buffer.from(secrets.token);
  const b = Buffer.from(candidate);
  return a.length === b.length && timingSafeEqual(a, b);
}

function sign(cookieKey: Buffer, msg: string): string {
  return createHmac('sha256', cookieKey).update(msg).digest('base64url');
}

/** 会话 cookie 值：`user.expiresAt.signature`（HMAC-SHA256 over `user.expiresAt`）。 */
export function issueSessionCookie(cookieKey: Buffer, user: string, ttlMs: number): { value: string; expiresAt: number } {
  const expiresAt = Date.now() + ttlMs;
  const payload = `${user}.${expiresAt}`;
  return { value: `${payload}.${sign(cookieKey, payload)}`, expiresAt };
}

export function verifySessionCookie(cookieKey: Buffer, value: string | undefined, now: number): string | null {
  if (!value) return null;
  const parts = value.split('.');
  if (parts.length !== 3) return null;
  const [user, expiresAtText, sig] = parts;
  const expiresAt = Number(expiresAtText);
  if (!Number.isFinite(expiresAt) || now >= expiresAt) return null;
  const expected = sign(cookieKey, `${user}.${expiresAtText}`);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  return user;
}

/** Host 必须与 baseOrigin 一致；Origin 头存在时必须同源。 */
export function checkOrigin(req: { headers: Record<string, string | string[] | undefined> }, baseOrigin: string): boolean {
  const host = req.headers.host;
  if (typeof host !== 'string' || host !== baseOrigin) return false;
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  return origin === `http://${baseOrigin}` || origin === `https://${baseOrigin}`;
}

/** 变更请求必须带 CSRF 头。 */
export function requireCsrf(req: { headers: Record<string, string | string[] | undefined> }): boolean {
  return req.headers['x-requested-with'] === 'ersi-web';
}

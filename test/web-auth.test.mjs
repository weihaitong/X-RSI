// 鉴权：启动 token + 签名会话 cookie + Origin/Host/CSRF 校验。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newBootSecrets, issueSessionCookie, verifySessionCookie, checkOrigin, requireCsrf, verifyBootToken } from '../src/web/auth.ts';

test('newBootSecrets issues three distinct 32-byte secrets', () => {
  const s1 = newBootSecrets();
  const s2 = newBootSecrets();
  assert.equal(typeof s1.token, 'string');
  assert.ok(s1.token.length >= 32);
  assert.ok(s1.cookieKey.length === 32);
  assert.ok(s1.gateKey.length === 32);
  assert.notEqual(s1.token, s2.token);
  assert.ok(!s1.token.includes('base64'), 'token is plain, not encoded');
});

test('session cookie: issue/verify round-trip, tamper and expiry rejected', () => {
  const { cookieKey } = newBootSecrets();
  const { value, expiresAt } = issueSessionCookie(cookieKey, 'admin', 60_000);
  assert.equal(verifySessionCookie(cookieKey, value, Date.now()), 'admin');
  assert.equal(verifySessionCookie(cookieKey, value, expiresAt + 1), null, 'expired rejected');
  const tampered = value.slice(0, -2) + (value.endsWith('aa') ? 'bb' : 'aa');
  assert.equal(verifySessionCookie(cookieKey, tampered, Date.now()), null, 'tampered rejected');
  assert.equal(verifySessionCookie(cookieKey, undefined, Date.now()), null, 'missing cookie → null');
  const other = newBootSecrets();
  assert.equal(verifySessionCookie(other.cookieKey, value, Date.now()), null, 'wrong key rejected');
});

test('verifyBootToken: correct passes, wrong/empty rejected', () => {
  const s = newBootSecrets();
  assert.ok(verifyBootToken(s, s.token));
  assert.ok(!verifyBootToken(s, 'nope'));
  assert.ok(!verifyBootToken(s, ''));
});

test('checkOrigin: origin absent ok; origin must match request host (proxy passthrough works)', () => {
  const req = (headers) => ({ headers });
  assert.ok(checkOrigin(req({ host: '127.0.0.1:8899' })));
  assert.ok(checkOrigin(req({ host: '127.0.0.1:8899', origin: 'http://127.0.0.1:8899' })));
  // 反代场景：绑定 0.0.0.0，Host 被反代改写为公网域名 → 同源校验必须通过
  assert.ok(checkOrigin(req({ host: 'ersi.example.com', origin: 'https://ersi.example.com' })));
  assert.ok(checkOrigin(req({ host: 'localhost:8899', origin: 'http://localhost:8899' })));
  assert.ok(!checkOrigin(req({ host: 'ersi.example.com', origin: 'http://evil.example' })));
  assert.ok(!checkOrigin(req({ origin: 'http://x.example' })));
});

test('requireCsrf: mutation requests must carry X-Requested-With: ersi-web', () => {
  assert.ok(requireCsrf({ headers: { 'x-requested-with': 'ersi-web' } }));
  assert.ok(!requireCsrf({ headers: {} }));
  assert.ok(!requireCsrf({ headers: { 'x-requested-with': 'other' } }));
});

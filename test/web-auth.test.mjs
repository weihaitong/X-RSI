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

test('checkOrigin: host must match; origin absent ok, same-origin ok, cross-origin rejected', () => {
  const base = '127.0.0.1:8899';
  const req = (headers) => ({ headers });
  assert.ok(checkOrigin(req({ host: base }), base));
  assert.ok(checkOrigin(req({ host: base, origin: `http://${base}` }), base));
  assert.ok(!checkOrigin(req({ host: 'evil.example:8899' }), base));
  assert.ok(!checkOrigin(req({ host: base, origin: 'http://evil.example' }), base));
});

test('requireCsrf: mutation requests must carry X-Requested-With: ersi-web', () => {
  assert.ok(requireCsrf({ headers: { 'x-requested-with': 'ersi-web' } }));
  assert.ok(!requireCsrf({ headers: {} }));
  assert.ok(!requireCsrf({ headers: { 'x-requested-with': 'other' } }));
});

// ersi web 启动：非 loopback 无 token 拒绝、boot token、端口冲突、优雅停机。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repoRoot = resolve(import.meta.dirname, '..');
const bin = join(repoRoot, 'bin', 'ersi');
const nodeDir = dirnameOf(process.execPath);

function dirnameOf(p) {
  return p.replace(/[/\\][^/\\]*$/, '');
}

function tmpStateRoot() {
  return mkdtempSync(join(tmpdir(), 'ersi-launch-'));
}

function spawnWeb(args, { waitMs = 8000 } = {}) {
  const child = spawn(bin, ['web', ...args], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${nodeDir}:/usr/bin:/bin` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const log = { stdout: '', stderr: '' };
  child.stdout.on('data', (d) => {
    log.stdout += d;
  });
  child.stderr.on('data', (d) => {
    log.stderr += d;
  });
  return { child, log, wait() {
    return new Promise((res) => {
      const t = setInterval(() => {
        if (log.stdout.includes('web console:') || child.exitCode !== null) {
          clearInterval(t);
          res();
        }
      }, 50);
      setTimeout(() => {
        clearInterval(t);
        res();
      }, waitMs);
    });
  } };
}

test('non-loopback without token → exit 2 with reason', () => {
  const r = spawnSync(bin, ['web', '--host', '0.0.0.0', '--state-root', tmpStateRoot()], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${nodeDir}:/usr/bin:/bin` },
  });
  assert.equal(r.status, 2);
  assert.ok(r.stderr.includes('token'), 'reason mentions token');
});

test('configured token: server starts and login accepts it', async () => {
  const root = tmpStateRoot();
  const w = spawnWeb(['--port', '0', '--token', 'secret-t1', '--state-root', root]);
  await w.wait();
  assert.ok(w.log.stdout.includes('web console: http://'), w.log.stderr);
  const url = /web console: (http:\/\/[^\s]+)/.exec(w.log.stdout)[1];
  const res = await fetch(`${url}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'secret-t1' }) });
  assert.equal(res.status, 200);
  w.child.kill('SIGTERM');
  await new Promise((r) => w.child.on('exit', r));
});

test('no token on loopback: random boot token printed and usable', async () => {
  const root = tmpStateRoot();
  const w = spawnWeb(['--port', '0', '--state-root', root]);
  await w.wait();
  const url = /web console: (http:\/\/[^\s]+)/.exec(w.log.stdout)[1];
  const boot = /boot token: (\S+)/.exec(w.log.stdout)[1];
  assert.ok(boot.length >= 32);
  const res = await fetch(`${url}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: boot }) });
  assert.equal(res.status, 200);
  const bad = await fetch(`${url}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'wrong' }) });
  assert.equal(bad.status, 401);
  w.child.kill('SIGTERM');
  await new Promise((r) => w.child.on('exit', r));
});

test('port already in use → non-zero exit', async () => {
  const blocker = createServer();
  await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
  const busyPort = blocker.address().port;
  const r = spawnSync(bin, ['web', '--port', String(busyPort), '--token', 'x', '--state-root', tmpStateRoot()], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${nodeDir}:/usr/bin:/bin` },
  });
  assert.notEqual(r.status, 0);
  await new Promise((r) => blocker.close(r));
});

test('SIGTERM → graceful exit 0', async () => {
  const w = spawnWeb(['--port', '0', '--token', 't2', '--state-root', tmpStateRoot()]);
  await w.wait();
  assert.ok(w.log.stdout.includes('web console:'));
  w.child.kill('SIGTERM');
  const code = await new Promise((r) => w.child.on('exit', r));
  assert.equal(code, 0);
});

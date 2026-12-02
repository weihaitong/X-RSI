// ersi web 启动：非 loopback 无 token 拒绝、boot token、端口冲突、优雅停机。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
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
    env: { ...process.env, ERSI_LLM_RSI: resolve(import.meta.dirname, 'fixtures/fake-llm-rsi'), PATH: `${nodeDir}:/usr/bin:/bin` },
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

test('default port is 8376 when --port omitted', async () => {
  // 不实际绑定默认端口（可能与正在运行的实例冲突）：钉住常量与帮助文案
  const { DEFAULT_WEB_PORT } = await import('../src/web/launch.ts');
  assert.equal(DEFAULT_WEB_PORT, 8376);
  const help = spawnSync(bin, ['web', '--help'], { encoding: 'utf8', env: { ...process.env, PATH: `${nodeDir}:/usr/bin:/bin` } });
  assert.ok(help.stdout.includes('--port 8376'), 'help text names the default');
});

test('dreamgrad bin launches the web console', async () => {
  const dreamgradBin = join(repoRoot, 'bin', 'dreamgrad');
  const child = spawn(dreamgradBin, ['web', '--port', '0', '--token', 't-dg', '--state-root', tmpStateRoot()], {
    encoding: 'utf8',
    env: { ...process.env, ERSI_LLM_RSI: resolve(import.meta.dirname, 'fixtures/fake-llm-rsi'), PATH: `${nodeDir}:/usr/bin:/bin` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => {
    out += d;
  });
  await new Promise((r) => {
    const t = setInterval(() => {
      if (out.includes('web console:') || child.exitCode !== null) {
        clearInterval(t);
        r();
      }
    }, 50);
    setTimeout(() => {
      clearInterval(t);
      r();
    }, 8000);
  });
  assert.ok(out.includes('web console: http://'), out);
  child.kill('SIGTERM');
  await new Promise((r) => child.on('exit', r));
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

test('SIGTERM with open job SSE connection → still exits 0', async () => {
  // 有活跃长连接（jobs SSE 持续轮询）时，停机也必须完成（closeAllConnections + 兜底）
  const fakeLlm = resolve(import.meta.dirname, 'fixtures/fake-llm-rsi');
  const runId = '20261202-050000-launch';
  const runDir = join(fakeLlm, 'experiments', runId);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, 'plan.json'), '{}');
  writeFileSync(
    join(runDir, 'state.json'),
    JSON.stringify({ runId, phase: 'running', round: 1, step: 'apply', queue: [], winsInARow: {}, pendingConfirm: null, rounds: [], paused: null }),
  );
  const w = spawnWeb(['--port', '0', '--token', 't3', '--state-root', tmpStateRoot()]);
  await w.wait();
  const url = /web console: (http:\/\/[^\s]+)/.exec(w.log.stdout)[1];
  const login = await fetch(`${url}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 't3' }) });
  const cookie = login.headers.getSetCookie().find((s) => s.startsWith('ersi_session=')).split(';')[0];
  // 打开 job SSE（running → 保持长连）
  const sse = await fetch(`${url}/api/ops/jobs/${runId}/events`, { headers: { cookie } });
  const reader = sse.body.getReader();
  await reader.read(); // 收一帧，确认连接建立
  w.child.kill('SIGTERM');
  const code = await new Promise((r) => {
    const t = setTimeout(() => {
      w.child.kill('SIGKILL');
      r(124);
    }, 8000);
    w.child.on('exit', (c) => {
      clearTimeout(t);
      r(c);
    });
  });
  assert.equal(code, 0, 'exits 0 despite open SSE');
});

// 全局操作锁 + job 管理：detached spawn CLI、日志尾随、重挂。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { acquireOpLock, releaseOpLock, startJob, tailJobLog, reattachJobs, jobPhase } from '../src/web/jobs.ts';
import { loadWebIndex } from '../src/web/webstate.ts';

const repoRoot = resolve(import.meta.dirname, '..');

function tmpRoot() {
  return mkdtempSync(join(tmpdir(), 'ersi-jobs-'));
}

function fakeLlmRsi() {
  const fake = mkdtempSync(join(tmpdir(), 'ersi-fakellm-'));
  mkdirSync(join(fake, 'experiments'), { recursive: true });
  return fake;
}

/** 确定性「已死」pid：短命进程退出后的 pid。 */
function deadPid() {
  return new Promise((res) => {
    const c = spawn('sleep', ['0.05']);
    c.on('exit', () => res(c.pid));
  });
}

function fakeSpawn(log, pid) {
  return (cmd, args, opts) => {
    log.push({ cmd, args, opts });
    return { pid, unref() {} };
  };
}

test('acquireOpLock: second acquisition refused with holder; dead-pid preempted; release frees', async () => {
  const root = tmpRoot();
  const r1 = await acquireOpLock(root, 'job', 'r1', process.pid);
  assert.equal(r1.ok, true);
  const r2 = await acquireOpLock(root, 'job', 'r1', process.pid);
  assert.equal(r2.ok, false);
  assert.ok(r2.holder.includes('r1'));
  // 已死 pid 持锁 → 可抢占
  await releaseOpLock(root, r1.token);
  const dead = await deadPid();
  await acquireOpLock(root, 'job', 'r1', dead);
  const r3 = await acquireOpLock(root, 'job', 'r1', process.pid);
  assert.equal(r3.ok, true);
});

test('startJob: spawns CLI with detached stdio-to-log, records job, creates log file', async () => {
  const root = tmpRoot();
  const fake = fakeLlmRsi();
  process.env.ERSI_LLM_RSI = fake;
  const log = [];
  const pid = await deadPid();
  const res = await startJob(root, { runId: 'r1', kind: 'run', auto: true, spawnImpl: fakeSpawn(log, pid) });
  assert.equal(res.pid, pid);
  const [call] = log;
  assert.equal(call.cmd, process.execPath);
  assert.deepEqual(call.args, [join(repoRoot, 'src', 'cli.ts'), 'run', '--plan', 'r1', '--auto']);
  assert.equal(call.opts.detached, true);
  assert.equal(call.opts.env.LLM_RSI, fake);
  assert.ok(existsSync(res.logPath), 'log file created');
  const idx = await loadWebIndex(root);
  assert.equal(idx.jobs.length, 1);
  assert.equal(idx.jobs[0].runId, 'r1');
  assert.equal(idx.jobs[0].kind, 'run');
});

test('startJob: refuses when lock held by live pid', async () => {
  const root = tmpRoot();
  const fake = fakeLlmRsi();
  process.env.ERSI_LLM_RSI = fake;
  await acquireOpLock(root, 'job', 'r1', process.pid); // 活 pid 占锁
  await assert.rejects(startJob(root, { runId: 'r1', kind: 'run', auto: true, spawnImpl: fakeSpawn([]) }), /lock/);
});

test('tailJobLog: incremental reads by bytes without duplication', async () => {
  const root = tmpRoot();
  const fake = fakeLlmRsi();
  process.env.ERSI_LLM_RSI = fake;
  const pid = await deadPid();
  const res = await startJob(root, { runId: 'r1', kind: 'run', auto: true, spawnImpl: fakeSpawn([], pid) });
  writeFileSync(res.logPath, 'line1\n');
  const t1 = await tailJobLog(root, 'r1', 0);
  assert.equal(t1.delta, 'line1\n');
  writeFileSync(res.logPath, 'line1\nline2\n');
  const t2 = await tailJobLog(root, 'r1', t1.size);
  assert.equal(t2.delta, 'line2\n');
});

test('reattachJobs: dead pid with terminal phase → finalized; live pid → kept', async () => {
  const root = tmpRoot();
  const fake = fakeLlmRsi();
  process.env.ERSI_LLM_RSI = fake;
  // 死 pid 的 job + 终态 state.json
  const pid = await deadPid();
  await startJob(root, { runId: 'r1', kind: 'run', auto: true, spawnImpl: fakeSpawn([], pid) });
  mkdirSync(join(fake, 'experiments', 'r1'), { recursive: true });
  writeFileSync(join(fake, 'experiments', 'r1', 'state.json'), JSON.stringify({ runId: 'r1', phase: 'completed' }));
  // 清掉 r1 占的锁，再构造活 pid job：写 index 后重挂
  const idx = await loadWebIndex(root);
  idx.jobs.push({ runId: 'r2', kind: 'resume', pid: process.pid, startedAt: new Date().toISOString() });
  const { saveWebIndex } = await import('../src/web/webstate.ts');
  await saveWebIndex(root, idx);
  const metas = await reattachJobs(root);
  const r1 = metas.find((j) => j.runId === 'r1');
  assert.ok(r1.endedAt, 'dead-pid job finalized');
  assert.equal(r1.phase, 'completed');
  const r2 = metas.find((j) => j.runId === 'r2');
  assert.equal(r2.endedAt, undefined, 'live-pid job kept');
});

test('jobPhase reads state.json phase; missing → null', async () => {
  const fake = fakeLlmRsi();
  process.env.ERSI_LLM_RSI = fake;
  mkdirSync(join(fake, 'experiments', 'r1'), { recursive: true });
  writeFileSync(join(fake, 'experiments', 'r1', 'state.json'), JSON.stringify({ phase: 'running' }));
  assert.equal(await jobPhase('r1'), 'running');
  assert.equal(await jobPhase('missing'), null);
});

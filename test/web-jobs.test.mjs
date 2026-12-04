// 全局操作锁 + job 管理：detached spawn CLI、日志尾随、重挂、podguard env 注入。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { acquireOpLock, releaseOpLock, startJob, tailJobLog, reattachJobs, jobPhase, markJobEnded } from '../src/web/jobs.ts';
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

function writePlan(fake, runId) {
  const runDir = join(fake, 'experiments', runId);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(
    join(runDir, 'plan.json'),
    JSON.stringify({
      runId, target: 'dsv41flash', mode: 'auto',
      candidates: [{ id: 'c1', delta: '--max-num-seqs=224', kind: 'single', pod: 'prefill', engramClass: false, expected: 'x', rationale: 't' }],
      maxRounds: 1, workloadPath: join(runDir, 'workload.json'), window: { start: '00:00', end: '24:00' }, yamlSha256: 'x',
    }),
  );
}

/** 确定性「已死」pid：短命进程退出后的 pid。 */
function deadPid() {
  return new Promise((res) => {
    const c = spawn('sleep', ['0.05']);
    c.on('exit', () => res(c.pid));
  });
}

function fakeSpawn(log, pid, opts = {}) {
  return (cmd, args, spawnOpts) => {
    log.push({ cmd, args, spawnOpts, killed: [] });
    return { pid, unref() {}, kill: (sig) => log[log.length - 1].killed.push(sig), ...opts };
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

test('startJob: spawns CLI detached with log, lock held by child pid, podguard env injected', async () => {
  const root = tmpRoot();
  const fake = fakeLlmRsi();
  process.env.ERSI_LLM_RSI = fake;
  writePlan(fake, 'r1');
  const log = [];
  const pid = await deadPid();
  const res = await startJob(root, { runId: 'r1', kind: 'run', auto: true, spawnImpl: fakeSpawn(log, pid) });
  assert.equal(res.pid, pid);
  const [call] = log;
  assert.equal(call.cmd, process.execPath);
  assert.deepEqual(call.args, [join(repoRoot, 'src', 'cli.ts'), 'run', '--plan', 'r1', '--auto']);
  assert.equal(call.spawnOpts.detached, true);
  assert.equal(call.spawnOpts.env.LLM_RSI, fake);
  assert.deepEqual(JSON.parse(call.spawnOpts.env.ERSI_POD_GUARD), { expected: 'test_dsv41flash_prefill_99' }, 'podguard env injected');
  assert.ok(existsSync(res.logPath), 'log file created');
  const idx = await loadWebIndex(root);
  assert.equal(idx.jobs.length, 1);
  assert.equal(idx.jobs[0].runId, 'r1');
  // 锁由 child pid 持有
  const lock = JSON.parse(readFileSync(join(root, 'web', 'op.lock'), 'utf8'));
  assert.equal(lock.pid, pid);
});

test('startJob: two sequential jobs on same root succeed (dead-pid lock preempted)', async () => {
  const root = tmpRoot();
  const fake = fakeLlmRsi();
  process.env.ERSI_LLM_RSI = fake;
  writePlan(fake, 'r1');
  await startJob(root, { runId: 'r1', kind: 'run', auto: true, spawnImpl: fakeSpawn([], await deadPid()) });
  const r2 = await startJob(root, { runId: 'r1', kind: 'run', auto: true, spawnImpl: fakeSpawn([], await deadPid()) });
  assert.ok(r2.pid, 'second job starts after first died');
});

test('startJob: live lock held → spawned child killed and start refused', async () => {
  const root = tmpRoot();
  const fake = fakeLlmRsi();
  process.env.ERSI_LLM_RSI = fake;
  writePlan(fake, 'r1');
  await acquireOpLock(root, 'job', 'r1', process.pid); // 活 pid 占锁
  const log = [];
  await assert.rejects(
    startJob(root, { runId: 'r1', kind: 'run', auto: true, spawnImpl: fakeSpawn(log, process.pid) }),
    /lock/,
  );
  assert.deepEqual(log[0].killed, ['SIGKILL'], 'spawned child killed');
});

test('tailJobLog: incremental reads by bytes without duplication', async () => {
  const root = tmpRoot();
  const fake = fakeLlmRsi();
  process.env.ERSI_LLM_RSI = fake;
  writePlan(fake, 'r1');
  const pid = await deadPid();
  const res = await startJob(root, { runId: 'r1', kind: 'run', auto: true, spawnImpl: fakeSpawn([], pid) });
  writeFileSync(res.logPath, 'line1\n');
  const t1 = await tailJobLog(root, 'r1', 0);
  assert.equal(t1.delta, 'line1\n');
  writeFileSync(res.logPath, 'line1\nline2\n');
  const t2 = await tailJobLog(root, 'r1', t1.size);
  assert.equal(t2.delta, 'line2\n');
});

test('reattachJobs: dead pid with terminal phase → finalized; live job keeps lock and blocks restart', async () => {
  const root = tmpRoot();
  const fake = fakeLlmRsi();
  process.env.ERSI_LLM_RSI = fake;
  writePlan(fake, 'r1');
  // 死 pid 的 job + 终态 state.json
  const pid = await deadPid();
  await startJob(root, { runId: 'r1', kind: 'run', auto: true, spawnImpl: fakeSpawn([], pid) });
  writeFileSync(join(fake, 'experiments', 'r1', 'state.json'), JSON.stringify({ runId: 'r1', phase: 'completed' }));
  // 活 pid 的 job（模拟重启前正在跑的 job）
  writePlan(fake, 'r2');
  const idx0 = await loadWebIndex(root);
  idx0.jobs.push({ runId: 'r2', kind: 'resume', pid: process.pid, startedAt: new Date().toISOString() });
  const { saveWebIndex } = await import('../src/web/webstate.ts');
  await saveWebIndex(root, idx0);
  // r2 的锁也由活 pid 持有
  await releaseOpLock(root, ''); // 无关
  const metas = await reattachJobs(root);
  const r1 = metas.find((j) => j.runId === 'r1');
  assert.ok(r1.endedAt, 'dead-pid job finalized');
  assert.equal(r1.phase, 'completed');
  const r2 = metas.find((j) => j.runId === 'r2');
  assert.equal(r2.endedAt, undefined, 'live-pid job kept');
  // r2 的活锁必须仍在 → 新 start 被拒
  await acquireOpLock(root, 'job', 'r2', process.pid);
  const log = [];
  await assert.rejects(startJob(root, { runId: 'r2', kind: 'resume', auto: false, spawnImpl: fakeSpawn(log, process.pid) }), /lock/);
});

test('jobPhase reads state.json phase; missing → null', async () => {
  const fake = fakeLlmRsi();
  process.env.ERSI_LLM_RSI = fake;
  mkdirSync(join(fake, 'experiments', 'r1'), { recursive: true });
  writeFileSync(join(fake, 'experiments', 'r1', 'state.json'), JSON.stringify({ phase: 'running' }));
  assert.equal(await jobPhase('r1'), 'running');
  assert.equal(await jobPhase('missing'), null);
});

test('markJobEnded: 写 index job meta endedAt；已有 endedAt 幂等不覆盖；未知 job 不抛错', async () => {
  const root = tmpRoot();
  const { saveWebIndex, loadWebIndex } = await import('../src/web/webstate.ts');
  const idx0 = await loadWebIndex(root);
  idx0.jobs.push({ runId: 'r1', kind: 'run', pid: 12345, startedAt: '2026-12-04T00:00:00Z' });
  await saveWebIndex(root, idx0);
  await markJobEnded(root, 'r1', '2026-12-04T01:00:00Z');
  const idx = await loadWebIndex(root);
  assert.equal(idx.jobs[0].endedAt, '2026-12-04T01:00:00Z');
  await markJobEnded(root, 'r1', '2026-12-04T02:00:00Z'); // 幂等：不覆盖
  const idx2 = await loadWebIndex(root);
  assert.equal(idx2.jobs[0].endedAt, '2026-12-04T01:00:00Z', 'idempotent');
  await markJobEnded(root, 'nope'); // 未知 job：不抛错
  const idx3 = await loadWebIndex(root);
  assert.equal(idx3.jobs.length, 1);
});

test('reattachJobs: 死 pid 终态且 state.json 有 finishedAt → endedAt=finishedAt；无 finishedAt → 回退 now', async () => {
  const root = tmpRoot();
  const fake = fakeLlmRsi();
  process.env.ERSI_LLM_RSI = fake;
  writePlan(fake, 'r1');
  const pid = await deadPid();
  await startJob(root, { runId: 'r1', kind: 'run', auto: true, spawnImpl: fakeSpawn([], pid) });
  writeFileSync(join(fake, 'experiments', 'r1', 'state.json'), JSON.stringify({ runId: 'r1', phase: 'completed', finishedAt: '2026-12-04T03:00:00.000Z' }));
  writePlan(fake, 'r2');
  const idx0 = await loadWebIndex(root);
  idx0.jobs.push({ runId: 'r2', kind: 'run', pid: await deadPid(), startedAt: new Date().toISOString() });
  const { saveWebIndex } = await import('../src/web/webstate.ts');
  await saveWebIndex(root, idx0);
  writeFileSync(join(fake, 'experiments', 'r2', 'state.json'), JSON.stringify({ runId: 'r2', phase: 'failed' }));
  const metas = await reattachJobs(root);
  const r1 = metas.find((j) => j.runId === 'r1');
  assert.equal(r1.endedAt, '2026-12-04T03:00:00.000Z', 'endedAt 以 state.finishedAt 为准');
  const r2 = metas.find((j) => j.runId === 'r2');
  assert.ok(r2.endedAt, '无 finishedAt → 回退 now');
});

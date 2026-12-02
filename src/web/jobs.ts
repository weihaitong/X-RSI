// 全局操作锁 + job 管理：变更类操作全局串行（wbterm 会话是环境单例，防交错——险情教训）；
// run/resume 以 detached 子进程复用 CLI 原路径，web 服务崩溃不影响夜间任务；
// 重启后按 state.json checkpoint 重挂展示。

import { spawn } from 'node:child_process';
import { openSync, readFileSync, closeSync, existsSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { loadProfile, resolveLlmRsiPath } from '../config.ts';
import { experimentsDir, readPlan } from '../ops.ts';
import { loadState, type Phase } from '../state.ts';
import { loadWebIndex, saveWebIndex, webDirs } from './webstate.ts';
import { guardEnvFor } from './podguard.ts';
import { wbtermEnvFor } from './workspace-browser.ts';

const repoRoot = resolve(dirname(import.meta.dirname), '..');

// ---------------------------------------------------------------- 全局操作锁

type LockRecord = { op: string; runId: string; pid: number; at: string };

function lockFile(stateRoot: string): string {
  return join(stateRoot, 'web', 'op.lock');
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function acquireOpLock(
  stateRoot: string,
  op: string,
  runId: string,
  pid: number,
): Promise<{ ok: true; token: string } | { ok: false; holder: string }> {
  await webDirs(stateRoot);
  const file = lockFile(stateRoot);
  if (existsSync(file)) {
    const existing = JSON.parse(readFileSync(file, 'utf8')) as LockRecord;
    if (pidAlive(existing.pid)) return { ok: false, holder: `${existing.op} ${existing.runId} (pid ${existing.pid}, at ${existing.at})` };
    // pid 已死 → 抢占
  }
  const record: LockRecord = { op, runId, pid, at: new Date().toISOString() };
  const { atomicWrite } = await import('../state.ts');
  await atomicWrite(file, `${JSON.stringify(record)}\n`);
  return { ok: true, token: `${record.pid}.${record.at}` };
}

export async function releaseOpLock(stateRoot: string, token: string): Promise<void> {
  const file = lockFile(stateRoot);
  if (!existsSync(file)) return;
  const existing = JSON.parse(readFileSync(file, 'utf8')) as LockRecord;
  if (token === `${existing.pid}.${existing.at}`) rmSync(file);
}

// ---------------------------------------------------------------- job 管理

export type JobKind = 'run' | 'resume';

export async function startJob(
  stateRoot: string,
  opts: { runId: string; kind: JobKind; auto: boolean; spawnImpl?: typeof spawn },
): Promise<{ pid: number; logPath: string }> {
  const dirs = await webDirs(stateRoot);
  const logPath = join(dirs.jobs, `${opts.runId}.log`);
  const logFd = openSync(logPath, 'a');

  const llmRsi = resolveLlmRsiPath();
  const plan = readPlan(llmRsi, opts.runId);
  const profile = loadProfile(plan.target);
  const guardEnv = guardEnvFor(profile, plan); // 铁律自动化：job 内每次 wbterm 操作前核对 pod 身份

  const args = opts.kind === 'run' ? ['run', '--plan', opts.runId, ...(opts.auto ? ['--auto'] : [])] : ['resume', opts.runId];
  const spawnImpl = opts.spawnImpl ?? spawn;
  // job 内 wbterm 自动发现工作区浏览器（凭证同步后 attach）
  const wbEnv = wbtermEnvFor();
  const child = spawnImpl(process.execPath, [join(repoRoot, 'src', 'cli.ts'), ...args], {
    env: {
      ...process.env,
      LLM_RSI: llmRsi,
      ...(wbEnv.LOOP_BROWSER_CDP_ENDPOINT ? { LOOP_BROWSER_CDP_ENDPOINT: wbEnv.LOOP_BROWSER_CDP_ENDPOINT } : {}),
      ...guardEnv,
    },
    detached: true,
    stdio: ['ignore', logFd, logFd],
  });
  closeSync(logFd);
  if (child.pid === undefined) throw new Error('spawn failed: no pid');
  child.unref?.();

  // 全局操作锁以 job 子进程 pid 持有：web 重启不再误清；job 死后锁可抢占。
  const lock = await acquireOpLock(stateRoot, 'job', opts.runId, child.pid);
  if (!lock.ok) {
    child.kill?.('SIGKILL');
    throw new Error(`another operation holds the global lock: ${lock.holder}`);
  }

  const index = await loadWebIndex(stateRoot);
  index.jobs = index.jobs.filter((j) => !(j.runId === opts.runId && !j.endedAt));
  index.jobs.push({ runId: opts.runId, kind: opts.kind, pid: child.pid, startedAt: new Date().toISOString() });
  await saveWebIndex(stateRoot, index);

  return { pid: child.pid, logPath };
}

export async function tailJobLog(stateRoot: string, runId: string, sinceBytes: number): Promise<{ delta: string; size: number }> {
  const dirs = await webDirs(stateRoot);
  const file = join(dirs.jobs, `${runId}.log`);
  if (!existsSync(file)) return { delta: '', size: 0 };
  const buf = readFileSync(file);
  const delta = buf.length > sinceBytes ? buf.subarray(sinceBytes).toString('utf8') : '';
  return { delta, size: buf.length };
}

export async function jobPhase(runId: string): Promise<Phase | null> {
  const dir = join(experimentsDir(resolveLlmRsiPath()), runId);
  const state = await loadState(dir);
  return state?.phase ?? null;
}

/** web 重启后重挂：死 pid 的 job 按 state.json 终态补 endedAt/phase；活 pid 保留；清死锁。 */
export async function reattachJobs(stateRoot: string) {
  const index = await loadWebIndex(stateRoot);
  let changed = false;
  for (const job of index.jobs) {
    if (job.endedAt) continue;
    if (pidAlive(job.pid)) continue;
    const phase = await jobPhase(job.runId);
    if (phase === 'completed' || phase === 'failed') {
      job.endedAt = new Date().toISOString();
      changed = true;
    }
    if (phase !== null) {
      job.phase = phase;
      changed = true;
    }
  }
  const file = lockFile(stateRoot);
  if (existsSync(file)) {
    const existing = JSON.parse(readFileSync(file, 'utf8')) as LockRecord;
    if (!pidAlive(existing.pid)) {
      rmSync(file);
      changed = true;
    }
  }
  if (changed) await saveWebIndex(stateRoot, index);
  return index.jobs;
}

// Run 目录与 checkpoint 状态：原子写 + 断点恢复的数据面。
// state.json 是 E-RSI 唯一的运行态持久化点（轮次/步骤/队列/暂停标记），
// 全部写入走 atomicWrite，中断恢复从它重入。

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export type StepName = 'filter' | 'baseline' | 'apply' | 'candidate' | 'judge' | 'converge';
export type Phase = 'planned' | 'approved' | 'running' | 'paused' | 'completed' | 'failed';

export type RoundRecord = {
  round: number;
  candidateId: string;
  verdict: string | null;
  restored: boolean;
};

export type RunState = {
  runId: string;
  phase: Phase;
  round: number;
  step: StepName;
  queue: string[];
  winsInARow: Record<string, number>;
  pendingConfirm: string | null;
  rounds: RoundRecord[];
  paused: { reason: 'window' | 'user' } | null;
  /** 累计步骤迁移次数（web 详情「总共步骤」数据源；旧文件缺省 0） */
  steps: number;
  /** 终态时间戳（completed/failed 落盘时写入；运行中无此字段） */
  finishedAt?: string;
};

/** 临时文件 + rename；失败清理 tmp，不留半截文件。 */
export async function atomicWrite(file: string, data: string): Promise<void> {
  const tmp = `${file}.tmp`;
  await writeFile(tmp, data, 'utf8');
  try {
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

/** 创建并返回 run 目录（root/runId）。 */
export async function ensureRunDir(root: string, runId: string): Promise<string> {
  const dir = join(root, runId);
  await mkdir(dir, { recursive: true });
  return dir;
}

/** 读 state.json；文件不存在 → null。旧文件缺 steps（新增字段）→ 缺省 0，向后兼容。 */
export async function loadState(runDir: string): Promise<RunState | null> {
  const file = join(runDir, 'state.json');
  try {
    const state = JSON.parse(await readFile(file, 'utf8')) as RunState;
    if (typeof state.steps !== 'number' || !Number.isFinite(state.steps)) state.steps = 0;
    return state;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** 经 atomicWrite 写 state.json。 */
export async function saveState(runDir: string, state: RunState): Promise<void> {
  await atomicWrite(join(runDir, 'state.json'), `${JSON.stringify(state, null, 2)}\n`);
}

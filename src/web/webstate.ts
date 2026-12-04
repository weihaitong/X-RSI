// web 状态根与索引：<状态根>/web/ 下的目录布局与 index.json（原子写）。
// 状态根默认 ~/.local/state/ersi/（XDG，与 llm-rsi 习惯一致），ERSI_STATE_ROOT 覆盖；
// A→C 迁移 = 整体拷贝此目录。

import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { atomicWrite } from '../state.ts';

export type ChatMeta = {
  chatId: string;
  user: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  /** 忙状态（server 层从 hub.chatStatus 合并进会话列表响应；不落盘） */
  busy?: boolean;
  steps?: number;
  startedAtMs?: number | null;
};

export type JobMeta = {
  runId: string;
  kind: 'run' | 'resume';
  pid: number;
  startedAt: string;
  endedAt?: string;
  phase?: string;
};

export type WebIndex = {
  version: 1;
  users: string[];
  chats: ChatMeta[];
  jobs: JobMeta[];
};

export function resolveStateRoot(env: NodeJS.ProcessEnv = process.env): string {
  if (env.ERSI_STATE_ROOT) return env.ERSI_STATE_ROOT;
  return join(homedir(), '.local', 'state', 'ersi');
}

export type WebDirs = {
  root: string;
  sessions: string;
  chats: string;
  jobs: string;
};

export async function webDirs(stateRoot: string): Promise<WebDirs> {
  const root = join(stateRoot, 'web');
  const dirs: WebDirs = {
    root,
    sessions: join(root, 'pi-sessions'),
    chats: join(root, 'chats'),
    jobs: join(root, 'jobs'),
  };
  for (const d of [root, dirs.sessions, dirs.chats, dirs.jobs]) await mkdir(d, { recursive: true });
  return dirs;
}

export function defaultWebIndex(): WebIndex {
  return { version: 1, users: [], chats: [], jobs: [] };
}

export async function loadWebIndex(stateRoot: string): Promise<WebIndex> {
  const file = join(stateRoot, 'web', 'index.json');
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as WebIndex;
    return { ...defaultWebIndex(), ...parsed };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return defaultWebIndex();
    throw err;
  }
}

export async function saveWebIndex(stateRoot: string, index: WebIndex): Promise<void> {
  const dirs = await webDirs(stateRoot);
  await atomicWrite(join(dirs.root, 'index.json'), `${JSON.stringify(index, null, 2)}\n`);
}

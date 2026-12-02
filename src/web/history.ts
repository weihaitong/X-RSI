// chat 事件日志与分页：每 chat 一个 JSONL（<状态根>/web/chats/<user>/<chatId>.jsonl），
// 事件按 seq 自增；分页按 seq 倒序取页（limit + beforeId 游标）。
// 聊天会话元数据（列表/标题）落 web index.json。

import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { loadWebIndex, saveWebIndex, webDirs, type ChatMeta } from './webstate.ts';

export type WebChatEvent = {
  seq: number;
  kind: 'user' | 'assistant' | 'tool' | 'card' | 'system';
  payload: unknown;
  at: string;
};

export type AppendableEvent = Omit<WebChatEvent, 'seq' | 'at'>;

function chatFile(stateRoot: string, user: string, chatId: string): string {
  return join(stateRoot, 'web', 'chats', user, `${chatId}.jsonl`);
}

/** 进程内 seq 计数缓存：避免每追加一条都全量重读 JSONL（O(n²) 同步 IO）。 */
const seqCache = new Map<string, number>();

/** 追加一条事件并返回自增 seq（单进程同步追加 + 计数缓存保证无竞态；重启后由文件行数重推导）。 */
export async function appendChatEvent(stateRoot: string, chatId: string, user: string, event: AppendableEvent): Promise<number> {
  const dirs = await webDirs(stateRoot);
  const userDir = join(dirs.chats, user);
  await mkdirSync(userDir, { recursive: true });
  const file = join(userDir, `${chatId}.jsonl`);
  let seq = seqCache.get(file);
  if (seq === undefined) {
    seq = existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).length : 0;
  }
  seq += 1;
  seqCache.set(file, seq);
  const record: WebChatEvent = { seq, kind: event.kind, payload: event.payload, at: new Date().toISOString() };
  appendFileSync(file, `${JSON.stringify(record)}\n`);
  return seq;
}

export type ChatPage = {
  events: WebChatEvent[];
  hasMore: boolean;
  nextCursor: number | null;
};

/** 分页读：返回 seq < beforeId 的最新 limit 条（事件按 seq 升序），nextCursor 指向更早页。 */
export async function readChatEvents(
  stateRoot: string,
  user: string,
  chatId: string,
  opts: { limit?: number; beforeId?: number },
): Promise<ChatPage> {
  const limit = opts.limit ?? 50;
  const file = chatFile(stateRoot, user, chatId);
  let events: WebChatEvent[] = [];
  if (existsSync(file)) {
    events = readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as WebChatEvent);
  }
  const beforeId = opts.beforeId;
  if (beforeId !== undefined) events = events.filter((e) => e.seq < beforeId);
  const hasMore = events.length > limit;
  const page = hasMore ? events.slice(events.length - limit) : events;
  const nextCursor = hasMore ? page[0].seq : null;
  return { events: page, hasMore, nextCursor };
}

/** 新建或更新 chat 元数据（title 仅在创建时给定；updatedAt 每次 bump）。 */
export async function touchChat(
  stateRoot: string,
  user: string,
  chatId: string,
  opts: { title?: string; now?: string } = {},
): Promise<void> {
  const index = await loadWebIndex(stateRoot);
  if (!index.users.includes(user)) index.users.push(user);
  const now = opts.now ?? new Date().toISOString();
  const existing = index.chats.find((c) => c.chatId === chatId && c.user === user);
  if (existing) {
    existing.updatedAt = now;
    if (opts.title !== undefined) existing.title = opts.title;
  } else {
    const meta: ChatMeta = { chatId, user, title: opts.title ?? '新对话', createdAt: now, updatedAt: now };
    index.chats.push(meta);
  }
  await saveWebIndex(stateRoot, index);
}

/** 会话列表预览行：会话元数据 + 第一条消息（侧栏悬浮预览用）。 */
export type ChatPreview = ChatMeta & { firstMessage: string };

/** 读 JSONL 首行（只读前 4KB）的事件文本；文件缺失/解析失败/首行超缓冲 → 回退 fallback。 */
function firstEventText(stateRoot: string, user: string, chatId: string, fallback: string): string {
  const file = chatFile(stateRoot, user, chatId);
  if (!existsSync(file)) return fallback;
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch {
    return fallback;
  }
  try {
    const buf = Buffer.alloc(4096);
    const n = readSync(fd, buf, 0, 4096, 0);
    const line = buf.subarray(0, n).toString('utf8').split('\n')[0] ?? '';
    if (!line) return fallback;
    const text = (JSON.parse(line) as WebChatEvent).payload as { text?: unknown };
    return typeof text.text === 'string' && text.text ? text.text.slice(0, 120) : fallback;
  } catch {
    return fallback;
  } finally {
    closeSync(fd);
  }
}

export async function listChats(stateRoot: string, user: string): Promise<ChatPreview[]> {
  const index = await loadWebIndex(stateRoot);
  return index.chats
    .filter((c) => c.user === user)
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
    .map((c) => ({ ...c, firstMessage: firstEventText(stateRoot, c.user, c.chatId, c.title) }));
}

/** 重命名会话：只改 title（trim 后存储），不 bump updatedAt（列表顺序不变）；找不到 → false。 */
export async function renameChat(stateRoot: string, user: string, chatId: string, title: string): Promise<boolean> {
  const index = await loadWebIndex(stateRoot);
  const meta = index.chats.find((c) => c.chatId === chatId && c.user === user);
  if (!meta) return false;
  meta.title = title.trim();
  await saveWebIndex(stateRoot, index);
  return true;
}

/** 删除会话：index 元数据 + JSONL 文件 + seq 计数缓存一并清掉；找不到 → false。 */
export async function deleteChat(stateRoot: string, user: string, chatId: string): Promise<boolean> {
  const index = await loadWebIndex(stateRoot);
  const meta = index.chats.find((c) => c.chatId === chatId && c.user === user);
  if (!meta) return false;
  index.chats = index.chats.filter((c) => c !== meta);
  await saveWebIndex(stateRoot, index);
  const file = chatFile(stateRoot, user, chatId);
  rmSync(file, { force: true });
  seqCache.delete(file);
  return true;
}

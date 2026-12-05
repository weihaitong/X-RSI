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

/** 合并相邻的 assistant 非 done 事件（delta 累积），保留首事件的 seq/at 与末事件外的全部字段。
 *  工具/system/done/user 事件天然断段；合并后一轮的事件数 ≈ 段数 + 工具数，分页按完整轮次对齐才可行。 */
function coalesceDeltas(events: WebChatEvent[]): WebChatEvent[] {
  const out: WebChatEvent[] = [];
  for (const e of events) {
    const prev = out[out.length - 1];
    if (
      prev &&
      prev.kind === 'assistant' &&
      e.kind === 'assistant' &&
      (prev.payload as { done?: boolean }).done !== true &&
      (e.payload as { done?: boolean }).done !== true
    ) {
      (prev.payload as { delta?: string }).delta =
        ((prev.payload as { delta?: string }).delta ?? '') + ((e.payload as { delta?: string }).delta ?? '');
      continue;
    }
    out.push(e);
  }
  return out;
}

/** 分页读：返回 seq < beforeId 的最新 limit 条（事件按 seq 升序），nextCursor 指向更早页。
 *  minTurns > 0 时按完整轮次对齐：页首回退到最近的 user 事件（被截断轮次的开头补进来），
 *  页内 user 事件数不足 minTurns 则继续回退到更早 user 事件，直到满足或到文件头；
 *  回退最多到末 MAX_PAGE 条事件处（上限优先于 minTurns 保证）。 */
export async function readChatEvents(
  stateRoot: string,
  user: string,
  chatId: string,
  opts: { limit?: number; beforeId?: number; minTurns?: number },
): Promise<ChatPage> {
  const limit = opts.limit ?? 50;
  const minTurns = opts.minTurns ?? 0;
  const MAX_PAGE = 500;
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
  // 合并连续 assistant delta：模型按 text_delta 逐片落盘（真实平均 ~2 字符/片），一轮可达数千事件；
  // 不合并则分页必切碎对话（页首无 user 输入、markdown 从半截围栏累积导致渲染错乱）。
  // 合并段与前端实时渲染一致：流式端按「连续 delta 段」累积后整段 md() 渲染，工具事件天然切段。
  events = coalesceDeltas(events);
  let head = Math.max(0, events.length - limit);
  // 空文件/缺失文件/非法 beforeId（过滤后空数组）时 events[0] 不存在，对齐逻辑须跳过
  if (minTurns > 0 && events.length > 0) {
    const userIdx = (from: number): number => {
      for (let i = from; i >= 0; i--) if (events[i].kind === 'user') return i;
      return -1;
    };
    const anchor = userIdx(head);
    if (anchor >= 0) head = anchor;
    let turns = events.slice(head).filter((e) => e.kind === 'user').length;
    while (turns < minTurns) {
      const prev = userIdx(head - 1);
      if (prev < 0) break;
      head = prev;
      turns += 1;
    }
    head = Math.max(head, events.length - MAX_PAGE);
  }
  const hasMore = head > 0;
  const page = events.slice(head);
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

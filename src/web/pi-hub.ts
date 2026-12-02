// Pi 会话中枢：per-chatId 的 Pi SDK 会话生命周期、事件投影、聊天落盘。
// 会话工具白名单钉死：noTools='builtin'（禁用内置 read/bash/edit/write）+
// customTools = jail 读四件套 + ersi_* 注册表——Pi 会话无任何写类内置工具。
// SDK 调用经 PiHubBindings 注入化（可单测）；生产绑定用 createAgentSession。

import { createAgentSession, SessionManager } from '@earendil-works/pi-coding-agent';
import { dirname, join, resolve } from 'node:path';
import { appendChatEvent, type WebChatEvent } from './history.ts';
import { allowedRoots, ersiToolRegistry, jailedReadTools } from './tools.ts';
import { webDirs } from './webstate.ts';

const repoRoot = resolve(dirname(import.meta.dirname), '..');

export type PiSessionLike = {
  prompt(text: string): Promise<void>;
  subscribe(fn: (e: unknown) => void): () => void;
  dispose(): void;
};

export type PiHubBindings = {
  createSession(opts: { cwd: string; sessionDir: string; customTools: unknown[]; noTools: 'builtin' }): Promise<PiSessionLike>;
};

export function defaultPiHubBindings(): PiHubBindings {
  return {
    createSession: async (opts) => {
      const sessionManager = SessionManager.create(opts.cwd, opts.sessionDir);
      const { session } = await createAgentSession({
        cwd: opts.cwd,
        sessionManager,
        customTools: opts.customTools as never[],
        noTools: opts.noTools,
      });
      return session as unknown as PiSessionLike;
    },
  };
}

type ChatState = {
  session: PiSessionLike | null;
  buffer: WebChatEvent[];
  waiters: ((ev: WebChatEvent | null) => void)[];
  done: boolean;
  /** 串行化落盘（保证调用序 = 文件序 = seq 序） */
  enqueueChain: Promise<void>;
};

export type PiHub = {
  ensureChat(chatId: string): Promise<PiSessionLike>;
  prompt(chatId: string, text: string): AsyncIterable<WebChatEvent>;
  disposeChat(chatId: string): Promise<void>;
};

/** SDK 事件 → 聊天事件投影；不识别的事件返回 null（前端忽略未知 kind 的扩展性原则）。 */
function project(event: unknown): WebChatEvent | null {
  const e = event as {
    type: string;
    assistantMessageEvent?: { type: string; delta?: string };
    toolName?: string;
    toolCallId?: string;
  };
  const at = new Date().toISOString();
  if (e.type === 'message_update' && e.assistantMessageEvent?.type === 'text_delta') {
    return { seq: 0, kind: 'assistant', payload: { delta: e.assistantMessageEvent.delta ?? '' }, at };
  }
  if (e.type === 'tool_call') {
    return { seq: 0, kind: 'tool', payload: { phase: 'start', name: e.toolName, toolCallId: e.toolCallId }, at };
  }
  if (e.type === 'turn_end') {
    return { seq: 0, kind: 'assistant', payload: { delta: '', done: true }, at };
  }
  return null;
}

export function createPiHub(opts: { stateRoot: string; user: string; bindings: PiHubBindings }): PiHub {
  const { stateRoot, user, bindings } = opts;
  const chats = new Map<string, ChatState>();

  function chatState(chatId: string): ChatState {
    let st = chats.get(chatId);
    if (!st) {
      st = { session: null, buffer: [], waiters: [], done: false, enqueueChain: Promise.resolve() };
      chats.set(chatId, st);
    }
    return st;
  }

  function flush(st: ChatState): void {
    while (st.buffer.length > 0 && st.waiters.length > 0) {
      st.waiters.shift()!(st.buffer.shift()!);
    }
    if (st.done && st.buffer.length === 0) {
      while (st.waiters.length > 0) st.waiters.shift()!(null);
    }
  }

  /** 落盘后回填真实 seq 再进缓冲；串行链保证调用序 = 文件序 = seq 序。 */
  function enqueue(st: ChatState, chatId: string, ev: WebChatEvent, markDone: boolean): void {
    st.enqueueChain = st.enqueueChain.then(async () => {
      ev.seq = await appendChatEvent(stateRoot, chatId, user, ev);
      st.buffer.push(ev);
      if (markDone) st.done = true;
      flush(st);
    });
  }

  async function ensureChat(chatId: string): Promise<PiSessionLike> {
    const st = chatState(chatId);
    if (!st.session) {
      const dirs = await webDirs(stateRoot);
      const sessionDir = join(dirs.sessions, user, chatId);
      const session = await bindings.createSession({
        cwd: repoRoot,
        sessionDir,
        customTools: [...jailedReadTools(allowedRoots()), ...ersiToolRegistry()],
        noTools: 'builtin',
      });
      session.subscribe((event) => {
        const projected = project(event);
        if (!projected) return;
        const isDone = projected.kind === 'assistant' && (projected.payload as { done?: boolean }).done === true;
        enqueue(st, chatId, projected, isDone);
      });
      st.session = session;
    }
    return st.session;
  }

  async function* prompt(chatId: string, text: string): AsyncIterable<WebChatEvent> {
    const st = chatState(chatId);
    const session = await ensureChat(chatId);
    st.done = false;
    st.buffer.length = 0;
    const userSeq = await appendChatEvent(stateRoot, chatId, user, { kind: 'user', payload: { text } });
    yield { seq: userSeq, kind: 'user', payload: { text }, at: new Date().toISOString() };

    const pending = session.prompt(text).catch((e) => {
      enqueue(st, chatId, { seq: 0, kind: 'system', payload: { error: e instanceof Error ? e.message : String(e) }, at: new Date().toISOString() }, true);
    });

    for (;;) {
      const ev = await new Promise<WebChatEvent | null>((res) => {
        if (st.buffer.length > 0) {
          res(st.buffer.shift()!);
          return;
        }
        if (st.done) {
          res(null);
          return;
        }
        st.waiters.push(res);
      });
      if (ev === null) break;
      yield ev;
      if (ev.kind === 'assistant' && (ev.payload as { done?: boolean }).done) break;
    }
    await pending;
  }

  async function disposeChat(chatId: string): Promise<void> {
    const st = chats.get(chatId);
    if (!st?.session) return;
    st.session.dispose();
    st.session = null;
  }

  return { ensureChat, prompt, disposeChat };
}

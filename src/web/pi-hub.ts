// Pi 会话中枢：per-chatId 的 Pi SDK 会话生命周期、事件投影、聊天落盘。
// 会话工具白名单钉死：noTools='builtin'（禁用内置 read/bash/edit/write）+
// customTools = jail 读四件套 + ersi_* 注册表——Pi 会话无任何写类内置工具。
// SDK 调用经 PiHubBindings 注入化（可单测）；生产绑定用 createAgentSession。

import { createAgentSession, SessionManager } from '@earendil-works/pi-coding-agent';
import { dirname, join, resolve } from 'node:path';
import { appendChatEvent, type WebChatEvent } from './history.ts';
import { ersiToolRegistry } from './tools.ts';
import { webDirs } from './webstate.ts';

const repoRoot = resolve(dirname(import.meta.dirname), '..');

export type PiSessionLike = {
  prompt(text: string): Promise<void>;
  subscribe(fn: (e: unknown) => void): () => void;
  dispose(): void;
};

export type PiHubBindings = {
  createSession(opts: { cwd: string; sessionDir: string; customTools: unknown[]; tools: string[] }): Promise<PiSessionLike>;
};

export function defaultPiHubBindings(): PiHubBindings {
  return {
    createSession: async (opts) => {
      // continueRecent：目录有会话则续（历史可续），无会话则开新 —— 空目录安全（SDK 返回 fresh manager）
      const sessionManager = SessionManager.continueRecent(opts.cwd, opts.sessionDir);
      const { session } = await createAgentSession({
        cwd: opts.cwd,
        sessionManager,
        customTools: opts.customTools as never[],
        tools: opts.tools, // 全能力 Agent：内置工具全开 + ersi_*（模式匹配）启用
      });
      return session as unknown as PiSessionLike;
    },
  };
}

/** DreamGrad 全能力工具面：内置 read/bash/edit/write/grep/find/ls + 全部 ersi_* 工具。 */
export const FULL_AGENT_TOOLS = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', 'ersi_*'];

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
function project(event: unknown, toolNames: Map<string, string>): WebChatEvent | null {
  const e = event as {
    type: string;
    assistantMessageEvent?: { type: string; delta?: string };
    toolName?: string;
    toolCallId?: string;
    args?: unknown;
    input?: unknown;
    content?: { type: string; text?: string }[];
  };
  const at = new Date().toISOString();
  if (e.type === 'message_update' && e.assistantMessageEvent?.type === 'text_delta') {
    return { seq: 0, kind: 'assistant', payload: { delta: e.assistantMessageEvent.delta ?? '' }, at };
  }
  // SDK 实际事件名：tool_execution_start / tool_result（tool_call 只是扩展钩子，不会到 subscribe）
  if (e.type === 'tool_execution_start') {
    return { seq: 0, kind: 'tool', payload: { phase: 'start', name: e.toolName, toolCallId: e.toolCallId, args: e.args }, at };
  }
  if (e.type === 'tool_result') {
    const text = (e.content ?? [])
      .filter((c) => c.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text ?? '')
      .join('\n')
      .slice(0, 2000);
    const name = e.toolCallId ? toolNames.get(e.toolCallId) : undefined;
    // input 为工具实参（含 runId 等），name 由 start 事件映射回填，供前端意图卡片定位操作对象
    return { seq: 0, kind: 'tool', payload: { phase: 'result', toolCallId: e.toolCallId, name, text, input: e.input }, at };
  }
  // 完成标记 = agent_settled（整个 agent run 结束）；turn_end 每轮（含工具轮）都会发，不能当完成
  if (e.type === 'agent_settled') {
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
      const customTools = ersiToolRegistry({ stateRoot });
      const session = await bindings.createSession({
        cwd: repoRoot,
        sessionDir,
        customTools,
        tools: FULL_AGENT_TOOLS,
      });
      const toolNames = new Map<string, string>();
      session.subscribe((event) => {
        const raw = event as { type?: string; toolName?: string; toolCallId?: string };
        if (raw.type === 'tool_execution_start' && raw.toolName && raw.toolCallId) toolNames.set(raw.toolCallId, raw.toolName);
        const projected = project(event, toolNames);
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

    const pending = session.prompt(text)
      .catch((e) => {
        enqueue(st, chatId, { seq: 0, kind: 'system', payload: { error: e instanceof Error ? e.message : String(e) }, at: new Date().toISOString() }, true);
      })
      .then(async () => {
        // 兜底：prompt 已结束但 done 标记从未到达（异常路径）→ 结束流，防挂起。
        // 必须先等 enqueue 串行链排空，否则会与事件落盘竞态（buffer 瞬间为空 ≠ 无事件）。
        await st.enqueueChain;
        if (st.buffer.length === 0 && !st.done) {
          st.done = true;
          flush(st);
        }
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

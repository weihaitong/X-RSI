// Pi 会话中枢：per-chatId 的 Pi SDK 会话生命周期、事件投影、聊天落盘。
// 会话工具白名单钉死：noTools='builtin'（禁用内置 read/bash/edit/write）+
// customTools = jail 读四件套 + ersi_* 注册表——Pi 会话无任何写类内置工具。
// SDK 调用经 PiHubBindings 注入化（可单测）；生产绑定用 createAgentSession。

import { createAgentSession, DefaultResourceLoader, getAgentDir, ModelRuntime, resolveCliModel, SessionManager } from '@earendil-works/pi-coding-agent';
import { dirname, join, resolve } from 'node:path';
import { appendChatEvent, type WebChatEvent } from './history.ts';
import { ersiToolRegistry } from './tools.ts';
import { webDirs } from './webstate.ts';

const repoRoot = resolve(dirname(import.meta.dirname), '..');

export type PiSessionLike = {
  prompt(text: string, options?: { streamingBehavior?: 'steer' | 'followUp' }): Promise<void>;
  subscribe(fn: (e: unknown) => void): () => void;
  dispose(): void;
  isStreaming: boolean;
  pendingMessageCount: number;
  clearQueue(): { steering: string[]; followUp: string[] };
  abort(): Promise<void>;
};

export type PiHubBindings = {
  createSession(opts: { cwd: string; sessionDir: string; customTools: unknown[]; tools: string[]; model?: string }): Promise<PiSessionLike>;
};

/** 解析模型规格（"provider/model" 或 "model"）→ SDK Model；未知/解析失败 → null（回退默认）。 */
export async function resolveWebModel(spec: string) {
  const agentDir = getAgentDir();
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, 'auth.json'), modelsPath: join(agentDir, 'models.json') });
  const parts = spec.split('/');
  const [cliProvider, cliModel] = parts.length > 1 ? [parts[0], parts.slice(1).join('/')] : [undefined, spec];
  const result = resolveCliModel({ cliProvider, cliModel, modelRuntime });
  return result.model ?? null;
}

/** 聊天大脑的操作指引：通用 Pi 助手人格 + E-RSI 专属工具（按需使用），追加到默认 system prompt。 */
export const ERSI_CHAT_GUIDE = `## DreamGrad 附加指引

- 你是 DreamGrad——与普通 pi 完全一致的**通用**编程助手，附带一组 E-RSI 专属工具。普通问候、闲聊、代码问题请**简短自然**地回应，和 pi 一样；**不要主动罗列**能力清单或自我介绍式长文。
- 仅当用户任务涉及 E-RSI 闭环（靶机优化、计划、草稿、批准、执行、状态、报告、远端命令、浏览器登录/凭证）时才使用专属工具：ersi_plan / ersi_show_draft / ersi_draft_remove / ersi_draft_add / ersi_status / ersi_report / ersi_wbterm / ersi_workspace_browser / ersi_wbterm_auth；用后简要说明结果与下一步即可。
- 登录/凭证类任务标准流：ersi_workspace_browser open 打开登录页 → 请用户在弹出窗口完成登录（绝不代填凭据、绝不读取凭据字段）→ 用户确认后 ersi_wbterm_auth sync → ersi_wbterm_auth login <service> --name <n> → ersi_wbterm exec 'hostname' 验证。
- 变更底线：计划冻结/执行/续跑只能由用户在浏览器界面点击确认；你只能准备草稿并引导用户操作，不能绕过。
- 优先用专属工具完成任务，不要无谓地 ls/find/grep 探索文件系统；远端命令优先 ersi_wbterm（自动 pod 身份核对）。
- 环境事实：wbterm 二进制在 \$LLM_RSI/bin/wbterm（LLM_RSI 环境变量指向 llm-rsi 仓库，默认 ../llm-rsi）；**不要用 which/find 找它**，直接用或走 ersi_wbterm / ersi_wbterm_auth。
- 浏览器/CDP/凭证操作一律用 ersi_workspace_browser 与 ersi_wbterm_auth（内部已封装 CDP 与 sync）；**不要自己写 playwright/puppeteer/CDP 脚本**。
- 行动纪律：动手前先想清楚（必要时先 status 确认）；同一命令失败先分析原因，**不要连续盲目重试**。
- wbterm 常用子命令：exec（远端执行）、files list / files download（远端文件）、auth sync / auth status（凭证）、login <service> --name <n>、use <n>、open <url>、doctor（自检）。**不要对未知子命令 --help 盲试**。
- 答复规范：**最终答复必须用 markdown 结构化**——分节标题（##）、有序/无序列表、数据用表格、命令与路径用代码块；**禁止大段裸文本**。
- 需要用户在若干选项中做选择/确认时（如「是否已完成登录」），在最终答复末尾用 \`\`\`choices 围栏输出 JSON：{"question":"问题","options":[{"id":"1","label":"选项","recommended":true}],"multiSelect":false,"allowCustom":true}——前端会渲染为可点击选项卡，用户提交后其选择会作为用户消息回传，再按选择继续。
- 回复简洁，用中文。`;

export function defaultPiHubBindings(): PiHubBindings {
  return {
    createSession: async (opts) => {
      // continueRecent：目录有会话则续（历史可续），无会话则开新 —— 空目录安全（SDK 返回 fresh manager）
      const sessionManager = SessionManager.continueRecent(opts.cwd, opts.sessionDir);
      const resourceLoader = new DefaultResourceLoader({
        cwd: opts.cwd,
        agentDir: getAgentDir(),
        appendSystemPromptOverride: (base) => [...base, ERSI_CHAT_GUIDE],
      });
      await resourceLoader.reload();
      // ERSI_WEB_MODEL 覆盖模型（如 gemini 通道被封时切换）；解析失败 → 回退 Pi 默认模型
      const model = opts.model ? await resolveWebModel(opts.model) : undefined;
      const { session } = await createAgentSession({
        cwd: opts.cwd,
        sessionManager,
        resourceLoader,
        customTools: opts.customTools as never[],
        tools: opts.tools, // 全能力 Agent：内置工具全开 + ersi_*（模式匹配）启用
        ...(model ? { model: model as never } : {}),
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
  /** 本轮统计：文本量/工具数/错误次数/首个错误原因/模型/token 用量（settle 时空轮检测与用量行用） */
  turn: { text: number; tools: number; errors: number; firstError: string; modelId: string; tokens: number };
  /** 本轮是否被用户暂停（pauseChat 置位，下一次 prompt 复位，随 done 事件下发） */
  pausedThisTurn: boolean;
  /** 本轮是否被用户停止（stopChat 置位，下一次 prompt 复位；中止轮的零输出 settle 不算模型失败） */
  stoppedThisTurn: boolean;
  /** 单轮计时起点（done 事件 durationMs 用；每次 prompt 复位） */
  turnStartedAtMs: number;
  /** 忙时段记账：空闲→忙起表、忙→空闲清表；跨排队消息不断档（会话行徽标数据源） */
  busy: { startedAtMs: number; steps: number } | null;
};

export type PiHub = {
  ensureChat(chatId: string): Promise<PiSessionLike>;
  prompt(chatId: string, text: string): AsyncIterable<WebChatEvent>;
  pauseChat(chatId: string): Promise<boolean>;
  /** 停止会话：清空排队 + 中止当前轮；只触碰该 chatId，空闲/未知幂等 false */
  stopChat(chatId: string): Promise<boolean>;
  /** 忙状态快照（忙时段累计步数与起点）；空闲 → busy:false/steps:0/startedAtMs:null */
  chatStatus(chatId: string): { busy: boolean; steps: number; startedAtMs: number | null };
  disposeChat(chatId: string): Promise<void>;
};

/** SDK 事件 → 聊天事件投影；不识别的事件返回 null（前端忽略未知 kind 的扩展性原则）。 */
function project(event: unknown, toolNames: Map<string, string>, turnTokens: number, paused: boolean, extras: { steps: number; durationMs: number }): WebChatEvent | null {
  const e = event as {
    type: string;
    assistantMessageEvent?: { type: string; delta?: string };
    toolName?: string;
    toolCallId?: string;
    args?: unknown;
    input?: unknown;
    content?: { type: string; text?: string }[];
    result?: { content?: { type: string; text?: string }[] };
    durationMs?: number;
    isError?: boolean;
  };
  const at = new Date().toISOString();
  if (e.type === 'message_update' && e.assistantMessageEvent?.type === 'text_delta') {
    return { seq: 0, kind: 'assistant', payload: { delta: e.assistantMessageEvent.delta ?? '' }, at };
  }
  // SDK 会话事件：tool_execution_start / tool_execution_end（tool_call/tool_result 只是扩展钩子，不会到 subscribe）
  if (e.type === 'tool_execution_start') {
    return { seq: 0, kind: 'tool', payload: { phase: 'start', name: e.toolName, toolCallId: e.toolCallId, args: e.args }, at };
  }
  if (e.type === 'tool_execution_end') {
    const text = (e.result?.content ?? [])
      .filter((c) => c.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text ?? '')
      .join('\n')
      .slice(0, 2000);
    // end 事件自带 toolName 与 SDK 实测 durationMs/isError，前端据此关闭「进行中」
    return { seq: 0, kind: 'tool', payload: { phase: 'result', toolCallId: e.toolCallId, name: e.toolName, text, durationMs: e.durationMs, isError: e.isError }, at };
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
  // 完成标记 = agent_settled（整个 agent run 结束）；turn_end 每轮（含工具轮）都会发，不能当完成；
  // done 事件携带本轮 token 总量（message_end usage 求和），前端据此渲染「用量 N tok」行
  if (e.type === 'agent_settled') {
    return { seq: 0, kind: 'assistant', payload: { delta: '', done: true, tokens: turnTokens, paused: paused === true, steps: extras.steps, durationMs: extras.durationMs }, at };
  }
  return null;
}

export function createPiHub(opts: { stateRoot: string; user: string; bindings: PiHubBindings; model?: string }): PiHub {
  const { stateRoot, user, bindings, model } = opts;
  const chats = new Map<string, ChatState>();

  function chatState(chatId: string): ChatState {
    let st = chats.get(chatId);
    if (!st) {
      st = { session: null, buffer: [], waiters: [], done: false, enqueueChain: Promise.resolve(), turn: { text: 0, tools: 0, errors: 0, firstError: '', modelId: '', tokens: 0 }, pausedThisTurn: false, stoppedThisTurn: false, turnStartedAtMs: Date.now(), busy: null };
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
        ...(model ? { model } : {}),
      });
      const toolNames = new Map<string, string>();
      session.subscribe((event) => {
        const raw = event as {
          type?: string;
          toolName?: string;
          toolCallId?: string;
          assistantMessageEvent?: { type?: string; delta?: string };
          message?: { stopReason?: string; errorMessage?: string; model?: string; usage?: { totalTokens?: number } };
        };
        if (raw.type === 'tool_execution_start' && raw.toolName && raw.toolCallId) toolNames.set(raw.toolCallId, raw.toolName);
        // 本轮统计：文本量 / 工具数 / 错误次数 / 首个错误原因 / 模型 / token 用量
        if (raw.type === 'message_update' && raw.assistantMessageEvent?.type === 'text_delta') {
          st.turn.text += raw.assistantMessageEvent.delta?.length ?? 0;
        }
        if (raw.type === 'tool_execution_start') {
          st.turn.tools += 1;
          if (st.busy) st.busy.steps += 1; // 忙时段步数（会话行徽标）
        }
        if (raw.type === 'message_end') {
          if (raw.message?.stopReason === 'error') st.turn.errors += 1;
          if (!st.turn.firstError && raw.message?.errorMessage) st.turn.firstError = raw.message.errorMessage.slice(0, 300);
          if (!st.turn.modelId && raw.message?.model) st.turn.modelId = raw.message.model;
          st.turn.tokens += raw.message?.usage?.totalTokens ?? 0;
        }
        // 空轮检测：settle 时无任何文本与工具 → 模型服务异常/空回复，必须让用户可见（含真实原因）
        // 暂停的中止轮同样零输出，属预期行为，不报模型失败
        if (raw.type === 'agent_settled' && st.turn.text === 0 && st.turn.tools === 0 && !st.pausedThisTurn && !st.stoppedThisTurn) {
          const modelInfo = st.turn.modelId ? `模型 ${st.turn.modelId}` : '模型';
          const cause = st.turn.firstError ? `原因：${st.turn.firstError}` : '原因未知（模型返回为空）';
          const reason = st.turn.errors > 0
            ? `${modelInfo} ${st.turn.errors} 次请求失败（stopReason=error）`
            : `${modelInfo} 返回为空（无文本无工具调用）`;
          const netHint = /getaddrinfo|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ENETUNREACH/i.test(st.turn.firstError)
            ? '\n（网络/DNS 问题——检查网络或代理后重试）'
            : '';
          enqueue(st, chatId, {
            seq: 0,
            kind: 'system',
            payload: {
              error:
                `模型本轮未产生任何输出：${reason}。\n${cause}${netHint}\n` +
                `请稍后重试（下方「重试」按钮可原样重发），或换模型后重启：ERSI_WEB_MODEL="provider/model" dreamgrad web`,
              retryable: true,
            },
            at: new Date().toISOString(),
          }, false);
        }
        const projected = project(event, toolNames, st.turn.tokens, st.pausedThisTurn, {
          steps: st.turn.tools,
          durationMs: Math.max(0, Date.now() - st.turnStartedAtMs),
        });
        if (!projected) return;
        const isDone = projected.kind === 'assistant' && (projected.payload as { done?: boolean }).done === true;
        enqueue(st, chatId, projected, isDone);
        if (isDone) {
          // settle 快照后归零本轮统计：排队续跑（followUp）的下一轮从头累计，done 事件各自携带本轮步数
          st.turn = { text: 0, tools: 0, errors: 0, firstError: '', modelId: '', tokens: 0 };
          // 空闲（无排队）→ 忙时段清表；有排队 → 保持不断档
          if (!session.isStreaming && session.pendingMessageCount === 0) st.busy = null;
        }
      });
      st.session = session;
    }
    return st.session;
  }

  async function* prompt(chatId: string, text: string): AsyncIterable<WebChatEvent> {
    const st = chatState(chatId);
    const session = await ensureChat(chatId);
    // 会话忙（上一轮仍在跑/有排队）：走 SDK followUp 排队语义（本轮结束后自动处理），并给用户可见提示；
    // 不排队会让 Pi SDK 抛 "Agent is already processing ..." 原始报错。
    const busy = session.isStreaming === true || session.pendingMessageCount > 0;
    st.done = false;
    st.buffer.length = 0;
    if (!busy) st.turn = { text: 0, tools: 0, errors: 0, firstError: '', modelId: '', tokens: 0 }; // 排队不重置：统计归当前执行中的轮次
    st.pausedThisTurn = false;
    st.stoppedThisTurn = false;
    st.turnStartedAtMs = Date.now();
    if (!st.busy) st.busy = { startedAtMs: Date.now(), steps: 0 }; // 空闲→忙起表；排队路径保持不断档
    const userSeq = await appendChatEvent(stateRoot, chatId, user, { kind: 'user', payload: { text } });
    yield { seq: userSeq, kind: 'user', payload: { text }, at: new Date().toISOString() };

    if (busy) {
      enqueue(st, chatId, { seq: 0, kind: 'system', payload: { note: '上一轮仍在进行中，本条消息已排队，将在本轮结束后自动处理。', queued: true }, at: new Date().toISOString() }, false);
    }

    const pending = session.prompt(text, busy ? { streamingBehavior: 'followUp' } : undefined)
      .catch((e) => {
        const raw = e instanceof Error ? e.message : String(e);
        // 竞态/整理上下文等路径仍可能触发 SDK 忙态拒绝：翻译成用户可读文案，不透传英文 SDK 报错
        const busyRejected = /Agent is already processing/i.test(raw);
        enqueue(st, chatId, {
          seq: 0,
          kind: 'system',
          payload: busyRejected
            ? { error: '会话仍在处理上一轮任务（可能正在整理上下文），本条消息未能送达，请稍候重发。', retryable: true }
            : { error: raw },
          at: new Date().toISOString(),
        }, true);
        // 非排队流的异常结束：清忙时段（异常路径可能不回落 isStreaming，徽标会永挂）
        if (!busy) st.busy = null;
      })
      .then(async () => {
        // 兜底：prompt 已结束但 done 标记从未到达（异常路径）→ 结束流，防挂起。
        // 必须先等 enqueue 串行链排空，否则会与事件落盘竞态（buffer 瞬间为空 ≠ 无事件）。
        // 排队流（busy）不适用：排队 prompt 无立即事件是预期，提前置 done 会把
        // 正在执行的首轮流一并终止（st.done 是共享的）。
        await st.enqueueChain;
        if (st.buffer.length === 0 && !st.done && !busy) {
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
    // 忙时段清表兜底：prompt 拒绝/无 agent run（无 settle 事件）时不留陈旧 busy——会话行徽标会永挂「进行中」
    if (!session.isStreaming && session.pendingMessageCount === 0) st.busy = null;
  }

  async function disposeChat(chatId: string): Promise<void> {
    const st = chats.get(chatId);
    if (!st?.session) return;
    st.session.dispose();
    st.session = null;
  }

  /** 暂停当前轮：忙态才生效（abort 中止本轮）；置 paused 标志并提示用户可发新消息继续。空闲/无会话幂等返回 false。
   *  暂停同样清空排队：已暂停的会话里旧排队消息在下一轮才执行会让用户困惑（消息跑了但你不知道）。 */
  async function pauseChat(chatId: string): Promise<boolean> {
    const st = chatState(chatId);
    if (!st.session || st.session.isStreaming !== true) return false;
    st.pausedThisTurn = true;
    st.session.clearQueue();
    enqueue(st, chatId, { seq: 0, kind: 'system', payload: { note: '本轮已暂停，可输入新消息继续。' }, at: new Date().toISOString() }, false);
    await st.session.abort();
    return true;
  }

  /** 停止会话：清空排队（取消已排队消息）+ 中止当前轮；只触碰该 chatId；空闲/未知幂等 false。 */
  async function stopChat(chatId: string): Promise<boolean> {
    const st = chatState(chatId);
    const session = st.session;
    if (!session) return false;
    const busy = session.isStreaming === true || session.pendingMessageCount > 0;
    if (!busy) return false;
    const { followUp } = session.clearQueue();
    st.stoppedThisTurn = true;
    st.busy = null; // 停止即空闲：清忙时段记账（订阅回调在 settle 时兜底清表）
    enqueue(st, chatId, {
      seq: 0,
      kind: 'system',
      payload: { note: `会话已停止（已取消排队消息${followUp.length > 0 ? ` ${followUp.length} 条` : ''}），可输入新消息继续。` },
      at: new Date().toISOString(),
    }, false);
    await session.abort();
    await st.enqueueChain; // 提示事件落盘确定性（前端停止后拉列表/历史可见）
    return true;
  }

  /** 忙状态快照：busy = 流式中或排队非空；steps/startedAtMs 为忙时段记账（跨排队不断档）。 */
  function chatStatus(chatId: string): { busy: boolean; steps: number; startedAtMs: number | null } {
    const st = chats.get(chatId);
    if (!st?.session) return { busy: false, steps: 0, startedAtMs: null };
    const busy = st.session.isStreaming === true || st.session.pendingMessageCount > 0;
    if (!busy) return { busy: false, steps: 0, startedAtMs: null };
    return { busy: true, steps: st.busy?.steps ?? 0, startedAtMs: st.busy?.startedAtMs ?? Date.now() };
  }

  return { ensureChat, prompt, pauseChat, stopChat, chatStatus, disposeChat };
}

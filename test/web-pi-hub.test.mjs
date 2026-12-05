// Pi 会话中枢：SDK 注入化、会话白名单钉死、事件投影 + 落盘。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createPiHub, ERSI_CHAT_GUIDE } from '../src/web/pi-hub.ts';

test('ERSI_CHAT_GUIDE: operations guide for the chat brain (tool-first, no credential fill, human gate)', () => {
  assert.ok(ERSI_CHAT_GUIDE.includes('ersi_workspace_browser'), 'workspace browser flow named');
  assert.ok(ERSI_CHAT_GUIDE.includes('不代填凭据'), 'no credential filling rule');
  assert.ok(ERSI_CHAT_GUIDE.includes('优先用专属工具'), 'tool-first guidance (fewer useless attempts)');
  assert.ok(ERSI_CHAT_GUIDE.includes('冻结/执行/续跑'), 'human gate invariant stated');
});

const repoRoot = resolve(import.meta.dirname, '..');

function fakeBindings(record) {
  return {
    createSession: async (opts) => {
      record.push(opts);
      let listener = null;
      let disposed = false;
      const session = {
        subscribe(fn) {
          listener = fn;
          return () => {
            listener = null;
          };
        },
        prompt: async (text) => {
          record.push({ prompt: text });
          // 模拟真实 SDK 序列：文本 → 工具轮（turn_end 在轮间）→ 文本 → agent_settled
          if (listener) listener({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hi ' } });
          if (listener) listener({ type: 'turn_end' }); // 工具轮边界：不得终止流
          if (listener) listener({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'there' } });
          if (listener) listener({ type: 'agent_settled' });
        },
        dispose() {
          disposed = true;
        },
        isStreaming: false,
        pendingMessageCount: 0,
        clearQueue: () => {
          record.push({ clearQueue: true });
          return { steering: [], followUp: [] };
        },
        abort: async () => {
          record.push({ abort: true });
        },
        emit(ev) {
          if (listener) listener(ev);
        },
        isDisposed() {
          return disposed;
        },
      };
      record.push({ session });
      return session;
    },
  };
}

test('ensureChat: full-agent toolset (builtins + ersi loop tools), sessionDir/cwd pinned', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ersi-pihub-'));
  const record = [];
  const hub = createPiHub({ stateRoot: root, user: 'admin', bindings: fakeBindings(record) });
  const session = await hub.ensureChat('chat-1');
  const [opts] = record;
  assert.equal(opts.sessionDir, join(root, 'web', 'pi-sessions', 'admin', 'chat-1'));
  assert.equal(opts.cwd, repoRoot);
  // 全能力 Agent：内置工具全开 + ersi_* 模式（含 wbterm 安全包装）
  assert.deepEqual(opts.tools, ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', 'ersi_*']);
  const names = opts.customTools.map((t) => t.name);
  assert.deepEqual(
    names.filter((n) => n.startsWith('ersi_')),
    ['ersi_plan', 'ersi_show_draft', 'ersi_draft_remove', 'ersi_draft_add', 'ersi_status', 'ersi_report', 'ersi_wbterm', 'ersi_workspace_browser', 'ersi_wbterm_auth'],
  );
  assert.equal(session, record.find((r) => r.session).session);
});

test('prompt streams projected events and persists them to JSONL', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ersi-pihub-2-'));
  const record = [];
  const hub = createPiHub({ stateRoot: root, user: 'admin', bindings: fakeBindings(record) });
  const events = [];
  for await (const ev of hub.prompt('chat-1', 'hello')) events.push(ev);
  const kinds = events.map((e) => e.kind);
  assert.ok(kinds.includes('user'), 'user message first');
  const deltas = events.filter((e) => e.kind === 'assistant' && e.payload.delta).map((e) => e.payload.delta);
  assert.deepEqual(deltas, ['hi ', 'there']);
  const done = events.filter((e) => e.kind === 'assistant' && e.payload.done);
  assert.equal(done.length, 1, 'turn done marker emitted');
  const file = join(root, 'web', 'chats', 'admin', 'chat-1.jsonl');
  assert.ok(existsSync(file));
  const lines = readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, events.length, 'all events persisted');
  assert.equal(JSON.parse(lines[0]).kind, 'user');
});

test('same chatId reuses the session; disposeChat disposes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ersi-pihub-3-'));
  const record = [];
  const hub = createPiHub({ stateRoot: root, user: 'admin', bindings: fakeBindings(record) });
  const s1 = await hub.ensureChat('chat-1');
  const s2 = await hub.ensureChat('chat-1');
  assert.equal(s1, s2, 'session reused');
  const createCalls = record.filter((r) => r.session).length;
  assert.equal(createCalls, 1, 'createSession called once');
  await hub.disposeChat('chat-1');
  assert.equal(s1.isDisposed(), true);
});

test('tool events projected from SDK tool_execution_start / tool_execution_end', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ersi-pihub-4-'));
  const record = [];
  const bindings = fakeBindings(record);
  const hub = createPiHub({ stateRoot: root, user: 'admin', bindings });
  // 自定义 prompt 行为：真实 SDK 会话事件（tool_execution_start / tool_execution_end / agent_settled）
  const session = await hub.ensureChat('chat-1');
  session.prompt = async () => {
    session.emit({ type: 'tool_execution_start', toolName: 'ersi_status', toolCallId: 't1', args: { runId: 'r1' } });
    session.emit({
      type: 'tool_execution_end',
      toolCallId: 't1',
      toolName: 'ersi_status',
      result: { content: [{ type: 'text', text: 'running' }] },
      durationMs: 3200,
      isError: false,
    });
    session.emit({ type: 'agent_settled' });
  };
  const events = [];
  for await (const ev of hub.prompt('chat-1', 'status?')) events.push(ev);
  const start = events.find((e) => e.kind === 'tool' && e.payload.phase === 'start');
  const result = events.find((e) => e.kind === 'tool' && e.payload.phase === 'result');
  assert.ok(start, 'tool start projected');
  assert.equal(start.payload.name, 'ersi_status');
  assert.ok(result, 'tool result projected from tool_execution_end');
  assert.equal(result.payload.text, 'running');
  assert.equal(result.payload.name, 'ersi_status', 'toolName carried by end event');
  assert.equal(result.payload.durationMs, 3200, 'SDK duration passed through');
  assert.equal(result.payload.isError, false);
  const done = events.filter((e) => e.kind === 'assistant' && e.payload.done);
  assert.equal(done.length, 1, 'done only at agent_settled');
});

test('busy session: prompt queued with streamingBehavior followUp instead of throwing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ersi-pihub-busy-'));
  const record = [];
  const hub = createPiHub({ stateRoot: root, user: 'admin', bindings: fakeBindings(record) });
  const session = await hub.ensureChat('chat-1');
  session.isStreaming = true;
  let call = null;
  session.prompt = async (text, options) => {
    call = { text, options };
    session.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'ok' } });
    session.emit({ type: 'agent_settled' });
  };
  const events = [];
  for await (const ev of hub.prompt('chat-1', 'hello')) events.push(ev);
  assert.deepEqual(call, { text: 'hello', options: { streamingBehavior: 'followUp' } }, 'followUp passed when session busy');
  assert.equal(events.filter((e) => e.kind === 'system' && e.payload.error).length, 0, 'no SDK error surfaced');
});

test('busy session: queue notice tells the user the message is queued', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ersi-pihub-busy-note-'));
  const record = [];
  const hub = createPiHub({ stateRoot: root, user: 'admin', bindings: fakeBindings(record) });
  const session = await hub.ensureChat('chat-1');
  session.isStreaming = true;
  session.prompt = async () => {
    session.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'ok' } });
    session.emit({ type: 'agent_settled' });
  };
  const events = [];
  for await (const ev of hub.prompt('chat-1', 'hello')) events.push(ev);
  const notice = events.find((e) => e.kind === 'system' && e.payload.note);
  assert.ok(notice, 'queue notice emitted');
  assert.ok(notice.payload.note.includes('排队'), 'queueing explained to user');
});

test('already-processing rejection: raw SDK error translated to friendly Chinese with retry', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ersi-pihub-busy-err-'));
  const record = [];
  const hub = createPiHub({ stateRoot: root, user: 'admin', bindings: fakeBindings(record) });
  const session = await hub.ensureChat('chat-1');
  session.prompt = async () => {
    throw new Error("Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.");
  };
  const events = [];
  for await (const ev of hub.prompt('chat-1', 'hello')) events.push(ev);
  const err = events.find((e) => e.kind === 'system' && e.payload.error);
  assert.ok(err, 'system error emitted');
  assert.ok(err.payload.error.includes('会话'), 'friendly Chinese message');
  assert.ok(!err.payload.error.includes('streamingBehavior'), 'raw SDK error not leaked to user');
  assert.equal(err.payload.retryable, true, 'retry affordance');
});

test('pauseChat: busy session → abort called, queue note, done carries paused flag', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ersi-pihub-pause-'));
  const record = [];
  const hub = createPiHub({ stateRoot: root, user: 'admin', bindings: fakeBindings(record) });
  const session = await hub.ensureChat('chat-1');
  session.isStreaming = true;
  session.prompt = async () => {}; // 不发事件：由测试手动控制收尾
  const gen = hub.prompt('chat-1', 'hello');
  await gen.next(); // 用户事件
  assert.equal(await hub.pauseChat('chat-1'), true);
  session.emit({ type: 'agent_settled' });
  const events = [];
  for await (const ev of gen) events.push(ev);
  assert.ok(record.some((r) => r && r.abort === true), 'session.abort called');
  const note = events.find((e) => e.kind === 'system' && e.payload.note);
  assert.ok(note, 'queue note emitted');
  assert.ok(note.payload.note.includes('已暂停'), 'note wording');
  const done = events.find((e) => e.kind === 'assistant' && e.payload.done);
  assert.equal(done.payload.paused, true, 'done carries paused flag');
});

test('pauseChat: idle session → false, no abort', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ersi-pihub-pause-idle-'));
  const record = [];
  const hub = createPiHub({ stateRoot: root, user: 'admin', bindings: fakeBindings(record) });
  await hub.ensureChat('chat-1'); // isStreaming=false
  assert.equal(await hub.pauseChat('chat-1'), false);
  assert.ok(!record.some((r) => r && r.abort === true), 'abort not called');
  assert.equal(await hub.pauseChat('chat-99'), false, 'unknown chat → false');
});

test('next prompt resets the paused flag: done carries paused=false', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ersi-pihub-pause-reset-'));
  const record = [];
  const hub = createPiHub({ stateRoot: root, user: 'admin', bindings: fakeBindings(record) });
  const session = await hub.ensureChat('chat-1');
  // 第一轮：忙态 → 暂停
  session.isStreaming = true;
  session.prompt = async () => {};
  let gen = hub.prompt('chat-1', 'first');
  await gen.next();
  assert.equal(await hub.pauseChat('chat-1'), true);
  session.emit({ type: 'agent_settled' });
  const ev1 = [];
  for await (const ev of gen) ev1.push(ev);
  assert.equal(ev1.find((e) => e.kind === 'assistant' && e.payload.done).payload.paused, true);
  // 第二轮：空闲，手动发事件
  session.isStreaming = false;
  session.prompt = async () => {
    session.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'ok' } });
    session.emit({ type: 'agent_settled' });
  };
  const ev2 = [];
  for await (const ev of hub.prompt('chat-1', 'second')) ev2.push(ev);
  assert.equal(ev2.find((e) => e.kind === 'assistant' && e.payload.done).payload.paused, false, 'paused flag reset for next turn');
});

test('pause during zero-output turn: no false model-failure error, only note + done', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ersi-pihub-pause-zero-'));
  const record = [];
  const hub = createPiHub({ stateRoot: root, user: 'admin', bindings: fakeBindings(record) });
  const session = await hub.ensureChat('chat-1');
  session.isStreaming = true;
  session.prompt = async () => {}; // 零输出：不发任何事件
  const gen = hub.prompt('chat-1', 'hello');
  await gen.next();
  assert.equal(await hub.pauseChat('chat-1'), true);
  session.emit({ type: 'agent_settled' });
  const events = [];
  for await (const ev of gen) events.push(ev);
  const err = events.find((e) => e.kind === 'system' && e.payload.error);
  assert.equal(err, undefined, 'paused zero-output turn must not emit model-failure error');
  const note = events.find((e) => e.kind === 'system' && e.payload.note);
  assert.ok(note && note.payload.note.includes('已暂停'), 'pause note emitted');
  const done = events.find((e) => e.kind === 'assistant' && e.payload.done);
  assert.equal(done.payload.paused, true, 'done carries paused flag');
});

test('empty-run detection: no text + no tools + stopReason=error → visible system error event with real cause', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ersi-pihub-5-'));
  const record = [];
  const bindings = fakeBindings(record);
  const hub = createPiHub({ stateRoot: root, user: 'admin', bindings });
  const session = await hub.ensureChat('chat-1');
  session.prompt = async () => {
    // 模拟真实故障：两次空回复（403 Forbidden）后 settle，无文本无工具
    const errMsg = '403: {"message":"Forbidden: Antigravity ... Terms of Service"}';
    session.emit({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: errMsg, model: 'wizard-local/gemini-4-neon' } });
    session.emit({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: errMsg, model: 'wizard-local/gemini-4-neon' } });
    session.emit({ type: 'agent_settled' });
  };
  const events = [];
  for await (const ev of hub.prompt('chat-1', 'hello')) events.push(ev);
  const err = events.find((e) => e.kind === 'system');
  assert.ok(err, 'system error event emitted on empty run');
  assert.ok(err.payload.error.includes('2 次'), 'error count included');
  assert.ok(err.payload.error.includes('Forbidden'), 'real cause surfaced (errorMessage snippet)');
  assert.ok(err.payload.error.includes('wizard-local/gemini-4-neon'), 'model id shown');
  assert.ok(err.payload.error.includes('ERSI_WEB_MODEL'), 'switch-model guidance included');
  assert.ok(err.payload.retryable === true, 'retry affordance flag');
  const done = events.filter((e) => e.kind === 'assistant' && e.payload.done);
  assert.equal(done.length, 1, 'turn still settles');
});

test('hub model passthrough: model option reaches session creation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ersi-pihub-6-'));
  const record = [];
  const hub = createPiHub({ stateRoot: root, user: 'admin', bindings: fakeBindings(record), model: 'wizard-local/gpt-6-luna' });
  await hub.ensureChat('chat-1');
  const create = record[0]; // fakeBindings 第一条记录即 createSession 的 opts
  assert.equal(create.model, 'wizard-local/gpt-6-luna', 'model spec passed to bindings');
});

test('resolveWebModel: unknown model resolves to null (falls back to default)', async () => {
  const { resolveWebModel } = await import('../src/web/pi-hub.ts');
  assert.equal(await resolveWebModel('bogus-provider/definitely-not-a-model'), null);
});

test('network-error hint: DNS/connection failures get a network diagnosis line', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ersi-pihub-7-'));
  const record = [];
  const hub = createPiHub({ stateRoot: root, user: 'admin', bindings: fakeBindings(record) });
  const session = await hub.ensureChat('chat-1');
  session.prompt = async () => {
    session.emit({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Connection error.: getaddrinfo ENOTFOUND huu.dqy.ink', model: 'wizard-local/deepseek-v4.1-flash' } });
    session.emit({ type: 'agent_settled' });
  };
  const events = [];
  for await (const ev of hub.prompt('chat-1', 'hello')) events.push(ev);
  const err = events.find((e) => e.kind === 'system');
  assert.ok(err.payload.error.includes('网络/DNS'), 'network diagnosis surfaced for ENOTFOUND');
});

test('turn tokens: message_end usage totalTokens summed into done payload', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ersi-pihub-8-'));
  const record = [];
  const hub = createPiHub({ stateRoot: root, user: 'admin', bindings: fakeBindings(record) });
  const session = await hub.ensureChat('chat-1');
  session.prompt = async () => {
    session.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'ok' } });
    session.emit({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'end_turn', usage: { totalTokens: 4211 } } });
    session.emit({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'end_turn', usage: { totalTokens: 4995 } } });
    session.emit({ type: 'agent_settled' });
  };
  const events = [];
  for await (const ev of hub.prompt('chat-1', 'hello')) events.push(ev);
  const done = events.filter((e) => e.kind === 'assistant' && e.payload.done);
  assert.equal(done.length, 1, 'single done event');
  assert.equal(done[0].payload.tokens, 9206, 'usage summed across requests');
});

test('ERSI_CHAT_GUIDE anti-wandering rules: wbterm path known, no playwright scripts, no blind retries', () => {
  assert.ok(ERSI_CHAT_GUIDE.includes('$LLM_RSI/bin/wbterm'), 'wbterm location stated');
  assert.ok(ERSI_CHAT_GUIDE.includes('不要用 which/find'), 'no binary hunting');
  assert.ok(ERSI_CHAT_GUIDE.includes('不要自己写 playwright'), 'no ad-hoc playwright scripts');
  assert.ok(ERSI_CHAT_GUIDE.includes('不要连续盲目重试'), 'analyze before retry');
  assert.ok(ERSI_CHAT_GUIDE.includes('最终答复必须用 markdown 结构化'), 'structured final answer required');
  assert.ok(ERSI_CHAT_GUIDE.includes('禁止大段裸文本'), 'no bare text dumps');
  assert.ok(ERSI_CHAT_GUIDE.includes('files list'), 'wbterm subcommands listed');
  assert.ok(ERSI_CHAT_GUIDE.includes('files download'), 'wbterm file actions listed');
  assert.ok(ERSI_CHAT_GUIDE.includes('不要对未知子命令'), 'no blind --help probing');
  // 人格：通用 Pi 助手，非 E-RSI 客服
  assert.ok(ERSI_CHAT_GUIDE.includes('通用'), 'general assistant persona');
  assert.ok(ERSI_CHAT_GUIDE.includes('不要主动罗列'), 'no unsolicited capability dump');
  assert.ok(ERSI_CHAT_GUIDE.includes('简短自然'), 'casual replies stay short and natural');
});

test('ERSI_CHAT_GUIDE choices protocol: option-card JSON fence contract documented', () => {
  assert.ok(ERSI_CHAT_GUIDE.includes('choices'), 'choices fence named');
  assert.ok(ERSI_CHAT_GUIDE.includes('recommended'), 'recommended field documented');
  assert.ok(ERSI_CHAT_GUIDE.includes('allowCustom'), 'custom answer field documented');
  assert.ok(ERSI_CHAT_GUIDE.includes('选项卡'), 'frontend rendering behavior documented');
});

test('stopChat: busy → clearQueue+abort+停止提示事件，返回 true', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ersi-pihub-stop-'));
  const record = [];
  const hub = createPiHub({ stateRoot: root, user: 'admin', bindings: fakeBindings(record) });
  const session = await hub.ensureChat('chat-1');
  session.isStreaming = true;
  const stopped = await hub.stopChat('chat-1');
  assert.equal(stopped, true);
  assert.ok(record.some((r) => r && r.clearQueue === true), 'clearQueue called');
  assert.ok(record.some((r) => r && r.abort === true), 'abort called');
  const file = join(root, 'web', 'chats', 'admin', 'chat-1.jsonl');
  const lines = readFileSync(file, 'utf8').trim().split('\n');
  const last = JSON.parse(lines[lines.length - 1]);
  assert.equal(last.kind, 'system');
  assert.ok(last.payload.note.includes('已停止'), 'stop note persisted');
});

test('stopChat 并发隔离: 停 chat-A 不动 chat-B（B 仍 busy、无 abort 记录）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ersi-pihub-stop-iso-'));
  const record = [];
  const hub = createPiHub({ stateRoot: root, user: 'admin', bindings: fakeBindings(record) });
  const a = await hub.ensureChat('chat-a');
  const b = await hub.ensureChat('chat-b');
  a.isStreaming = true;
  b.isStreaming = true;
  a.clearQueue = () => {
    record.push({ clearQueue: 'A' });
    return { steering: [], followUp: [] };
  };
  a.abort = async () => {
    record.push({ abort: 'A' });
  };
  b.clearQueue = () => {
    record.push({ clearQueue: 'B' });
    return { steering: [], followUp: [] };
  };
  b.abort = async () => {
    record.push({ abort: 'B' });
  };
  assert.equal(await hub.stopChat('chat-a'), true);
  assert.ok(record.some((r) => r && r.clearQueue === 'A'), 'A cleared');
  assert.ok(record.some((r) => r && r.abort === 'A'), 'A aborted');
  assert.ok(!record.some((r) => r && r.clearQueue === 'B'), 'B queue untouched');
  assert.ok(!record.some((r) => r && r.abort === 'B'), 'B not aborted');
  const bStatus = hub.chatStatus('chat-b');
  assert.equal(bStatus.busy, true, 'B still busy');
  // 模拟 SDK abort 后空闲：A 的停止后状态 → 空闲
  a.isStreaming = false;
  a.pendingMessageCount = 0;
  assert.equal(hub.chatStatus('chat-a').busy, false, 'A stopped → idle');
});

test('stopChat: 空闲/未知 → false，不调 clearQueue/abort', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ersi-pihub-stop-idle-'));
  const record = [];
  const hub = createPiHub({ stateRoot: root, user: 'admin', bindings: fakeBindings(record) });
  await hub.ensureChat('chat-1'); // isStreaming=false, pendingMessageCount=0
  assert.equal(await hub.stopChat('chat-1'), false);
  assert.equal(await hub.stopChat('chat-99'), false, 'unknown chat → false');
  assert.ok(!record.some((r) => r && (r.clearQueue || r.abort)), 'no stop machinery invoked');
});

test('stopChat 后排队消息不再续跑: clearQueue 先于 abort，排队文本永不执行', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ersi-pihub-stop-queue-'));
  const record = [];
  const hub = createPiHub({ stateRoot: root, user: 'admin', bindings: fakeBindings(record) });
  const session = await hub.ensureChat('chat-1');
  session.prompt = async (text, options) => {
    if (options?.streamingBehavior) {
      record.push({ queued: text });
      return;
    }
    record.push({ executed: text });
    session.emit({ type: 'tool_execution_start', toolName: 'bash', toolCallId: 't1', args: {} }); // 首轮有事件，流不结束
  };
  const gen1 = hub.prompt('chat-1', 'first');
  await gen1.next(); // user 事件
  await gen1.next(); // 驱动生成器执行 prompt('first')（非排队），返回 tool start
  session.isStreaming = true; // SDK 进入流式
  const gen2 = hub.prompt('chat-1', 'second');
  await gen2.next(); // user 事件
  await gen2.next(); // 排队提示；prompt('second') 以 followUp 入队
  assert.ok(record.some((r) => r && r.executed === 'first'), 'first executed normally');
  assert.ok(record.some((r) => r && r.queued === 'second'), 'second queued via followUp');
  assert.equal(await hub.stopChat('chat-1'), true);
  const clearIdx = record.findIndex((r) => r && r.clearQueue === true);
  const abortIdx = record.findIndex((r) => r && r.abort === true);
  assert.ok(clearIdx !== -1 && abortIdx !== -1 && clearIdx < abortIdx, 'clearQueue before abort');
  assert.ok(!record.some((r) => r && r.executed === 'second'), 'queued message never executed');
  // 收尾：abort 后的 settle 结束两个流
  session.isStreaming = false;
  session.emit({ type: 'agent_settled' });
  const ev1 = [];
  for await (const ev of gen1) ev1.push(ev);
  assert.ok(ev1.some((e) => e.kind === 'system' && e.payload.note?.includes('已停止')), 'stop note delivered');
  assert.ok(ev1.some((e) => e.kind === 'assistant' && e.payload.done), 'turn settles after stop');
  assert.ok(!ev1.some((e) => e.kind === 'system' && e.payload.error), '停止的中止轮零输出不算模型失败');
  const ev2 = [];
  for await (const ev of gen2) ev2.push(ev);
  assert.ok(!ev2.some((e) => e.kind === 'system' && e.payload.error), 'no error for the stopped queue');
});

test('chatStatus: 忙时段累计，排队消息到来不断档，空闲清表', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ersi-pihub-status-'));
  const record = [];
  const hub = createPiHub({ stateRoot: root, user: 'admin', bindings: fakeBindings(record) });
  const session = await hub.ensureChat('chat-1');
  assert.deepEqual(hub.chatStatus('chat-1'), { busy: false, steps: 0, startedAtMs: null }, 'idle before any prompt');
  session.prompt = async (text, options) => {
    if (options?.streamingBehavior) {
      record.push({ queued: text });
      return;
    }
    session.isStreaming = true; // SDK 进入流式
    session.emit({ type: 'tool_execution_start', toolName: 'bash', toolCallId: 't1', args: {} });
  };
  const gen = hub.prompt('chat-1', 'first');
  await gen.next(); // user 事件
  await gen.next(); // 驱动生成器执行 prompt('first') → tool start 事件
  const s1 = hub.chatStatus('chat-1');
  assert.equal(s1.busy, true);
  assert.equal(s1.steps, 1, 'busy 时段累加工具步数');
  assert.ok(Number.isFinite(s1.startedAtMs), '起表于空闲→忙');
  // 排队第二条：不断档
  const gen2 = hub.prompt('chat-1', 'second');
  await gen2.next(); // user 事件
  await gen2.next(); // 排队提示
  const s2 = hub.chatStatus('chat-1');
  assert.equal(s2.busy, true);
  assert.equal(s2.steps, 1, '排队到来不归零');
  // 空闲：settle + 无排队 → 清表
  session.isStreaming = false;
  session.pendingMessageCount = 0;
  session.emit({ type: 'agent_settled' });
  assert.deepEqual(hub.chatStatus('chat-1'), { busy: false, steps: 0, startedAtMs: null }, 'settle 后清表');
  // 排空两个流（防悬挂）
  const ev1 = [];
  for await (const ev of gen) ev1.push(ev);
  const ev2 = [];
  for await (const ev of gen2) ev2.push(ev);
});

test('done 事件带 steps 与 durationMs；排队提示带 queued:true', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ersi-pihub-done-'));
  const record = [];
  const hub = createPiHub({ stateRoot: root, user: 'admin', bindings: fakeBindings(record) });
  const session = await hub.ensureChat('chat-1');
  session.isStreaming = true; // 忙态 → 排队路径
  session.prompt = async (text, options) => {
    record.push({ options });
    session.emit({ type: 'tool_execution_start', toolName: 'bash', toolCallId: 't1', args: {} });
    session.emit({ type: 'tool_execution_start', toolName: 'read', toolCallId: 't2', args: {} });
    session.emit({ type: 'agent_settled' });
  };
  const events = [];
  for await (const ev of hub.prompt('chat-1', 'hello')) events.push(ev);
  const done = events.find((e) => e.kind === 'assistant' && e.payload.done);
  assert.equal(done.payload.steps, 2, 'done carries tool step count');
  assert.ok(typeof done.payload.durationMs === 'number' && done.payload.durationMs >= 0, 'done carries duration');
  const notice = events.find((e) => e.kind === 'system' && e.payload.note);
  assert.equal(notice.payload.queued, true, 'queue notice carries queued marker');
});

test('prompt 异常结束 → busy 清表，下一轮忙时段重新起表（不沿用旧值）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ersi-pihub-busyclear-'));
  const record = [];
  const hub = createPiHub({ stateRoot: root, user: 'admin', bindings: fakeBindings(record) });
  const session = await hub.ensureChat('chat-1');
  // 第一轮：执行中异常结束（tool start 后 reject）
  session.prompt = async () => {
    session.isStreaming = true;
    session.emit({ type: 'tool_execution_start', toolName: 'bash', toolCallId: 't1', args: {} });
    throw new Error('no model configured');
  };
  const events = [];
  for await (const ev of hub.prompt('chat-1', 'first')) events.push(ev);
  assert.ok(events.some((e) => e.kind === 'system' && e.payload.error), 'error surfaced');
  session.isStreaming = false; // SDK 回到空闲
  await new Promise((r) => setTimeout(r, 30));
  // 第二轮：新忙时段必须重新起表
  const t0 = Date.now();
  session.prompt = async () => {
    session.isStreaming = true;
    session.emit({ type: 'tool_execution_start', toolName: 'bash', toolCallId: 't2', args: {} });
  };
  const gen2 = hub.prompt('chat-1', 'second');
  await gen2.next(); // user 事件
  await gen2.next(); // tool start 事件
  const s = hub.chatStatus('chat-1');
  assert.equal(s.busy, true);
  assert.ok(s.startedAtMs >= t0, '新忙时段起表于第二轮开始，而非沿用异常轮的旧起点');
});

test('pauseChat: 忙且存在排队 → 同样清空排队（暂停后旧排队消息不复活）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ersi-pihub-pausequeue-'));
  const record = [];
  const hub = createPiHub({ stateRoot: root, user: 'admin', bindings: fakeBindings(record) });
  const session = await hub.ensureChat('chat-1');
  session.isStreaming = true;
  session.pendingMessageCount = 1;
  assert.equal(await hub.pauseChat('chat-1'), true);
  assert.ok(record.some((r) => r && r.clearQueue === true), 'pause clears the queue too');
});

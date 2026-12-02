// Pi 会话中枢：SDK 注入化、会话白名单钉死、事件投影 + 落盘。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createPiHub } from '../src/web/pi-hub.ts';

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

test('ensureChat pins sessionDir/cwd/noTools and registers only jail + ersi tools', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ersi-pihub-'));
  const record = [];
  const hub = createPiHub({ stateRoot: root, user: 'admin', bindings: fakeBindings(record) });
  const session = await hub.ensureChat('chat-1');
  const [opts] = record;
  assert.equal(opts.sessionDir, join(root, 'web', 'pi-sessions', 'admin', 'chat-1'));
  assert.equal(opts.cwd, repoRoot);
  assert.equal(opts.noTools, 'builtin', 'builtin read/bash/edit/write disabled');
  const names = opts.customTools.map((t) => t.name);
  assert.deepEqual(opts.tools, names, 'explicit allowlist pins exactly the 10 custom tools');
  assert.deepEqual(
    names.filter((n) => n.startsWith('ersi_')),
    ['ersi_read', 'ersi_grep', 'ersi_find', 'ersi_ls', 'ersi_plan', 'ersi_show_draft', 'ersi_draft_remove', 'ersi_draft_add', 'ersi_status', 'ersi_report'],
  );
  assert.ok(!names.includes('read') && !names.includes('bash') && !names.includes('edit') && !names.includes('write'));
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

test('tool events projected from SDK tool_execution_start / tool_result', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ersi-pihub-4-'));
  const record = [];
  const bindings = fakeBindings(record);
  const hub = createPiHub({ stateRoot: root, user: 'admin', bindings });
  // 自定义 prompt 行为：真实 SDK 事件名（tool_execution_start / tool_result / agent_settled）
  const session = await hub.ensureChat('chat-1');
  session.prompt = async () => {
    session.emit({ type: 'tool_execution_start', toolName: 'ersi_status', toolCallId: 't1', args: { runId: 'r1' } });
    session.emit({ type: 'tool_result', toolCallId: 't1', content: [{ type: 'text', text: 'running' }] });
    session.emit({ type: 'agent_settled' });
  };
  const events = [];
  for await (const ev of hub.prompt('chat-1', 'status?')) events.push(ev);
  const start = events.find((e) => e.kind === 'tool' && e.payload.phase === 'start');
  const result = events.find((e) => e.kind === 'tool' && e.payload.phase === 'result');
  assert.ok(start, 'tool start projected');
  assert.equal(start.payload.name, 'ersi_status');
  assert.ok(result, 'tool result projected');
  assert.equal(result.payload.text, 'running');
  assert.equal(result.payload.name, 'ersi_status', 'tool name mapped back from start event');
  const done = events.filter((e) => e.kind === 'assistant' && e.payload.done);
  assert.equal(done.length, 1, 'done only at agent_settled');
});

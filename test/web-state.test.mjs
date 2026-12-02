// web 状态根与 chat 数据面：index.json（原子写）+ 每 chat JSONL 事件日志（分页）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveStateRoot, loadWebIndex, saveWebIndex, webDirs } from '../src/web/webstate.ts';
import { appendChatEvent, readChatEvents, listChats, touchChat } from '../src/web/history.ts';

test('resolveStateRoot: ERSI_STATE_ROOT wins, default ~/.local/state/ersi', () => {
  const custom = '/tmp/ersi-custom-root';
  assert.equal(resolveStateRoot({ ERSI_STATE_ROOT: custom }), custom);
  const def = resolveStateRoot({});
  assert.ok(def.endsWith('/.local/state/ersi'));
});

test('webDirs creates and returns the four web dirs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ersi-webdirs-'));
  const dirs = await webDirs(root);
  assert.equal(dirs.root, join(root, 'web'));
  assert.equal(dirs.sessions, join(root, 'web', 'pi-sessions'));
  assert.equal(dirs.chats, join(root, 'web', 'chats'));
  assert.equal(dirs.jobs, join(root, 'web', 'jobs'));
  for (const d of [dirs.root, dirs.sessions, dirs.chats, dirs.jobs]) assert.ok(existsSync(d));
});

test('loadWebIndex: missing file → default structure; save/load round-trip', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ersi-webindex-'));
  const idx = await loadWebIndex(root);
  assert.deepEqual(idx, { version: 1, users: [], chats: [], jobs: [] });
  idx.users.push('admin');
  idx.chats.push({ chatId: 'c1', user: 'admin', title: 't', createdAt: '2026-12-02T00:00:00Z', updatedAt: '2026-12-02T00:00:00Z' });
  await saveWebIndex(root, idx);
  const again = await loadWebIndex(root);
  assert.deepEqual(again, idx);
  // 落盘文件存在
  assert.ok(existsSync(join(root, 'web', 'index.json')));
});

test('appendChatEvent + readChatEvents: paginated history without dup or reorder', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ersi-chathist-'));
  const events = [];
  for (let i = 1; i <= 60; i += 1) {
    events.push({ kind: 'user', payload: { text: `m${i}` }, at: `2026-12-02T00:${String(i).padStart(2, '0')}:00Z` });
  }
  for (const e of events) await appendChatEvent(root, 'chat-1', 'admin', e);
  const page1 = await readChatEvents(root, 'admin', 'chat-1', { limit: 50 });
  assert.equal(page1.events.length, 50);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.events[0].payload.text, 'm11');
  assert.equal(page1.events[49].payload.text, 'm60');
  assert.equal(page1.events[0].seq, 11);
  const page2 = await readChatEvents(root, 'admin', 'chat-1', { limit: 50, beforeId: page1.nextCursor });
  assert.equal(page2.events.length, 10);
  assert.equal(page2.hasMore, false);
  assert.equal(page2.nextCursor, null);
  assert.equal(page2.events[0].payload.text, 'm1');
  assert.equal(page2.events[9].payload.text, 'm10');
  const all = [...page2.events, ...page1.events].map((e) => e.seq);
  assert.equal(new Set(all).size, 60, 'no duplicates across pages');
});

test('appendChatEvent persists JSONL on disk with seq and at', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ersi-chatfile-'));
  const seq = await appendChatEvent(root, 'chat-1', 'admin', { kind: 'system', payload: { text: 'hi' } });
  assert.equal(seq, 1);
  const file = join(root, 'web', 'chats', 'admin', 'chat-1.jsonl');
  assert.ok(existsSync(file));
  const line = JSON.parse(readFileSync(file, 'utf8').trim());
  assert.equal(line.seq, 1);
  assert.equal(line.kind, 'system');
  assert.ok(line.at);
});

test('listChats returns per-user chats ordered by updatedAt desc', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ersi-chatlist-'));
  const t0 = '2026-12-02T00:00:00Z';
  await touchChat(root, 'admin', 'a', { title: 'A', now: t0 });
  await touchChat(root, 'admin', 'b', { title: 'B', now: '2026-12-02T01:00:00Z' });
  await touchChat(root, 'other', 'x', { title: 'X', now: '2026-12-02T02:00:00Z' });
  await touchChat(root, 'admin', 'a', { now: '2026-12-02T03:00:00Z' }); // bump a to newest
  const chats = await listChats(root, 'admin');
  assert.deepEqual(chats.map((c) => c.chatId), ['a', 'b']);
  assert.equal(chats[0].updatedAt, '2026-12-02T03:00:00Z');
  const others = await listChats(root, 'other');
  assert.deepEqual(others.map((c) => c.chatId), ['x']);
});

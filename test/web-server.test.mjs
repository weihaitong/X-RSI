// HTTP 服务集成：auth/gate/ops/artifacts/SSE 全链路（fake hub + fake spawn + 真实 http）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { newBootSecrets } from '../src/web/auth.ts';
import { createWebServer } from '../src/web/server.ts';
import { loadWebIndex, saveWebIndex } from '../src/web/webstate.ts';
import { sha256Text } from '../src/config.ts';
import { listPendingRuns } from '../src/ops.ts';

const repoRoot = resolve(import.meta.dirname, '..');
const fixtureLlm = resolve(import.meta.dirname, 'fixtures/fake-llm-rsi');

/** 每测试独立的 tmp fake llm-rsi 根（避免与并行进程的 guard 扫描共享 fixtures 目录竞态）。 */
function fakeLlmRoot() {
  const fake = mkdtempSync(join(tmpdir(), 'ersi-srv-llm-'));
  mkdirSync(join(fake, 'config', 'targets'), { recursive: true });
  mkdirSync(join(fake, 'experiments'), { recursive: true });
  writeFileSync(join(fake, 'config', 'targets', 'dsv41flash.yaml'), readFileSync(join(fixtureLlm, 'config', 'targets', 'dsv41flash.yaml')));
  return fake;
}

const CSRF = 'ersi-web';

const openServers = [];
test.afterEach(async () => {
  while (openServers.length > 0) {
    const s = openServers.pop();
    await new Promise((r) => s.close(r));
  }
});

function fakeHub() {
  return {
    ensureChat: async () => ({ prompt: async () => {}, subscribe: () => () => {}, dispose() {} }),
    prompt: async function* (chatId, text) {
      yield { seq: 1, kind: 'user', payload: { text }, at: '2026-12-02T00:00:00Z' };
      yield { seq: 2, kind: 'assistant', payload: { delta: 'ok' }, at: '2026-12-02T00:00:01Z' };
      yield { seq: 3, kind: 'assistant', payload: { delta: '', done: true }, at: '2026-12-02T00:00:02Z' };
    },
    pauseChat: async () => false,
    stopChat: async () => false,
    chatStatus: () => ({ busy: false, steps: 0, startedAtMs: null }),
    disposeChat: async () => {},
  };
}

function setupRunDir(llmRoot, runId, { md } = {}) {
  const runDir = join(llmRoot, 'experiments', runId);
  mkdirSync(runDir, { recursive: true });
  const candidate = { id: 'c1', delta: '--max-num-seqs=224', kind: 'single', pod: 'prefill', engramClass: false, expected: 'x', rationale: 't' };
  writeFileSync(join(runDir, 'workload.json'), '{}');
  writeFileSync(
    join(runDir, 'candidates.draft.json'),
    JSON.stringify({ target: 'dsv41flash', maxRounds: 2, workload: join(runDir, 'workload.json'), candidates: [candidate] }),
  );
  writeFileSync(join(runDir, 'candidates.draft.md'), md ?? '- ✅ c1 --max-num-seqs=224（prefill）— t\n');
  return runDir;
}

async function startServer({ now } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ersi-srv-'));
  const llmRoot = fakeLlmRoot();
  process.env.ERSI_LLM_RSI = llmRoot;
  const secrets = newBootSecrets();
  const spawnLog = [];
  const spawned = [];
  const deps = { hub: fakeHub(), spawnImpl: (cmd, args, opts) => { spawnLog.push({ cmd, args, opts }); const p = { pid: 99999, unref() {} }; spawned.push(p); return p; } };
  if (now) deps.now = now;
  const srv = await createWebServer({ stateRoot: root, secrets, host: '127.0.0.1', port: 0, deps });
  openServers.push(srv.server);
  return { srv, root, llmRoot, secrets, spawnLog, spawned, url: srv.url, deps };
}

async function req(url, { method = 'GET', body, cookie, csrf = true, headers = {} } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = `ersi_session=${cookie}`;
  if (body !== undefined) h['content-type'] = 'application/json';
  if (csrf && method !== 'GET') h['x-requested-with'] = CSRF;
  const res = await fetch(url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // 非 JSON 响应
  }
  return { status: res.status, json, text, setCookie: res.headers.get('set-cookie'), cookies: res.headers.getSetCookie() };
}

function cookieValue(setCookies) {
  const c = (setCookies ?? []).find((s) => s.startsWith('ersi_session='));
  return c ? c.split(';')[0].split('=')[1] : null;
}

async function loginCookie(srv, secrets) {
  const r = await req(`${srv.url}/api/auth/login`, { method: 'POST', body: { token: secrets.token }, csrf: false });
  return cookieValue(r.cookies);
}

/** 直写会话 JSONL 种子（绕过 LLM；登录 user 恒为 admin）。kind 只取 user/tool/system。 */
function seedChat(root, chatId, events) {
  const dir = join(root, 'web', 'chats', 'admin');
  mkdirSync(dir, { recursive: true });
  const lines = events.map((e, i) =>
    JSON.stringify({ seq: i + 1, kind: e.kind, payload: e.payload ?? {}, at: `2026-12-03T00:${String(i).padStart(2, '0')}:00.000Z` }),
  );
  writeFileSync(join(dir, `${chatId}.jsonl`), `${lines.join('\n')}\n`);
}
const U = (t) => ({ kind: 'user', payload: { text: t } });
const T = () => ({ kind: 'tool', payload: { name: 'bash', phase: 'result', text: 'ok' } });

test('login flow: 401 before, wrong token 401, correct token issues cookie', async () => {
  const { srv, secrets } = await startServer();
  const r1 = await req(`${srv.url}/api/chat/sessions`);
  assert.equal(r1.status, 401);
  const r2 = await req(`${srv.url}/api/auth/login`, { method: 'POST', body: { token: 'wrong' }, csrf: false });
  assert.equal(r2.status, 401);
  const r3 = await req(`${srv.url}/api/auth/login`, { method: 'POST', body: { token: secrets.token }, csrf: false });
  assert.equal(r3.status, 200);
  const cookie = cookieValue(r3.cookies);
  assert.ok(cookie, 'cookie issued');
  const r4 = await req(`${srv.url}/api/chat/sessions`, { cookie });
  assert.equal(r4.status, 200);
  // CSRF 缺失 → 403
  const r5 = await req(`${srv.url}/api/ops/run`, { method: 'POST', body: { runId: 'x', gate: 'y' }, cookie, csrf: false });
  assert.equal(r5.status, 403);
});

test('approve content binding: tampered draft → 409; re-confirm → 200 frozen', async () => {
  const { srv, secrets, llmRoot } = await startServer();
  const runId = '20261202-040000-srv';
  setupRunDir(llmRoot, runId);
  const login = await req(`${srv.url}/api/auth/login`, { method: 'POST', body: { token: secrets.token }, csrf: false });
  const cookie = cookieValue(login.cookies);
  const draft = await req(`${srv.url}/api/draft/${runId}`, { cookie });
  assert.equal(draft.status, 200);
  assert.equal(draft.json.payloadHash, sha256Text(draft.json.md));
  const gate = await req(`${srv.url}/api/ops/gate`, { method: 'POST', body: { op: 'approve', runId, payloadHash: draft.json.payloadHash }, cookie });
  assert.equal(gate.status, 200);
  assert.ok(gate.json.gate);
  // 篡改草稿
  writeFileSync(join(llmRoot, 'experiments', runId, 'candidates.draft.md'), '- ✅ c1 --max-num-seqs=224（prefill）— t\n- ✅ c2 hacked\n');
  const tampered = await req(`${srv.url}/api/ops/approve`, { method: 'POST', body: { runId, gate: gate.json.gate }, cookie });
  assert.equal(tampered.status, 409, 'stale draft rejected');
  assert.ok(!existsSync(join(llmRoot, 'experiments', runId, 'plan.json')), 'not frozen');
  // 重新确认 → 冻结
  const draft2 = await req(`${srv.url}/api/draft/${runId}`, { cookie });
  const gate2 = await req(`${srv.url}/api/ops/gate`, { method: 'POST', body: { op: 'approve', runId, payloadHash: draft2.json.payloadHash }, cookie });
  const ok = await req(`${srv.url}/api/ops/approve`, { method: 'POST', body: { runId, gate: gate2.json.gate }, cookie });
  assert.equal(ok.status, 200, ok.text);
  assert.ok(ok.json.digest);
  assert.ok(existsSync(join(llmRoot, 'experiments', runId, 'plan.json')), 'frozen');
});

test('approve with missing/bad/expired gate → 403', async () => {
  let t = 1_700_000_000_000;
  const { srv, secrets, llmRoot } = await startServer({ now: () => t });
  const runId = '20261202-040100-srv';
  setupRunDir(llmRoot, runId);
  const login = await req(`${srv.url}/api/auth/login`, { method: 'POST', body: { token: secrets.token }, csrf: false });
  const cookie = cookieValue(login.cookies);
  const draft = await req(`${srv.url}/api/draft/${runId}`, { cookie });
  const gate = await req(`${srv.url}/api/ops/gate`, { method: 'POST', body: { op: 'approve', runId, payloadHash: draft.json.payloadHash }, cookie });
  const missing = await req(`${srv.url}/api/ops/approve`, { method: 'POST', body: { runId }, cookie });
  assert.equal(missing.status, 403);
  const bad = await req(`${srv.url}/api/ops/approve`, { method: 'POST', body: { runId, gate: 'garbage.token' }, cookie });
  assert.equal(bad.status, 403);
  t += 11 * 60_000; // 超过 10 分钟 TTL
  const expired = await req(`${srv.url}/api/ops/approve`, { method: 'POST', body: { runId, gate: gate.json.gate }, cookie });
  assert.equal(expired.status, 403);
});

test('artifact route: whitelist enforced, traversal blocked', async () => {
  const { srv, secrets, llmRoot } = await startServer();
  const runId = '20261202-040200-srv';
  const runDir = setupRunDir(llmRoot, runId);
  writeFileSync(join(runDir, 'SUMMARY.md'), '# summary');
  const login = await req(`${srv.url}/api/auth/login`, { method: 'POST', body: { token: secrets.token }, csrf: false });
  const cookie = cookieValue(login.cookies);
  const ok = await req(`${srv.url}/api/artifacts/${runId}/SUMMARY.md`, { cookie });
  assert.equal(ok.status, 200);
  assert.ok(ok.text.includes('# summary'));
  const notWhitelisted = await req(`${srv.url}/api/artifacts/${runId}/candidates.draft.md`, { cookie });
  assert.equal(notWhitelisted.status, 404);
  const traversal = await req(`${srv.url}/api/artifacts/${runId}/..%2f..%2fetc%2fpasswd`, { cookie });
  assert.equal(traversal.status, 404);
  const escape = await req(`${srv.url}/api/artifacts/${runId}/%2e%2e%2fplan.json`, { cookie });
  assert.equal(escape.status, 404);
  // 符号链接逃逸：SUMMARY.md → 目录外文件 → 404
  writeFileSync(join(llmRoot, 'outside-secret.txt'), 'secret');
  rmSync(join(runDir, 'SUMMARY.md'));
  symlinkSync(join(llmRoot, 'outside-secret.txt'), join(runDir, 'SUMMARY.md'));
  const sym = await req(`${srv.url}/api/artifacts/${runId}/SUMMARY.md`, { cookie });
  assert.equal(sym.status, 404, 'symlink escape blocked');
  rmSync(join(llmRoot, 'outside-secret.txt'));
});

test('chat messages: SSE frames with v:1 envelope; history pagination shape', async () => {
  const { srv, secrets } = await startServer();
  const login = await req(`${srv.url}/api/auth/login`, { method: 'POST', body: { token: secrets.token }, csrf: false });
  const cookie = cookieValue(login.cookies);
  const res = await fetch(`${srv.url}/api/chat/messages`, {
    method: 'POST',
    headers: { cookie: `ersi_session=${cookie}`, 'content-type': 'application/json', 'x-requested-with': CSRF },
    body: JSON.stringify({ chatId: 'c1', message: 'hi' }),
  });
  assert.equal(res.status, 200);
  assert.ok(res.headers.get('content-type').includes('text/event-stream'));
  const text = await res.text();
  const frames = text.split('\n\n').filter((f) => f.startsWith('data: ')).map((f) => JSON.parse(f.slice(6)));
  assert.ok(frames.length >= 3);
  assert.equal(frames[0].v, 1);
  assert.equal(frames[0].kind, 'system');
  assert.equal(frames[0].payload.chatId, 'c1', 'first frame echoes chatId');
  assert.ok(!frames.some((f) => f.kind === 'user'), 'user event not relayed (client already rendered it — no double display)');
  assert.ok(frames.some((f) => f.kind === 'assistant'), 'assistant frames relayed');
  const hist = await req(`${srv.url}/api/chat/sessions/c1/messages?limit=50`, { cookie });
  assert.equal(hist.status, 200);
  assert.ok(Array.isArray(hist.json.messages));
  assert.equal(typeof hist.json.hasMore, 'boolean');
  assert.equal(hist.json.nextCursor === null || typeof hist.json.nextCursor === 'number', true);
});

test('chat events endpoint: appends client-side events (URL opens) to history', async () => {
  const { srv, secrets } = await startServer();
  const login = await req(`${srv.url}/api/auth/login`, { method: 'POST', body: { token: secrets.token }, csrf: false });
  const cookie = cookieValue(login.cookies);
  // 无 chatId → 服务端分配并回传
  const r1 = await req(`${srv.url}/api/chat/events`, { method: 'POST', body: { kind: 'user', payload: { text: 'https://nfmc.pingan.com.cn/' } }, cookie });
  assert.equal(r1.status, 200, r1.text);
  const chatId = r1.json.chatId;
  assert.ok(/^[0-9a-f-]{36}$/.test(chatId), 'chatId assigned');
  assert.equal(typeof r1.json.seq, 'number');
  // 同会话追加第二条，分页可见且顺序正确
  const r2 = await req(`${srv.url}/api/chat/events`, { method: 'POST', body: { chatId, kind: 'user', payload: { text: 'https://example.com/' } }, cookie });
  assert.equal(r2.status, 200);
  const hist = await req(`${srv.url}/api/chat/sessions/${chatId}/messages?limit=50`, { cookie });
  const texts = hist.json.messages.map((m) => m.payload.text);
  assert.deepEqual(texts, ['https://nfmc.pingan.com.cn/', 'https://example.com/']);
  // 未登录 → 401；非法 kind → 400
  const anon = await req(`${srv.url}/api/chat/events`, { method: 'POST', body: { kind: 'user', payload: { text: 'x' } } });
  assert.equal(anon.status, 401);
  const badKind = await req(`${srv.url}/api/chat/events`, { method: 'POST', body: { chatId, kind: 'exec', payload: { text: 'x' } }, cookie });
  assert.equal(badKind.status, 400);
});

test('chat messages without chatId: server assigns one and echoes it in first frame', async () => {
  const { srv, secrets } = await startServer();
  const login = await req(`${srv.url}/api/auth/login`, { method: 'POST', body: { token: secrets.token }, csrf: false });
  const cookie = cookieValue(login.cookies);
  const res = await fetch(`${srv.url}/api/chat/messages`, {
    method: 'POST',
    headers: { cookie: `ersi_session=${cookie}`, 'content-type': 'application/json', 'x-requested-with': CSRF },
    body: JSON.stringify({ message: 'hi' }),
  });
  const text = await res.text();
  const frames = text.split('\n\n').filter((f) => f.startsWith('data: ')).map((f) => JSON.parse(f.slice(6)));
  const chatId = frames[0].payload.chatId;
  assert.ok(/^[0-9a-f-]{36}$/.test(chatId), 'server-assigned chatId');
  // 后续消息带同一 chatId → 同一会话
  const res2 = await fetch(`${srv.url}/api/chat/messages`, {
    method: 'POST',
    headers: { cookie: `ersi_session=${cookie}`, 'content-type': 'application/json', 'x-requested-with': CSRF },
    body: JSON.stringify({ chatId, message: 'again' }),
  });
  assert.equal(res2.status, 200);
});

test('run endpoint: gate required, spawns job with LLM_RSI env', async () => {
  const { srv, secrets, spawnLog, root, llmRoot } = await startServer();
  const runId = '20261202-040300-srv';
  const runDir = setupRunDir(llmRoot, runId);
  // 冻结：写 plan.json（auto 模式，isolated 档案）
  const plan = {
    runId, target: 'dsv41flash', mode: 'auto', candidates: [{ id: 'c1', delta: '--max-num-seqs=224', kind: 'single', pod: 'prefill' }],
    maxRounds: 2, workloadPath: join(runDir, 'workload.json'), window: { start: '00:00', end: '24:00' },
    yamlSha256: 'x', digest: 'y',
  };
  writeFileSync(join(runDir, 'plan.json'), JSON.stringify(plan));
  const login = await req(`${srv.url}/api/auth/login`, { method: 'POST', body: { token: secrets.token }, csrf: false });
  const cookie = cookieValue(login.cookies);
  // run gate 绑定 plan.json 原文哈希
  const planHash = sha256Text(readFileSync(join(runDir, 'plan.json'), 'utf8'));
  const gate = await req(`${srv.url}/api/ops/gate`, { method: 'POST', body: { op: 'run', runId, payloadHash: planHash }, cookie });
  const r = await req(`${srv.url}/api/ops/run`, { method: 'POST', body: { runId, gate: gate.json.gate }, cookie });
  assert.equal(r.status, 200, r.text);
  assert.equal(spawnLog.length, 1);
  assert.deepEqual(spawnLog[0].args.slice(-4), ['run', '--plan', runId, '--auto']);
  assert.equal(spawnLog[0].opts.env.LLM_RSI, llmRoot);
  const idx = await loadWebIndex(root);
  assert.equal(idx.jobs.length, 1);
});

test('status endpoint: read-only snapshot; invalid runId rejected', async () => {
  const { srv, secrets, llmRoot } = await startServer();
  const runId = '20261202-040400-srv';
  const runDir = setupRunDir(llmRoot, runId);
  writeFileSync(join(runDir, 'plan.json'), '{}');
  writeFileSync(join(runDir, 'state.json'), JSON.stringify({ runId, phase: 'running', round: 1, step: 'apply', queue: [], winsInARow: {}, pendingConfirm: null, rounds: [], paused: null }));
  const login = await req(`${srv.url}/api/auth/login`, { method: 'POST', body: { token: secrets.token }, csrf: false });
  const cookie = cookieValue(login.cookies);
  const s = await req(`${srv.url}/api/ops/status/${runId}`, { cookie });
  assert.equal(s.status, 200);
  assert.equal(s.json.phase, 'running');
  const bad = await req(`${srv.url}/api/ops/status/..%2f..%2fetc`, { cookie });
  assert.ok([400, 404].includes(bad.status));
});

test('jobs SSE: emits phase frame and closes on terminal', async () => {
  const { srv, secrets, llmRoot } = await startServer();
  const runId = '20261202-040500-srv';
  const runDir = setupRunDir(llmRoot, runId);
  writeFileSync(join(runDir, 'plan.json'), '{}');
  writeFileSync(join(runDir, 'state.json'), JSON.stringify({ runId, phase: 'completed', round: 1, step: 'judge', queue: [], winsInARow: {}, pendingConfirm: null, rounds: [], paused: null }));
  const login = await req(`${srv.url}/api/auth/login`, { method: 'POST', body: { token: secrets.token }, csrf: false });
  const cookie = cookieValue(login.cookies);
  const res = await fetch(`${srv.url}/api/ops/jobs/${runId}/events`, { headers: { cookie: `ersi_session=${cookie}` } });
  const text = await res.text();
  const frames = text.split('\n\n').filter((f) => f.startsWith('data: ')).map((f) => JSON.parse(f.slice(6)));
  assert.ok(frames.length >= 1);
  assert.equal(frames[0].v, 1);
  assert.equal(frames[0].kind, 'job');
  assert.equal(frames[0].payload.phase, 'completed');
});

test('jobs SSE 终态帧带 steps/rounds/startedAt/endedAt，且 index 回写 endedAt', async () => {
  const { srv, secrets, llmRoot, root } = await startServer();
  const runId = '20261202-040600-srv';
  const runDir = setupRunDir(llmRoot, runId);
  writeFileSync(join(runDir, 'plan.json'), '{}');
  writeFileSync(
    join(runDir, 'state.json'),
    JSON.stringify({ runId, phase: 'completed', round: 2, step: 'converge', queue: [], winsInARow: {}, pendingConfirm: null, rounds: [{ round: 1, candidateId: 'c1', verdict: 'STRONG_ACCEPT', restored: true }], paused: null, steps: 7, finishedAt: '2026-12-04T05:00:00.000Z' }),
  );
  const idx = await loadWebIndex(root);
  idx.jobs.push({ runId, kind: 'run', pid: 99999, startedAt: '2026-12-04T04:00:00.000Z' });
  await saveWebIndex(root, idx);
  const login = await req(`${srv.url}/api/auth/login`, { method: 'POST', body: { token: secrets.token }, csrf: false });
  const cookie = cookieValue(login.cookies);
  const res = await fetch(`${srv.url}/api/ops/jobs/${runId}/events`, { headers: { cookie: `ersi_session=${cookie}` } });
  const text = await res.text();
  const frames = text.split('\n\n').filter((f) => f.startsWith('data: ')).map((f) => JSON.parse(f.slice(6)));
  const term = frames.find((f) => f.kind === 'job' && f.payload.phase === 'completed' && f.payload.steps !== undefined);
  assert.ok(term, 'terminal totals frame present');
  assert.equal(term.payload.steps, 7, 'steps from state.json');
  assert.equal(term.payload.rounds, 1, 'rounds = 实际执行轮数（rounds.length）');
  assert.equal(term.payload.startedAt, '2026-12-04T04:00:00.000Z', 'startedAt from job meta');
  assert.equal(term.payload.endedAt, '2026-12-04T05:00:00.000Z', 'endedAt 取 state.finishedAt');
  const idx2 = await loadWebIndex(root);
  assert.equal(idx2.jobs[0].endedAt, '2026-12-04T05:00:00.000Z', 'index 回写 endedAt');
});

test('POST /api/chat/pause: busy chat → hub.pauseChat called, 200 {paused:true}', async () => {
  const ctx = await startServer();
  const login = await req(`${ctx.srv.url}/api/auth/login`, { method: 'POST', body: { token: ctx.secrets.token }, csrf: false });
  const cookie = cookieValue(login.cookies);
  const calls = [];
  ctx.deps.hub.pauseChat = async (chatId) => {
    calls.push(chatId);
    return true;
  };
  const r = await req(`${ctx.srv.url}/api/chat/pause`, { method: 'POST', body: { chatId: 'c1' }, cookie });
  assert.equal(r.status, 200);
  assert.equal(r.json.paused, true);
  assert.deepEqual(calls, ['c1'], 'hub.pauseChat called with chatId');
});

test('POST /api/chat/pause: idle/unknown chat → 200 {paused:false}, never 500', async () => {
  const ctx = await startServer();
  const login = await req(`${ctx.srv.url}/api/auth/login`, { method: 'POST', body: { token: ctx.secrets.token }, csrf: false });
  const cookie = cookieValue(login.cookies);
  const r = await req(`${ctx.srv.url}/api/chat/pause`, { method: 'POST', body: { chatId: 'nope' }, cookie });
  assert.equal(r.status, 200);
  assert.equal(r.json.paused, false);
});

test('POST /api/chat/pause: invalid chat-id → 400; unauthenticated → 401', async () => {
  const ctx = await startServer();
  const login = await req(`${ctx.srv.url}/api/auth/login`, { method: 'POST', body: { token: ctx.secrets.token }, csrf: false });
  const cookie = cookieValue(login.cookies);
  const bad = await req(`${ctx.srv.url}/api/chat/pause`, { method: 'POST', body: { chatId: 'bad id!' }, cookie });
  assert.equal(bad.status, 400);
  const noAuth = await req(`${ctx.srv.url}/api/chat/pause`, { method: 'POST', body: { chatId: 'c1' } });
  assert.equal(noAuth.status, 401);
});

test('POST /api/chat/stop: busy → hub.stopChat called, 200 {stopped:true}; idle → {stopped:false}', async () => {
  const ctx = await startServer();
  const login = await req(`${ctx.srv.url}/api/auth/login`, { method: 'POST', body: { token: ctx.secrets.token }, csrf: false });
  const cookie = cookieValue(login.cookies);
  const calls = [];
  ctx.deps.hub.stopChat = async (chatId) => {
    calls.push(chatId);
    return chatId === 'c1'; // 忙会话 true；其余幂等 false
  };
  const r = await req(`${ctx.srv.url}/api/chat/stop`, { method: 'POST', body: { chatId: 'c1' }, cookie });
  assert.equal(r.status, 200);
  assert.equal(r.json.stopped, true);
  assert.deepEqual(calls, ['c1'], 'hub.stopChat called with chatId');
  const idle = await req(`${ctx.srv.url}/api/chat/stop`, { method: 'POST', body: { chatId: 'nope' }, cookie });
  assert.equal(idle.status, 200);
  assert.equal(idle.json.stopped, false, 'idle → {stopped:false}, never 500');
});

test('POST /api/chat/stop: invalid chat-id → 400; unauthenticated → 401; no CSRF → 403', async () => {
  const ctx = await startServer();
  const login = await req(`${ctx.srv.url}/api/auth/login`, { method: 'POST', body: { token: ctx.secrets.token }, csrf: false });
  const cookie = cookieValue(login.cookies);
  const bad = await req(`${ctx.srv.url}/api/chat/stop`, { method: 'POST', body: { chatId: 'bad id!' }, cookie });
  assert.equal(bad.status, 400);
  const noCsrf = await req(`${ctx.srv.url}/api/chat/stop`, { method: 'POST', body: { chatId: 'c1' }, cookie, csrf: false });
  assert.equal(noCsrf.status, 403);
  const noAuth = await req(`${ctx.srv.url}/api/chat/stop`, { method: 'POST', body: { chatId: 'c1' } });
  assert.equal(noAuth.status, 401);
});

test('GET /api/chat/sessions: 每项含 busy/steps/startedAtMs（来自 hub.chatStatus）', async () => {
  const ctx = await startServer();
  const login = await req(`${ctx.srv.url}/api/auth/login`, { method: 'POST', body: { token: ctx.secrets.token }, csrf: false });
  const cookie = cookieValue(login.cookies);
  await req(`${ctx.srv.url}/api/chat/events`, { method: 'POST', body: { chatId: 'c1', kind: 'user', payload: { text: 'x' } }, cookie });
  ctx.deps.hub.chatStatus = (chatId) => (chatId === 'c1' ? { busy: true, steps: 3, startedAtMs: 1700000000000 } : { busy: false, steps: 0, startedAtMs: null });
  const r = await req(`${ctx.srv.url}/api/chat/sessions`, { cookie });
  assert.equal(r.status, 200);
  const c1 = r.json.find((c) => c.chatId === 'c1');
  assert.equal(c1.busy, true, 'busy merged from hub');
  assert.equal(c1.steps, 3, 'steps merged from hub');
  assert.equal(c1.startedAtMs, 1700000000000, 'startedAtMs merged from hub');
});

test('POST /api/chat/events kind=card: 非法 cardKind → 400', async () => {
  const { srv, secrets } = await startServer();
  const login = await req(`${srv.url}/api/auth/login`, { method: 'POST', body: { token: secrets.token }, csrf: false });
  const cookie = cookieValue(login.cookies);
  await req(`${srv.url}/api/chat/events`, { method: 'POST', body: { chatId: 'c1', kind: 'user', payload: { text: 'x' } }, cookie });
  const bad = await req(`${srv.url}/api/chat/events`, { method: 'POST', body: { chatId: 'c1', kind: 'card', payload: { cardKind: 'evil', runId: '20261202-040300-srv' } }, cookie });
  assert.equal(bad.status, 400, 'malformed cardKind rejected');
});

test('jobs SSE: 重试翻转期（finishedAt 早于新 job startedAt）不发射终态总计、不回写 endedAt', async () => {
  const { srv, secrets, llmRoot, root } = await startServer();
  const runId = '20261202-040700-srv';
  const runDir = setupRunDir(llmRoot, runId);
  writeFileSync(join(runDir, 'plan.json'), '{}');
  writeFileSync(
    join(runDir, 'state.json'),
    JSON.stringify({ runId, phase: 'failed', round: 1, step: 'judge', queue: [], winsInARow: {}, pendingConfirm: null, rounds: [{ round: 1, candidateId: 'c1', verdict: 'ROLLBACK', restored: true }], paused: null, steps: 4, finishedAt: '2026-12-04T05:00:00.000Z' }),
  );
  // 新尝试（重试）的 job meta：startedAt 晚于旧终态 finishedAt，pid 存活
  const idx = await loadWebIndex(root);
  idx.jobs.push({ runId, kind: 'resume', pid: process.pid, startedAt: '2026-12-04T06:00:00.000Z' });
  await saveWebIndex(root, idx);
  const login = await req(`${srv.url}/api/auth/login`, { method: 'POST', body: { token: secrets.token }, csrf: false });
  const cookie = cookieValue(login.cookies);
  const ctrl = new AbortController();
  const res = await fetch(`${srv.url}/api/ops/jobs/${runId}/events`, { headers: { cookie: `ersi_session=${cookie}` }, signal: ctrl.signal });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const firstFrame = await new Promise((resolve) => {
    (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const m = /^data: (.+)\n\n/s.exec(buf);
        if (m) {
          resolve(JSON.parse(m[1]));
          break;
        }
      }
    })().catch(() => {});
  });
  ctrl.abort(); // 断开：轮询继续但不再发射
  assert.equal(firstFrame.kind, 'job');
  assert.equal(firstFrame.payload.phase, 'failed');
  assert.equal(firstFrame.payload.steps, undefined, '陈旧终态快照不发射总计帧');
  const idx2 = await loadWebIndex(root);
  assert.equal(idx2.jobs[0].endedAt, undefined, 'endedAt 不被陈旧终态回写');
});

test('POST /api/chat/events kind=card: 落 JSONL；非法 runId 400；card 无 chatId 400', async () => {
  const { srv, secrets, root } = await startServer();
  const login = await req(`${srv.url}/api/auth/login`, { method: 'POST', body: { token: secrets.token }, csrf: false });
  const cookie = cookieValue(login.cookies);
  await req(`${srv.url}/api/chat/events`, { method: 'POST', body: { chatId: 'c1', kind: 'user', payload: { text: 'x' } }, cookie });
  const ok = await req(`${srv.url}/api/chat/events`, { method: 'POST', body: { chatId: 'c1', kind: 'card', payload: { cardKind: 'job', runId: '20261202-040300-srv' } }, cookie });
  assert.equal(ok.status, 200, ok.text);
  const hist = await req(`${srv.url}/api/chat/sessions/c1/messages?limit=50`, { cookie });
  const card = hist.json.messages.find((m) => m.kind === 'card');
  assert.ok(card, 'card event in history');
  assert.equal(card.payload.runId, '20261202-040300-srv');
  assert.equal(card.payload.cardKind, 'job');
  const badRun = await req(`${srv.url}/api/chat/events`, { method: 'POST', body: { chatId: 'c1', kind: 'card', payload: { cardKind: 'job', runId: '../etc' } }, cookie });
  assert.equal(badRun.status, 400, 'invalid runId rejected');
  const noChat = await req(`${srv.url}/api/chat/events`, { method: 'POST', body: { kind: 'card', payload: { cardKind: 'job', runId: '20261202-040300-srv' } }, cookie });
  assert.equal(noChat.status, 400, 'card without chatId rejected');
});

test('open mode (loopback no-token): APIs reachable without cookie; CSRF/Origin guards kept', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ersi-srv-open-'));
  const secrets = newBootSecrets();
  const deps = { hub: fakeHub(), spawnImpl: () => ({ pid: 99999, unref() {} }) };
  const srv = await createWebServer({ stateRoot: root, secrets, host: '127.0.0.1', port: 0, deps, openMode: true });
  openServers.push(srv.server);
  const sessions = await fetch(`${srv.url}/api/chat/sessions`);
  assert.equal(sessions.status, 200, 'sessions reachable without session cookie');
  const noCsrf = await fetch(`${srv.url}/api/chat/events`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'user', payload: { text: 'x' } }),
  });
  assert.equal(noCsrf.status, 403, 'CSRF header still required in open mode');
  const badOrigin = await fetch(`${srv.url}/api/chat/events`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-requested-with': CSRF, origin: 'https://evil.example' },
    body: JSON.stringify({ kind: 'user', payload: { text: 'x' } }),
  });
  assert.equal(badOrigin.status, 403, 'cross-origin mutation still rejected in open mode');
  const ok = await fetch(`${srv.url}/api/chat/events`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-requested-with': CSRF },
    body: JSON.stringify({ kind: 'user', payload: { text: 'x' } }),
  });
  assert.equal(ok.status, 200, 'same-origin mutation with CSRF header passes in open mode');
});

test('chat rename: title updated (trimmed), order stable, guarded 400/404/403', async () => {
  const { srv, secrets } = await startServer();
  const login = await req(`${srv.url}/api/auth/login`, { method: 'POST', body: { token: secrets.token }, csrf: false });
  const cookie = cookieValue(login.cookies);
  await req(`${srv.url}/api/chat/events`, { method: 'POST', body: { chatId: 'c1', kind: 'user', payload: { text: 'x' } }, cookie });
  await req(`${srv.url}/api/chat/events`, { method: 'POST', body: { chatId: 'c2', kind: 'user', payload: { text: 'x' } }, cookie });
  const before = await req(`${srv.url}/api/chat/sessions`, { cookie });
  const ok = await req(`${srv.url}/api/chat/sessions/c1/rename`, { method: 'POST', body: { title: ' 新标题 ' }, cookie });
  assert.equal(ok.status, 200);
  const after = await req(`${srv.url}/api/chat/sessions`, { cookie });
  assert.equal(after.json.find((c) => c.chatId === 'c1').title, '新标题', 'title stored trimmed');
  assert.equal(after.json.find((c) => c.chatId === 'c1').updatedAt, before.json.find((c) => c.chatId === 'c1').updatedAt, 'rename does not bump updatedAt');
  assert.deepEqual(after.json.map((c) => c.chatId), before.json.map((c) => c.chatId), 'order unchanged');
  assert.equal((await req(`${srv.url}/api/chat/sessions/c1/rename`, { method: 'POST', body: { title: '   ' }, cookie })).status, 400, 'blank title');
  assert.equal((await req(`${srv.url}/api/chat/sessions/c1/rename`, { method: 'POST', body: { title: 'x'.repeat(41) }, cookie })).status, 400, 'title too long');
  assert.equal((await req(`${srv.url}/api/chat/sessions/bad%2Fid/rename`, { method: 'POST', body: { title: 't' }, cookie })).status, 400, 'invalid chat-id');
  assert.equal((await req(`${srv.url}/api/chat/sessions/nope/rename`, { method: 'POST', body: { title: 't' }, cookie })).status, 404, 'unknown chat');
  assert.equal((await req(`${srv.url}/api/chat/sessions/c1/rename`, { method: 'POST', body: { title: 't' }, cookie, csrf: false })).status, 403, 'csrf required');
  assert.equal((await req(`${srv.url}/api/chat/sessions/c1/rename`, { method: 'POST', body: { title: 't' } })).status, 401, 'auth required');
});

test('chat delete: meta + JSONL removed; recreated chatId restarts at seq 1', async () => {
  const { srv, secrets, root } = await startServer();
  const login = await req(`${srv.url}/api/auth/login`, { method: 'POST', body: { token: secrets.token }, csrf: false });
  const cookie = cookieValue(login.cookies);
  await req(`${srv.url}/api/chat/events`, { method: 'POST', body: { chatId: 'c1', kind: 'user', payload: { text: 'x' } }, cookie });
  const file = join(root, 'web', 'chats', 'admin', 'c1.jsonl');
  assert.ok(existsSync(file), 'jsonl exists before delete');
  const ok = await req(`${srv.url}/api/chat/sessions/c1`, { method: 'DELETE', body: {}, cookie });
  assert.equal(ok.status, 200);
  assert.ok(!existsSync(file), 'jsonl removed from disk');
  const list = await req(`${srv.url}/api/chat/sessions`, { cookie });
  assert.ok(!list.json.some((c) => c.chatId === 'c1'), 'meta removed from index');
  assert.equal((await req(`${srv.url}/api/chat/sessions/c1`, { method: 'DELETE', body: {}, cookie })).status, 404, 'double delete');
  assert.equal((await req(`${srv.url}/api/chat/sessions/bad%2Fid`, { method: 'DELETE', body: {}, cookie })).status, 400, 'invalid chat-id');
  assert.equal((await req(`${srv.url}/api/chat/sessions/c1`, { method: 'DELETE', body: {}, cookie, csrf: false })).status, 403, 'csrf required');
  const re = await req(`${srv.url}/api/chat/events`, { method: 'POST', body: { chatId: 'c1', kind: 'user', payload: { text: 'x' } }, cookie });
  assert.equal(re.json.seq, 1, 'same chatId recreated starts at seq 1 (seqCache cleared)');
});

test('chat sessions list: firstMessage from JSONL first line, truncated to 120, falls back to title', async () => {
  const { srv, secrets, root } = await startServer();
  const login = await req(`${srv.url}/api/auth/login`, { method: 'POST', body: { token: secrets.token }, csrf: false });
  const cookie = cookieValue(login.cookies);
  // c1：第一条消息即 firstMessage
  await req(`${srv.url}/api/chat/events`, { method: 'POST', body: { chatId: 'c1', kind: 'user', payload: { text: '帮我优化 prefill 参数' } }, cookie });
  // c2：超长首条消息 → 截 120 字
  await req(`${srv.url}/api/chat/events`, { method: 'POST', body: { chatId: 'c2', kind: 'user', payload: { text: '长'.repeat(300) } }, cookie });
  const list = await req(`${srv.url}/api/chat/sessions`, { cookie });
  assert.equal(list.status, 200);
  const c1 = list.json.find((c) => c.chatId === 'c1');
  assert.equal(c1.firstMessage, '帮我优化 prefill 参数', 'first event text served as firstMessage');
  const c2 = list.json.find((c) => c.chatId === 'c2');
  assert.equal(c2.firstMessage.length, 120, 'firstMessage capped at 120 chars');
  assert.ok(c2.firstMessage.startsWith('长'.repeat(120)), 'capped prefix preserved');
  // c3：meta 在而 JSONL 被外部删除 → 回退标题
  await req(`${srv.url}/api/chat/events`, { method: 'POST', body: { chatId: 'c3', kind: 'user', payload: { text: 'x' } }, cookie });
  rmSync(join(root, 'web', 'chats', 'admin', 'c3.jsonl'));
  const after = await req(`${srv.url}/api/chat/sessions`, { cookie });
  const c3 = after.json.find((c) => c.chatId === 'c3');
  assert.equal(c3.firstMessage, c3.title, 'missing JSONL falls back to title');
});

test('chat history: minTurns aligns page head to user events and guarantees N turns', async () => {
  const { srv, secrets, root } = await startServer();
  const login = await req(`${srv.url}/api/auth/login`, { method: 'POST', body: { token: secrets.token }, csrf: false });
  const cookie = cookieValue(login.cookies);
  // 4 轮 × 4 事件 = 16 条：u1 t t t u2 t t t u3 t t t u4 t t t
  seedChat(root, 'align1', [
    U('u1'), T(), T(), T(), U('u2'), T(), T(), T(), U('u3'), T(), T(), T(), U('u4'), T(), T(), T(),
  ]);
  // limit=5 的末尾窗口从 seq12(t) 开始（轮次中间）→ 对齐后页首应为 u2(seq5)，页含 3 个 user
  const p1 = await req(`${srv.url}/api/chat/sessions/align1/messages?limit=5&minTurns=3`, { cookie });
  assert.equal(p1.status, 200);
  assert.equal(p1.json.messages.length, 12, 'aligned page spans 3 full turns');
  assert.equal(p1.json.messages[0].kind, 'user', 'page head is a user event');
  assert.equal(p1.json.messages[0].payload.text, 'u2');
  assert.deepEqual(p1.json.messages.filter((m) => m.kind === 'user').map((m) => m.payload.text), ['u2', 'u3', 'u4']);
  assert.equal(p1.json.hasMore, true);
  assert.equal(p1.json.nextCursor, 5, 'cursor at aligned page head (user event)');
  // 加载更早：minTurns=2，beforeId=5 → 上一完整轮 u1，无更早
  const p2 = await req(`${srv.url}/api/chat/sessions/align1/messages?limit=5&minTurns=2&beforeId=5`, { cookie });
  assert.equal(p2.json.messages.length, 4);
  assert.equal(p2.json.messages[0].payload.text, 'u1');
  assert.equal(p2.json.hasMore, false);
  assert.equal(p2.json.nextCursor, null);
  // 向后兼容：不传 minTurns → 原样末尾 5 条（页首为 tool，不对齐）
  const p3 = await req(`${srv.url}/api/chat/sessions/align1/messages?limit=5`, { cookie });
  assert.equal(p3.json.messages.length, 5);
  assert.equal(p3.json.messages[0].kind, 'tool');
  assert.equal(p3.json.hasMore, true);
  assert.equal(p3.json.nextCursor, 12);
  // 非法 minTurns → 与不传一致
  const p4 = await req(`${srv.url}/api/chat/sessions/align1/messages?limit=5&minTurns=abc`, { cookie });
  assert.equal(p4.json.messages.length, 5);
  assert.equal(p4.json.messages[0].kind, 'tool');
  assert.equal(p4.json.nextCursor, 12);
});

test('chat history: short chats return all; system-only file tolerated; 500-event hard cap', async () => {
  const { srv, secrets, root } = await startServer();
  const login = await req(`${srv.url}/api/auth/login`, { method: 'POST', body: { token: secrets.token }, csrf: false });
  const cookie = cookieValue(login.cookies);
  // 轮次少于 minTurns → 返回全部
  seedChat(root, 'short1', [U('a'), T(), U('b')]);
  const p1 = await req(`${srv.url}/api/chat/sessions/short1/messages?limit=2&minTurns=3`, { cookie });
  assert.equal(p1.json.messages.length, 3);
  assert.equal(p1.json.messages[0].kind, 'user');
  assert.equal(p1.json.hasMore, false);
  assert.equal(p1.json.nextCursor, null);
  // 全 system 文件：不抛错，按 limit 窗口返回
  seedChat(root, 'sysonly', [{ kind: 'system', payload: { note: 'x' } }, { kind: 'system', payload: { note: 'x' } }, { kind: 'system', payload: { note: 'x' } }]);
  const p2 = await req(`${srv.url}/api/chat/sessions/sysonly/messages?limit=2&minTurns=3`, { cookie });
  assert.equal(p2.status, 200);
  assert.equal(p2.json.messages.length, 2);
  assert.ok(p2.json.messages.every((m) => m.kind === 'system'));
  assert.equal(p2.json.hasMore, true);
  assert.equal(p2.json.nextCursor, 2);
  // 硬上限：1 个 user + 550 条 tool，minTurns=3 无法满足 → 页钳制为 500 条
  seedChat(root, 'huge1', [U('h'), ...Array.from({ length: 550 }, T)]);
  const p3 = await req(`${srv.url}/api/chat/sessions/huge1/messages?limit=10&minTurns=3`, { cookie });
  assert.equal(p3.json.messages.length, 500, 'capped at 500 events');
  assert.equal(p3.json.hasMore, true);
});

test('chat history: empty/missing JSONL with minTurns returns empty page, not 500', async () => {
  const { srv, secrets, root } = await startServer();
  const login = await req(`${srv.url}/api/auth/login`, { method: 'POST', body: { token: secrets.token }, csrf: false });
  const cookie = cookieValue(login.cookies);
  // 空白行文件（空会话形状）→ 200 空页
  seedChat(root, 'empty1', []);
  const p1 = await req(`${srv.url}/api/chat/sessions/empty1/messages?limit=50&minTurns=3`, { cookie });
  assert.equal(p1.status, 200);
  assert.deepEqual(p1.json.messages, []);
  assert.equal(p1.json.hasMore, false);
  assert.equal(p1.json.nextCursor, null);
  // 文件缺失（会话 meta 在而 JSONL 无）→ 同样 200 空页
  const p2 = await req(`${srv.url}/api/chat/sessions/ghost1/messages?limit=50&minTurns=3`, { cookie });
  assert.equal(p2.status, 200);
  assert.deepEqual(p2.json.messages, []);
  assert.equal(p2.json.hasMore, false);
  assert.equal(p2.json.nextCursor, null);
  // beforeId 非法（NaN 过滤空数组）→ 200 空页
  seedChat(root, 'nan1', [U('x')]);
  const p3 = await req(`${srv.url}/api/chat/sessions/nan1/messages?limit=50&minTurns=3&beforeId=abc`, { cookie });
  assert.equal(p3.status, 200);
  assert.deepEqual(p3.json.messages, []);
  assert.equal(p3.json.hasMore, false);
  assert.equal(p3.json.nextCursor, null);
});

test('chat history: consecutive assistant deltas coalesce into one event per segment', async () => {
  const { srv, secrets, root } = await startServer();
  const login = await req(`${srv.url}/api/auth/login`, { method: 'POST', body: { token: secrets.token }, csrf: false });
  const cookie = cookieValue(login.cookies);
  const D = (t) => ({ kind: 'assistant', payload: { delta: t } });
  const Done = () => ({ kind: 'assistant', payload: { delta: '', done: true, tokens: 10 } });
  // 一轮：u → 3 连续 delta（工具前思考段）→ tool → 2 delta（最终答复段）→ done
  seedChat(root, 'coal1', [U('u1'), D('## 一'), D('段'), D('**文字**'), T(), D('答'), D('复'), Done()]);
  const p1 = await req(`${srv.url}/api/chat/sessions/coal1/messages?limit=3&minTurns=1`, { cookie });
  assert.equal(p1.status, 200);
  assert.equal(p1.json.messages.length, 5, '8 raw events → 5 (two delta runs merged)');
  assert.deepEqual(p1.json.messages.map((m) => m.kind), ['user', 'assistant', 'tool', 'assistant', 'assistant']);
  assert.equal(p1.json.messages[1].payload.delta, '## 一段**文字**', 'pre-tool deltas accumulated in order');
  assert.equal(p1.json.messages[1].seq, 2, 'coalesced event keeps first delta seq');
  assert.equal(p1.json.messages[1].at, '2026-12-03T00:01:00.000Z', 'coalesced event keeps first delta at');
  assert.equal(p1.json.messages[3].payload.delta, '答复', 'tool breaks the run: post-tool segment separate');
  assert.equal(p1.json.messages[3].seq, 6);
  assert.equal(p1.json.messages[4].payload.done, true, 'done event stays its own event');
  assert.equal(p1.json.messages[4].payload.tokens, 10, 'done payload untouched');
  assert.equal(p1.json.hasMore, false);
});

test('chat history: giant turn (hundreds of deltas) loads as one complete exchange', async () => {
  const { srv, secrets, root } = await startServer();
  const login = await req(`${srv.url}/api/auth/login`, { method: 'POST', body: { token: secrets.token }, csrf: false });
  const cookie = cookieValue(login.cookies);
  const D = (t) => ({ kind: 'assistant', payload: { delta: t } });
  const Done = () => ({ kind: 'assistant', payload: { delta: '', done: true, tokens: 10 } });
  // 首轮 600 delta（真实形态：平均 2 字符一片）→ 合并后整轮 3 个事件
  const giant = Array.from({ length: 600 }, (_, i) => D(i === 0 ? '# 头' : String(i % 10)));
  seedChat(root, 'giant1', [U('g1'), ...giant, Done(), U('g2'), D('尾'), Done()]);
  const p1 = await req(`${srv.url}/api/chat/sessions/giant1/messages?limit=50&minTurns=2`, { cookie });
  assert.equal(p1.status, 200);
  assert.equal(p1.json.messages.length, 6, '604 raw events → 6 after coalescing');
  assert.equal(p1.json.messages[0].kind, 'user', 'page head is the user event — exchange complete');
  assert.equal(p1.json.messages[0].payload.text, 'g1');
  assert.equal(p1.json.messages[1].payload.delta.length, 602, 'all 600 deltas accumulated into one segment');
  assert.equal(p1.json.messages[1].payload.delta.startsWith('# 头'), true);
  assert.equal(p1.json.messages[2].payload.done, true);
  assert.equal(p1.json.hasMore, false, 'whole chat fits once deltas are coalesced');
  assert.equal(p1.json.nextCursor, null);
});

test('chat history: cursor pagination stays consistent across coalesced runs', async () => {
  const { srv, secrets, root } = await startServer();
  const login = await req(`${srv.url}/api/auth/login`, { method: 'POST', body: { token: secrets.token }, csrf: false });
  const cookie = cookieValue(login.cookies);
  const D = (t) => ({ kind: 'assistant', payload: { delta: t } });
  const Done = () => ({ kind: 'assistant', payload: { delta: '', done: true } });
  // 3 轮，中轮 delta 段较长：加载更早页时游标落在合并段边界外，不重不漏
  seedChat(root, 'cursor1', [
    U('a'), D('1a'), D('1b'), Done(),
    U('b'), ...Array.from({ length: 40 }, (_, i) => D(`d${i}`)), T(), D('尾b'), Done(),
    U('c'), D('2'), Done(),
  ]);
  const p1 = await req(`${srv.url}/api/chat/sessions/cursor1/messages?limit=6&minTurns=2`, { cookie });
  assert.equal(p1.status, 200);
  assert.equal(p1.json.messages[0].kind, 'user');
  assert.equal(p1.json.messages[0].payload.text, 'b', 'first page aligned to second turn');
  assert.equal(p1.json.messages[1].payload.delta.length, 110, '40 deltas (d0–d9 两字符、d10–d39 三字符) coalesced');
  assert.equal(p1.json.hasMore, true);
  assert.equal(p1.json.nextCursor, p1.json.messages[0].seq);
  const p2 = await req(`${srv.url}/api/chat/sessions/cursor1/messages?limit=6&minTurns=2&beforeId=${p1.json.nextCursor}`, { cookie });
  assert.equal(p2.status, 200);
  assert.deepEqual(p2.json.messages.map((m) => m.kind), ['user', 'assistant', 'assistant']);
  assert.equal(p2.json.messages[0].payload.text, 'a', 'earlier page is the complete previous exchange');
  assert.equal(p2.json.messages[1].payload.delta, '1a1b');
  assert.equal(p2.json.hasMore, false);
  assert.equal(p2.json.nextCursor, null);
});

test('listPendingRuns: 分类 draft/frozen/active，排除终态', async () => {
  const llmRoot = fakeLlmRoot();
  setupRunDir(llmRoot, 'r-draft');
  const planDir = setupRunDir(llmRoot, 'r-frozen'); // helper 会写草稿，需补 plan.json
  writeFileSync(join(planDir, 'plan.json'), JSON.stringify({ runId: 'r-frozen', target: 'dsv41flash', mode: 'auto' }));
  const act = setupRunDir(llmRoot, 'r-active');
  writeFileSync(join(act, 'plan.json'), JSON.stringify({ runId: 'r-active', target: 'dsv41flash', mode: 'auto' }));
  writeFileSync(join(act, 'state.json'), JSON.stringify({ phase: 'running', round: 1, step: 'baseline', queue: [], rounds: [], paused: null }));
  const done = setupRunDir(llmRoot, 'r-done');
  writeFileSync(join(done, 'plan.json'), JSON.stringify({ runId: 'r-done', target: 'dsv41flash', mode: 'auto' }));
  writeFileSync(join(done, 'state.json'), JSON.stringify({ phase: 'completed', round: 2, step: 'judge', queue: [], rounds: [], paused: null }));
  const failed = setupRunDir(llmRoot, 'r-failed');
  writeFileSync(join(failed, 'plan.json'), JSON.stringify({ runId: 'r-failed', target: 'dsv41flash', mode: 'auto' }));
  writeFileSync(join(failed, 'state.json'), JSON.stringify({ phase: 'failed', round: 1, step: 'baseline', queue: [], rounds: [], paused: null }));
  const runs = await listPendingRuns(llmRoot);
  const byId = Object.fromEntries(runs.map((r) => [r.runId, r]));
  assert.equal(runs.length, 4);
  assert.equal(byId['r-draft'].kind, 'draft');
  assert.deepEqual(byId['r-draft'].candidateIds, ['c1']);
  assert.equal(byId['r-frozen'].kind, 'frozen');
  assert.equal(byId['r-frozen'].mode, 'auto');
  assert.equal(byId['r-active'].kind, 'active');
  assert.equal(byId['r-active'].phase, 'running');
  assert.equal(byId['r-failed'].kind, 'active', 'failed 也列入侧栏（恢复入口）');
  assert.equal(byId['r-failed'].phase, 'failed');
});

test('listPendingRuns: 非 run 条目与损坏 JSON 跳过不抛错', async () => {
  const llmRoot = fakeLlmRoot();
  setupRunDir(llmRoot, 'r-ok');
  const exp = join(llmRoot, 'experiments');
  writeFileSync(join(exp, 'notes.txt'), 'not a run');
  mkdirSync(join(exp, 'empty'));
  const broken = join(exp, 'r-broken');
  mkdirSync(broken);
  writeFileSync(join(broken, 'candidates.draft.json'), '{ not json');
  const runs = await listPendingRuns(llmRoot);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].runId, 'r-ok');
  assert.equal(runs[0].kind, 'draft');
});

test('GET /api/ops/pending: 401 无 cookie；200 返回分类列表且排除终态', async () => {
  const { srv, url, llmRoot, secrets } = await startServer();
  const unauth = await fetch(`${url}/api/ops/pending`);
  assert.equal(unauth.status, 401);
  const login = await req(`${url}/api/auth/login`, { method: 'POST', body: { token: secrets.token }, csrf: false });
  const cookie = cookieValue(login.cookies);
  // 种子：draft + frozen（frozen 需 plan.json）+ completed（排除）
  setupRunDir(llmRoot, 'p-draft');
  const f = setupRunDir(llmRoot, 'p-frozen');
  writeFileSync(join(f, 'plan.json'), JSON.stringify({ runId: 'p-frozen', target: 'dsv41flash', mode: 'auto' }));
  const d = setupRunDir(llmRoot, 'p-done');
  writeFileSync(join(d, 'plan.json'), JSON.stringify({ runId: 'p-done', target: 'dsv41flash', mode: 'auto' }));
  writeFileSync(join(d, 'state.json'), JSON.stringify({ phase: 'completed', round: 2, step: 'judge', queue: [], rounds: [], paused: null }));
  const res = await req(`${url}/api/ops/pending`, { cookie });
  assert.equal(res.status, 200);
  const { runs } = res.json;
  assert.deepEqual(new Set(runs.map((r) => r.kind)), new Set(['draft', 'frozen']));
  assert.ok(!runs.some((r) => r.runId === 'p-done'));
});

test('job events SSE: survives null snapshots while job live, emits running then terminal', async () => {
  const { srv, url, root, llmRoot, secrets } = await startServer();
  const runId = 'sse-live';
  const dir = setupRunDir(llmRoot, runId);
  writeFileSync(join(dir, 'plan.json'), JSON.stringify({ runId, target: 'dsv41flash', mode: 'auto' }));
  const index = await loadWebIndex(root);
  index.jobs.push({ runId, kind: 'run', pid: process.pid, startedAt: '2026-12-03T00:00:00Z' });
  await saveWebIndex(root, index);
  const login = await req(`${url}/api/auth/login`, { method: 'POST', body: { token: secrets.token }, csrf: false });
  const cookie = cookieValue(login.cookies);
  const res = await fetch(`${url}/api/ops/jobs/${runId}/events`, { headers: { cookie: `ersi_session=${cookie}` } });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const frames = [];
  const readFrames = async (count) => {
    while (frames.length < count) {
      const { done, value } = await reader.read();
      if (done) return false; // 流提前关闭
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (!frame.startsWith('data: ')) continue;
        frames.push(JSON.parse(frame.slice(6)).payload);
      }
    }
    return true;
  };
  // 无 state.json 但 job 存活 → 3 连 null 后流不得关闭
  assert.ok(await readFrames(4), 'stream survives 3 null strikes while job live');
  assert.ok(frames.slice(0, 4).every((f) => f.phase === null), 'early frames are null snapshots');
  // 写入 running → 流上出现 running 快照
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ phase: 'running', round: 1, step: 'baseline', queue: [], rounds: [], paused: null }));
  const n0 = frames.length;
  assert.ok(await readFrames(n0 + 2), 'stream alive to observe running');
  assert.ok(frames.slice(n0).some((f) => f.phase === 'running'), 'running snapshot emitted');
  // 写入 completed → 终态帧到达后流正常关闭（不再要求更多帧）
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ phase: 'completed', round: 1, step: 'judge', queue: [], rounds: [], paused: null }));
  const n1 = frames.length;
  let sawCompleted = false;
  for (;;) {
    const alive = await readFrames(frames.length + 1);
    if (frames.slice(n1).some((f) => f.phase === 'completed')) {
      sawCompleted = true;
      break;
    }
    if (!alive) break;
  }
  assert.ok(sawCompleted, 'terminal snapshot emitted before stream close');
  // 终态无 finishedAt + 存活 pid = 重试翻转期语义：流保持轮询（等新尝试写终态）。
  // 客户端断开（cancel reader）→ 服务端 req close 退出轮询。
  await reader.cancel();
});

test('GET /api/ops/pending: live job (pid alive) run classified active without state.json', async () => {
  const { srv, url, root, llmRoot, secrets } = await startServer();
  const live = setupRunDir(llmRoot, 'ov-live');
  writeFileSync(join(live, 'plan.json'), JSON.stringify({ runId: 'ov-live', target: 'dsv41flash', mode: 'auto' }));
  const index = await loadWebIndex(root);
  index.jobs.push({ runId: 'ov-live', kind: 'run', pid: process.pid, startedAt: '2026-12-03T00:00:00Z' });
  await saveWebIndex(root, index);
  const frozen = setupRunDir(llmRoot, 'ov-frozen');
  writeFileSync(join(frozen, 'plan.json'), JSON.stringify({ runId: 'ov-frozen', target: 'dsv41flash', mode: 'auto' }));
  const login = await req(`${url}/api/auth/login`, { method: 'POST', body: { token: secrets.token }, csrf: false });
  const cookie = cookieValue(login.cookies);
  const res = await req(`${url}/api/ops/pending`, { cookie });
  assert.equal(res.status, 200);
  const byId = Object.fromEntries(res.json.runs.map((r) => [r.runId, r]));
  assert.equal(byId['ov-live'].kind, 'active');
  assert.equal(byId['ov-live'].phase, 'running');
  assert.equal(byId['ov-frozen'].kind, 'frozen');
});

test('fs list: 401 without cookie', async () => {
  const { srv } = await startServer();
  const r = await req(`${srv.url}/api/fs?q=package.json`);
  assert.equal(r.status, 401);
});

test('fs list: matches both repos with repo labels, only files', async () => {
  const { srv, secrets, llmRoot } = await startServer();
  mkdirSync(join(llmRoot, 'scripts', 'pd', 'current'), { recursive: true });
  writeFileSync(join(llmRoot, 'scripts', 'pd', 'current', 'p_dep8_v0.33.0.sh'), 'x');
  const cookie = await loginCookie(srv, secrets);
  const r = await req(`${srv.url}/api/fs?q=p_dep8`, { cookie });
  assert.equal(r.status, 200);
  assert.ok(r.json.files.some((f) => f.repo === 'llm-rsi' && f.path === 'scripts/pd/current/p_dep8_v0.33.0.sh'));
  const r2 = await req(`${srv.url}/api/fs?q=package.json`, { cookie });
  assert.ok(r2.json.files.some((f) => f.repo === 'ersi' && f.path === 'package.json'));
  assert.ok(r2.json.files.every((f) => !f.path.includes('node_modules') && !f.path.endsWith('/')));
});

test('fs list: skips node_modules/.git/dotfiles and does not follow symlinked dirs', async () => {
  const { srv, secrets, llmRoot } = await startServer();
  mkdirSync(join(llmRoot, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(llmRoot, 'node_modules', 'pkg', 'x.js'), 'x');
  mkdirSync(join(llmRoot, '.git'), { recursive: true });
  writeFileSync(join(llmRoot, '.git', 'config'), 'x');
  writeFileSync(join(llmRoot, '.hidden.md'), 'x');
  symlinkSync(repoRoot, join(llmRoot, 'link-out'), 'dir');
  const cookie = await loginCookie(srv, secrets);
  const r = await req(`${srv.url}/api/fs?q=x.js`, { cookie });
  assert.equal(r.json.files.length, 0);
  const r2 = await req(`${srv.url}/api/fs?q=config`, { cookie });
  assert.ok(r2.json.files.every((f) => f.path !== '.git/config'));
  const r3 = await req(`${srv.url}/api/fs?q=hidden`, { cookie });
  assert.equal(r3.json.files.length, 0);
  const r4 = await req(`${srv.url}/api/fs?q=package.json`, { cookie });
  assert.ok(r4.json.files.every((f) => f.repo !== 'llm-rsi')); // symlink 指向的 E-RSI 文件不出现在 llm-rsi 结果
});

test('fs list: prefix before substring, cap 50, empty q returns candidates, long q truncated', async () => {
  const { srv, secrets, llmRoot } = await startServer();
  writeFileSync(join(llmRoot, 'bench.md'), 'x');
  mkdirSync(join(llmRoot, 'docs'), { recursive: true });
  writeFileSync(join(llmRoot, 'docs', 'bench.md'), 'x');
  mkdirSync(join(llmRoot, 'scripts'), { recursive: true });
  writeFileSync(join(llmRoot, 'scripts', 'bench-helper.md'), 'x');
  mkdirSync(join(llmRoot, 'many'), { recursive: true });
  for (let i = 0; i < 60; i++) writeFileSync(join(llmRoot, 'many', `f${String(i).padStart(2, '0')}.txt`), 'x');
  const cookie = await loginCookie(srv, secrets);
  const r = await req(`${srv.url}/api/fs?q=bench`, { cookie });
  assert.deepEqual(r.json.files.filter((f) => f.repo === 'llm-rsi').map((f) => f.path), ['bench.md', 'docs/bench.md', 'scripts/bench-helper.md']);
  const r2 = await req(`${srv.url}/api/fs?q=`, { cookie });
  assert.equal(r2.json.files.length, 50); // 硬上限 50
  const r3 = await req(`${srv.url}/api/fs?q=${'a'.repeat(300)}`, { cookie });
  assert.equal(r3.status, 200);
  assert.equal(r3.json.files.length, 0);
});

test('fs list: exact prefix match not crowded out by earlier substring matches', async () => {
  const { srv, secrets, llmRoot } = await startServer();
  writeFileSync(join(llmRoot, 'needle.txt'), 'x');
  mkdirSync(join(llmRoot, 'aaa'), { recursive: true });
  for (let i = 0; i < 60; i++) writeFileSync(join(llmRoot, 'aaa', `needle-f${String(i).padStart(2, '0')}.txt`), 'x');
  const cookie = await loginCookie(srv, secrets);
  const r = await req(`${srv.url}/api/fs?q=needle`, { cookie });
  const llm = r.json.files.filter((f) => f.repo === 'llm-rsi').map((f) => f.path);
  assert.equal(llm[0], 'needle.txt');
});

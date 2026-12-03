// HTTP 服务集成：auth/gate/ops/artifacts/SSE 全链路（fake hub + fake spawn + 真实 http）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { newBootSecrets } from '../src/web/auth.ts';
import { createWebServer } from '../src/web/server.ts';
import { loadWebIndex } from '../src/web/webstate.ts';
import { sha256Text } from '../src/config.ts';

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

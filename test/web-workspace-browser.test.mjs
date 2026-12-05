// 工作区浏览器（CDP Chrome）+ wbterm 凭证同步：探测/拉起/开新标签页/状态。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, writeFileSync, chmodSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  openUrlInWorkspaceBrowser,
  workspaceBrowserStatus,
  wbtermEnvFor,
  DEFAULT_CDP_PORT,
} from '../src/web/workspace-browser.ts';
import { ersiToolRegistry } from '../src/web/tools.ts';

// 假 CDP 服务：/json/version 与 /json/new
function fakeCdp(log) {
  const server = createServer((req, res) => {
    log.push({ method: req.method, url: req.url });
    if (req.url === '/json/version') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ Browser: 'Chrome/131', 'Protocol-Version': '1.3', webSocketDebuggerUrl: 'ws://x/devtools/browser' }));
    } else if (req.url === '/json/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([{ id: '1', title: 'nfmc', url: 'https://nfmc.pingan.com.cn/', type: 'page' }]));
    } else if (req.url.startsWith('/json/new')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: '2', url: req.url.split('?')[1] }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

function fakeSpawn(log) {
  return (cmd, args, opts) => {
    log.push({ cmd, args, opts });
    return { pid: 4242, unref() {} };
  };
}

test('openUrlInWorkspaceBrowser: browser not running → launch Chrome with CDP flags, then open new tab', async () => {
  const log = [];
  const { server, port } = await fakeCdp(log);
  try {
    let up = false;
    const fetchImpl = async (url, init) => {
      if (url.includes('/json/version')) {
        if (!up) throw new Error('refused');
        return new Response(JSON.stringify({ Browser: 'Chrome/131' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      log.push({ method: init?.method ?? 'GET', url });
      return new Response(JSON.stringify({ id: '2' }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const spawnLog = [];
    const spawnImpl = (cmd, args, opts) => {
      up = true; // 模拟拉起成功
      return fakeSpawn(spawnLog)(cmd, args, opts);
    };
    const res = await openUrlInWorkspaceBrowser({
      url: 'https://nfmc.pingan.com.cn/',
      port,
      fetchImpl,
      spawnImpl,
      chromeBin: '/Applications/Fake Chrome.app/Contents/MacOS/Fake Chrome',
      stateFile: join(mkdtempSync(join(tmpdir(), 'ersi-wbterm-state-')), 'state.json'),
    });
    assert.equal(res.launched, true);
    const launch = spawnLog[0];
    assert.ok(launch.args.includes(`--remote-debugging-port=${port}`), 'CDP port flag');
    assert.ok(launch.args.some((a) => a.startsWith('--user-data-dir=')), 'dedicated profile');
    assert.equal(launch.opts.detached, true);
    const put = log.find((l) => l.method === 'PUT');
    assert.ok(put, 'new tab via PUT /json/new');
    assert.ok(put.url.includes(encodeURIComponent('https://nfmc.pingan.com.cn/')), 'URL encoded');
  } finally {
    server.close();
  }
});

test('openUrlInWorkspaceBrowser: already running → no launch, only new tab', async () => {
  const log = [];
  const { server, port } = await fakeCdp(log);
  try {
    const spawnLog = [];
    const res = await openUrlInWorkspaceBrowser({
      url: 'https://nfmc.pingan.com.cn/login',
      port,
      fetchImpl: fetch,
      spawnImpl: fakeSpawn(spawnLog),
      chromeBin: '/nonexistent-chrome',
      stateFile: join(mkdtempSync(join(tmpdir(), 'ersi-wbterm-state-')), 'state.json'),
    });
    assert.equal(res.launched, false);
    assert.equal(spawnLog.length, 0, 'no launch when CDP is up');
    const put = log.find((l) => l.method === 'PUT');
    assert.ok(put, 'new tab opened');
  } finally {
    server.close();
  }
});

test('openUrlInWorkspaceBrowser: existing tab with same URL → reused, no new tab (login state kept)', async () => {
  const log = [];
  const { server, port } = await fakeCdp(log);
  try {
    const res = await openUrlInWorkspaceBrowser({
      url: 'https://nfmc.pingan.com.cn/',
      port,
      fetchImpl: fetch,
      spawnImpl: fakeSpawn([]),
      chromeBin: '/nonexistent-chrome',
      stateFile: join(mkdtempSync(join(tmpdir(), 'ersi-wbterm-state-')), 'state.json'),
    });
    assert.equal(res.reused, true, 'existing tab reused');
    assert.equal(res.newTab, false);
    assert.ok(!log.some((l) => l.method === 'PUT'), 'no duplicate tab opened');
  } finally {
    server.close();
  }
});

test('workspaceBrowserStatus: running + tabs when CDP up; not running otherwise', async () => {
  const { server, port } = await fakeCdp([]);
  try {
    const up = await workspaceBrowserStatus({ port, fetchImpl: fetch, stateFile: join(mkdtempSync(join(tmpdir(), 'ersi-wbterm-state-')), 'state.json') });
    assert.equal(up.running, true);
    assert.ok(up.cdpUrl.includes(String(port)));
    assert.equal(up.tabs.length, 1);
  } finally {
    server.close();
  }
  const down = await workspaceBrowserStatus({ port: 1, fetchImpl: fetch, stateFile: join(mkdtempSync(join(tmpdir(), 'ersi-wbterm-state-')), 'state.json') });
  assert.equal(down.running, false);
});

test('wbtermEnvFor: injects LOOP_BROWSER_CDP_ENDPOINT from state file', () => {
  const stateFile = join(mkdtempSync(join(tmpdir(), 'ersi-wbterm-state-')), 'state.json');
  writeFileSync(stateFile, JSON.stringify({ mode: 'workspace', cdpUrl: `http://127.0.0.1:${DEFAULT_CDP_PORT}` }));
  const env = wbtermEnvFor(stateFile);
  assert.equal(env.LOOP_BROWSER_CDP_ENDPOINT, `http://127.0.0.1:${DEFAULT_CDP_PORT}`);
  const missing = wbtermEnvFor(join(mkdtempSync(join(tmpdir(), 'ersi-wbterm-state-')), 'nope.json'));
  assert.equal(missing.LOOP_BROWSER_CDP_ENDPOINT, undefined);
});

test('wbtermEnvFor: automation runs never yank the workspace browser to front', () => {
  // E-RSI spawns wbterm for every exec — without the gate each one raises the Chrome
  // window (hostname probe + real command = 2+ bringToFronts per tool call).
  const env = wbtermEnvFor(join(mkdtempSync(join(tmpdir(), 'ersi-wbterm-state-')), 'state.json'));
  assert.equal(env.WBTERM_NO_BRING_TO_FRONT, '1');
});

test('ersi_workspace_browser tool: open + status actions with injected deps', async () => {
  const { server, port } = await fakeCdp([]);
  try {
    const stateRoot = mkdtempSync(join(tmpdir(), 'ersi-wb-state-'));
    const stateFile = join(stateRoot, 'wbterm-state.json');
    const deps = { fetchImpl: fetch, spawnImpl: fakeSpawn([]), chromeBin: '/nonexistent-chrome', stateFile };
    const tools = ersiToolRegistry({ stateRoot, deps });
    const wb = tools.find((t) => t.name === 'ersi_workspace_browser');
    const opened = await wb.execute('t1', { action: 'open', url: 'https://nfmc.pingan.com.cn/other', port }, undefined, undefined, undefined);
    assert.ok(!opened.isError, JSON.stringify(opened.content));
    assert.ok(opened.content[0].text.includes('已在工作区浏览器打开'), 'open result text');
    assert.ok(opened.content[0].text.includes(`:${port}`), 'cdp url in result');
    // 同 URL 已有标签页 → 复用提示
    const reused = await wb.execute('t3', { action: 'open', url: 'https://nfmc.pingan.com.cn/', port }, undefined, undefined, undefined);
    assert.ok(!reused.isError);
    assert.ok(reused.content[0].text.includes('复用'), 'reuse message when tab already open');
    const st = await wb.execute('t2', { action: 'status', port }, undefined, undefined, undefined);
    assert.ok(!st.isError);
    assert.ok(st.content[0].text.includes('运行中'));
  } finally {
    server.close();
  }
});

test('ersi_wbterm_auth tool: sync surfaces verdict JSON; login/status pass through', async () => {
  // 专用 fake wbterm：auth sync 输出 verdict JSON；login/status 回显 args
  const fake = mkdtempSync(join(tmpdir(), 'ersi-auth-fake-'));
  mkdirSync(join(fake, 'bin'), { recursive: true });
  writeFileSync(
    join(fake, 'bin', 'wbterm'),
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'auth' && args[1] === 'sync') {
  console.log(JSON.stringify({ ok: true, mode: 'workspace-attach', auth: { verdict: 'console-without-workbench-ticket', consoleCookieNames: ['accountSessionTicket'] } }));
  process.exit(0);
}
console.log(JSON.stringify({ ok: true, args }));
`,
  );
  chmodSync(join(fake, 'bin', 'wbterm'), 0o755);
  process.env.ERSI_LLM_RSI = fake;
  const stateRoot = mkdtempSync(join(tmpdir(), 'ersi-auth-state-'));
  const tools = ersiToolRegistry({ stateRoot });
  const auth = tools.find((t) => t.name === 'ersi_wbterm_auth');
  const sync = await auth.execute('t1', { action: 'sync' }, undefined, undefined, undefined);
  assert.ok(!sync.isError, JSON.stringify(sync.content));
  assert.ok(sync.content[0].text.includes('console-without-workbench-ticket'), 'verdict surfaced');
  assert.ok(sync.content[0].text.includes('accountSessionTicket'), 'cookie names only');
  const login = await auth.execute('t2', { action: 'login', service: 'test_dsv41flash_prefill_99', name: 'trio_p' }, undefined, undefined, undefined);
  assert.ok(!login.isError);
  assert.ok(JSON.stringify(login.content).includes('test_dsv41flash_prefill_99'));
});

test('registry includes the two new browser/auth tools', () => {
  const tools = ersiToolRegistry();
  assert.deepEqual(
    tools.map((t) => t.name),
    ['ersi_plan', 'ersi_show_draft', 'ersi_draft_remove', 'ersi_draft_add', 'ersi_status', 'ersi_report', 'ersi_wbterm', 'ersi_workspace_browser', 'ersi_wbterm_auth'],
  );
});

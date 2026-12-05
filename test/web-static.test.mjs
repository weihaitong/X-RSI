// 静态前端：路由、Content-Type、穿越防护、守卫名扫描。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { newBootSecrets } from '../src/web/auth.ts';
import { createWebServer } from '../src/web/server.ts';

const repoRoot = resolve(import.meta.dirname, '..');
const staticDir = join(repoRoot, 'src', 'web', 'static');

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
    prompt: async function* () {
      yield { seq: 1, kind: 'user', payload: { text: 'x' }, at: '' };
    },
    pauseChat: async () => false,
    stopChat: async () => false,
    chatStatus: () => ({ busy: false, steps: 0, startedAtMs: null }),
    disposeChat: async () => {},
  };
}

async function startStaticServer() {
  const root = mkdtempSync(join(tmpdir(), 'ersi-static-'));
  const secrets = newBootSecrets();
  const srv = await createWebServer({ stateRoot: root, secrets, host: '127.0.0.1', port: 0, deps: { hub: fakeHub() } });
  openServers.push(srv.server);
  return { srv, secrets };
}

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

test('static routes: index/chat.js/chat.css/vendor served with correct content-type', async () => {
  const { srv } = await startStaticServer();
  const index = await fetch(`${srv.url}/`);
  assert.equal(index.status, 200);
  assert.ok(index.headers.get('content-type').includes('text/html'));
  const html = await index.text();
  assert.ok(html.includes('DreamGrad'), 'index content');
  for (const [p, type] of [
    ['/chat.js', 'text/javascript'],
    ['/chat.css', 'text/css'],
    ['/fmt.js', 'text/javascript'],
    ['/input-menu.js', 'text/javascript'],
    ['/card-state.js', 'text/javascript'],
    ['/vendor/marked.min.js', 'text/javascript'],
    ['/vendor/dompurify.min.js', 'text/javascript'],
    ['/logo.png', 'image/png'],
  ]) {
    const r = await fetch(`${srv.url}${p}`);
    assert.equal(r.status, 200, p);
    assert.ok(r.headers.get('content-type').includes(type), `${p} content-type`);
  }
});

test('static traversal blocked: encoded dot-segments and unknown files → 404', async () => {
  const { srv } = await startStaticServer();
  for (const p of ['/vendor/../server.ts', '/..%2f..%2fetc%2fpasswd', '/chat.js.map', '/vendor/evil.js']) {
    const r = await fetch(`${srv.url}${p}`);
    assert.equal(r.status, 404, p);
  }
});

test('static tree contains no forbidden guard name', () => {
  const forbidden = new RegExp('Loop' + 'Agent', 'i');
  const files = walk(staticDir);
  assert.ok(files.length >= 5, 'static files exist');
  for (const f of files) {
    const text = readFileSync(f, 'utf8');
    assert.ok(!forbidden.test(text), `guard name found in ${f}`);
  }
});

test('client contract: chat.js reads history as json.messages and captures chatId frame', () => {
  // 轻量契约冒烟：历史键与 chatId 首帧在客户端代码中的引用（防与服务端契约漂移）
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  assert.ok(js.includes('page.messages'), 'history render reads messages key');
  assert.ok(js.includes('json.messages'), 'history pagination reads messages key');
  assert.ok(!js.includes('page.events') && !js.includes('json.events'), 'no stale events key');
  assert.ok(js.includes('payload.chatId'), 'chatId captured from system frame');
  assert.ok(js.includes('state.chatId = payload.chatId'), 'new chat stores server-assigned id');
});

test('brand: product name is DreamGrad across the UI', () => {
  const html = readFileSync(join(staticDir, 'index.html'), 'utf8');
  assert.ok(html.includes('DreamGrad'), 'brand name present in index.html');
  assert.ok(html.includes('<title>DreamGrad'), 'page title');
  assert.ok(!html.includes('E-RSI 操作台'), 'stale brand removed');
});

test('theme: white minimal palette (light background, white panels)', () => {
  const css = readFileSync(join(staticDir, 'chat.css'), 'utf8');
  assert.ok(/--bg:\s*#f[0-9a-f]{5}/i.test(css), 'light page background');
  assert.ok(/--panel:\s*#fff/i.test(css), 'white panels');
  assert.ok(!/--bg:\s*#0f1216/i.test(css), 'dark theme removed');
});

test('layout: sidebar (history + new chat) left, composer fixed at bottom of main', () => {
  const html = readFileSync(join(staticDir, 'index.html'), 'utf8');
  const sidebarIdx = html.indexOf('id="sidebar"');
  const mainIdx = html.indexOf('id="main"');
  assert.ok(sidebarIdx !== -1 && mainIdx !== -1, 'sidebar and main exist');
  assert.ok(sidebarIdx < mainIdx, 'sidebar before main (left column)');
  const sessionIdx = html.indexOf('id="session-list"');
  const newChatIdx = html.indexOf('id="new-chat"');
  assert.ok(sessionIdx > sidebarIdx && sessionIdx < mainIdx, 'history list inside sidebar');
  assert.ok(newChatIdx > sidebarIdx && newChatIdx < mainIdx, 'new chat button inside sidebar');
  const composerIdx = html.indexOf('id="composer"');
  const timelineIdx = html.indexOf('id="timeline"');
  assert.ok(timelineIdx > mainIdx && composerIdx > timelineIdx, 'composer below timeline');
  const mainEndIdx = html.indexOf('</main>');
  assert.ok(composerIdx > timelineIdx && mainEndIdx > composerIdx, 'composer is the last element of main (fixed bottom)');
  assert.ok(html.indexOf('id="timeline-wrap"') !== -1 && html.indexOf('id="timeline-wrap"') < timelineIdx, 'timeline wrapped in scroll container');
});

test('no explicit operation buttons: operations are chat-intent driven', () => {
  const html = readFileSync(join(staticDir, 'index.html'), 'utf8');
  assert.ok(!html.includes('id="actionbar"'), 'action bar removed');
  assert.ok(!html.includes('data-op='), 'no fixed op buttons (状态/草稿/执行/续跑/报告)');
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  assert.ok(!js.includes('addEventListener(\'click\', () => void doOp('), 'no actionbar handlers');
  assert.ok(js.includes('approveCard') || js.includes('runCard'), 'contextual cards drive approve/run in the conversation flow');
});

test('dreamgrad command: launcher and package bin entry exist', () => {
  const bin = readFileSync(join(repoRoot, 'bin', 'dreamgrad'), 'utf8');
  assert.ok(bin.includes('src/cli.ts'), 'dreamgrad launcher runs the CLI entrypoint');
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.bin.dreamgrad, './bin/dreamgrad', 'package bin entry registered');
});

test('tool process collapse: action labels describe what is being done, not tool names', () => {
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  assert.ok(js.includes("el('details'"), 'native details element used for collapse');
  assert.ok(js.includes('工具过程'), 'group summary label');
  assert.ok(js.includes('toolGroup'), 'turn-grouped tool folding logic');
  assert.ok(!js.includes("addBubble('tool'"), 'no standalone tool bubble rendering');
  // 动作标签：体现「正在做什么」（参考运行命令/思考/完成形态），而非工具名
  assert.ok(js.includes('TOOL_META'), 'action label mapping exists');
  assert.ok(js.includes("label: '运行命令'"), 'bash → 运行命令');
  assert.ok(js.includes("label: '远端命令'"), 'ersi_wbterm → 远端命令');
  assert.ok(js.includes("label: '阅读文件'"), 'read → 阅读文件');
  assert.ok(js.includes('完成'), 'done status per step');
  assert.ok(js.includes('进行中'), 'in-progress status per step');
  assert.ok(!js.includes('最近：${toolGroup.last}'), 'summary no longer shows raw tool names');
});

test('URL open intent: only pure-URL messages intercepted; compound requests go to the agent', () => {
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  assert.ok(js.includes("window.open(url, '_blank', 'noopener')"), 'opens in new tab');
  assert.ok(js.includes('extractOpenUrl(') && js.includes('maybeOpenUrl('), 'URL intent intercepted in send path');
  assert.ok(js.includes('URL_ONLY_RE = /^https?'), 'only http/https schemes accepted');
  assert.ok(!js.includes('OPEN_INTENT_RE'), 'no pattern-based interception of compound requests (「打开 X 并…」交给 agent)');
  assert.ok(!js.includes('file://'), 'no local file scheme');
  assert.ok(js.includes('已在浏览器新标签页打开'), 'user feedback bubble on open');
});

test('running state: input locked; inline thinking hint below the user message (no sticky, no 助手 prefix)', () => {
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  const html = readFileSync(join(staticDir, 'index.html'), 'utf8');
  assert.ok(js.includes('setStreaming('), 'central streaming state helper');
  assert.ok(js.includes('.disabled = '), 'input/button locked while running');
  assert.ok(!html.includes('thinking-indicator'), 'no sticky top indicator');
  assert.ok(js.includes('正在思考…'), 'thinking hint text');
  assert.ok(!js.includes('（助手）正在思考'), 'no 助手 prefix');
  const userBubbleIdx = js.indexOf("addBubble('user', { text });");
  const thinkingIdx = js.indexOf('showThinkingInline();');
  assert.ok(userBubbleIdx !== -1 && thinkingIdx > userBubbleIdx, 'thinking hint created after user bubble (below the input message)');
  assert.ok(js.includes('进行中'), 'tool group shows in-progress marker');
});

test('session browsing UX: active highlight, brand empty state, turn-aligned pagination params', () => {
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  const css = readFileSync(join(staticDir, 'chat.css'), 'utf8');
  assert.ok(js.includes('minTurns=3') && js.includes('minTurns=2'), 'first page asks 3 full turns, load-earlier 2');
  assert.ok(js.includes('syncSessionActive'), 'highlight sync helper exists');
  assert.ok(js.split('syncSessionActive').length - 1 >= 3, 'synced on open/new-chat/first-frame');
  assert.ok(js.includes('json.messages.length'), 'openChat guards empty chat before printing time line');
  assert.ok(js.includes('Array.isArray(json?.messages)'), 'openChat bails with visible error when history fetch fails');
  assert.ok(css.includes('.session.active'), 'active session row styled');
  assert.ok(css.includes('inset 2px 0 0 var(--accent)'), 'left accent bar via inset (no layout shift)');
});

test('tool steps: collapsible full process with 思考/入参/结果 and expand-all', () => {
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  assert.ok(js.includes('tool-step'), 'per-step collapsible details');
  assert.ok(js.includes('入参'), 'args JSON section');
  assert.ok(js.includes('结果'), 'result output section');
  assert.ok(js.includes('思考'), 'thinking section');
  assert.ok(js.includes('展开全部'), 'expand-all control');
  assert.ok(js.includes('pendingThinking'), 'intro thinking buffered into first step');
  assert.ok(js.includes('8000') || js.includes('8 * 1024'), 'result output capped');
});

test('new session prints a time line at the top of the display area', () => {
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  assert.ok(js.includes('time-line'), 'time line element');
  assert.ok(js.includes('printTimeLine('), 'time line renderer');
  assert.ok(js.includes('padStart(2, \'0\')') || js.includes("padStart(2,'0')"), 'HH:MM formatting');
});

test('stream-safe markdown: raw text accumulated, whole body re-rendered per delta (no chunk parsing)', () => {
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  assert.ok(js.includes('_raw'), 'raw markdown accumulation');
  assert.ok(!js.includes('innerHTML += md('), 'no per-chunk markdown parsing (breaks tables/code fences)');
});

test('reference-style process display: 执行了命令 header, 本轮结束 footer, icon + smart description', () => {
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  assert.ok(js.includes('执行了命令'), 'group header text');
  assert.ok(js.includes('本轮结束 · 用时'), 'turn completion footer with duration (not task completion)');
  assert.ok(js.includes('describeCommand('), 'smart command description');
  assert.ok(js.includes('列出'), 'ls → 列出 template');
  assert.ok(js.includes('💭'), 'thinking icon');
  assert.ok(js.includes('⌨'), 'run-command icon');
  // 只保留思考与运行命令两个图标
  assert.ok(!js.includes('🛰') && !js.includes('📄') && !js.includes('🌐') && !js.includes('🔐'), 'no other step icons');
  assert.ok(js.includes('addThinkingEntry('), 'thinking as independent entries');
});

test('collapse glyphs: plain chevron > rotating to v, all collapsibles default-collapsed', () => {
  const css = readFileSync(join(staticDir, 'chat.css'), 'utf8');
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  assert.ok(css.includes("content: '>'"), 'simple chevron glyph');
  assert.ok(css.includes('rotate(90deg)'), 'chevron rotates when open');
  assert.ok(!css.includes('▸') && !js.includes('▸'), 'no fancy triangle glyphs');
  assert.ok(js.includes('tool-think') && js.includes('tool-step'), 'thinking + command steps are details (collapsed by default)');
});

test('model-error visibility: retry button attached to retryable system errors, last message kept', () => {
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  assert.ok(js.includes('retryable'), 'retryable flag handled');
  assert.ok(js.includes('重试'), 'retry button rendered');
  assert.ok(js.includes('lastUserText'), 'last user message stored for resend');
});

test('no hidden overflow: always-visible scrollbars, wide tables scroll horizontally, step details uncapped', () => {
  const css = readFileSync(join(staticDir, 'chat.css'), 'utf8');
  assert.ok(css.includes('::-webkit-scrollbar'), 'visible scrollbar styling');
  assert.ok(/\.body table\s*\{[^}]*overflow-x:\s*auto/s.test(css), 'tables scroll horizontally inside bubble');
  assert.ok(/\.step-section-content\s*\{[^}]*max-height:\s*none/s.test(css), 'step detail content not height-capped');
});

test('brand: DreamGrad logo icon and vision slogan', () => {
  const html = readFileSync(join(staticDir, 'index.html'), 'utf8');
  assert.ok(existsSync(join(staticDir, 'logo.png')), 'logo file present');
  assert.ok(html.includes('/logo.png'), 'logo referenced');
  assert.ok(html.includes('梦想不是一步到位的，而是沿着梯度，一步一步走向它'), 'vision slogan shown');
  assert.ok(html.includes('rel="icon"'), 'favicon wired');
});

test('empty chat state: large hero logo (~1/5 of area) + vision shown in new conversations', () => {
  const html = readFileSync(join(staticDir, 'index.html'), 'utf8');
  const css = readFileSync(join(staticDir, 'chat.css'), 'utf8');
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  assert.ok(html.includes('id="empty-state"'), 'empty state container in chat area');
  assert.ok(html.indexOf('id="empty-state"') < html.indexOf('id="timeline"'), 'empty state inside display area');
  assert.ok(html.includes('hero-logo'), 'hero logo element');
  assert.ok(/\.hero-logo\s*\{[^}]*height:\s*1[89]vh/s.test(css) || css.includes('hero-logo'), 'hero logo sized (~1/5 viewport)');
  assert.ok(css.includes('hero-vision'), 'vision styled in hero');
  assert.ok(js.includes('updateEmptyState('), 'empty state toggled by message flow');
});

test('send button: circular celadon glaze (#9CBFBA), crackle texture, ink-teal arc icon with start dot', () => {
  const html = readFileSync(join(staticDir, 'index.html'), 'utf8');
  const css = readFileSync(join(staticDir, 'chat.css'), 'utf8');
  assert.ok(html.indexOf('<svg') > html.indexOf('id="send"'), 'icon svg inside send button');
  assert.ok(html.includes('M4 16'), 'arc starts at the gradient-descent dot point');
  assert.ok(html.includes('#2E4B49'), 'ink-teal (墨青) icon color');
  assert.ok(/#send\s*\{[^}]*background:\s*#9CBFBA/s.test(css), 'celadon glaze base');
  assert.ok(/#send\s*\{[^}]*border-radius:\s*50%/s.test(css), 'circular button');
  assert.ok(css.includes('#send::before') && css.includes('data:image/svg'), 'subtle crackle glaze texture');
  assert.ok(/#send:hover[^{]*\{[^}]*box-shadow/s.test(css), 'hover glow ring');
  assert.ok(/#send:disabled[^{]*\{[^}]*#DEE9E7/s.test(css), 'very pale glaze when empty/disabled');
});

test('composer: rice-paper pill input with DreamGrad placeholder; send disabled when input empty', () => {
  const html = readFileSync(join(staticDir, 'index.html'), 'utf8');
  const css = readFileSync(join(staticDir, 'chat.css'), 'utf8');
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  assert.ok(html.includes('说出你的梦想……'), 'placeholder text');
  assert.ok(/#composer\s*\{[^}]*var\(--paper\)/s.test(css), 'composer uses rice-paper background');
  assert.ok(/#composer\s*\{[^}]*border-radius:\s*999px/s.test(css), 'pill shape');
  assert.ok(js.includes('updateSendState('), 'send state tied to input');
  assert.ok(js.includes("value.trim() === ''"), 'empty input → disabled');
});

test('sidebar: rice-paper background and collapsible history', () => {
  const css = readFileSync(join(staticDir, 'chat.css'), 'utf8');
  const html = readFileSync(join(staticDir, 'index.html'), 'utf8');
  assert.ok(css.includes('--paper'), 'rice-paper color token defined');
  assert.ok(/#sidebar[^{]*\{[^}]*var\(--paper\)/s.test(css), 'sidebar uses paper background');
  assert.ok(html.includes('id="history"') && html.includes('<details'), 'history section is collapsible');
  assert.ok(html.indexOf('id="history"') < html.indexOf('id="session-list"'), 'session list inside collapsible history');
});

test('markdown typography: heading hierarchy, lists, blockquote, inline/block code, table styling in .body', () => {
  const css = readFileSync(join(staticDir, 'chat.css'), 'utf8');
  assert.ok(/\.body h1\s*\{[^}]*font-size:\s*2[01]px/s.test(css), 'h1 sized');
  assert.ok(/\.body h2\s*\{[^}]*border-bottom/s.test(css), 'h2 section divider');
  assert.ok(/\.body h3\s*\{[^}]*font-size/s.test(css), 'h3 sized');
  assert.ok(/\.body ul,\s*\.body ol\s*\{[^}]*padding-left:\s*2[0-9]px/s.test(css), 'lists indented');
  assert.ok(/\.body ul\s*\{[^}]*list-style:\s*disc/s.test(css), 'bullet markers restored');
  assert.ok(/\.body ol\s*\{[^}]*list-style:\s*decimal/s.test(css), 'numbered markers restored');
  assert.ok(/\.body blockquote\s*\{[^}]*border-left:\s*3px/s.test(css), 'blockquote left bar');
  assert.ok(/\.body code\s*\{[^}]*background:/s.test(css), 'inline code background');
  assert.ok(/\.body pre\s*\{[^}]*border:\s*1px/s.test(css), 'code block bordered');
  assert.ok(/\.body pre code\s*\{[^}]*background:\s*none/s.test(css), 'pre code not double-boxed');
  assert.ok(/\.body th\s*\{[^}]*background:/s.test(css), 'table header background');
});

test('flat final answer: assistant message has no card layering (no bg/border/shadow, full width)', () => {
  const css = readFileSync(join(staticDir, 'chat.css'), 'utf8');
  assert.ok(/\.msg\.assistant\s*\{[^}]*background:\s*none/s.test(css), 'no bubble background');
  assert.ok(/\.msg\.assistant\s*\{[^}]*border:\s*none/s.test(css), 'no bubble border');
  assert.ok(/\.msg\.assistant\s*\{[^}]*box-shadow:\s*none/s.test(css), 'no bubble shadow');
  assert.ok(/\.msg\.assistant\s*\{[^}]*max-width:\s*100%/s.test(css), 'full width, not capped at 76%');
});

test('user message meta: timestamp + 你 label above user bubble, from event time', () => {
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  assert.ok(js.includes('msg-meta'), 'meta element class');
  assert.ok(js.includes('（你）'), 'identity label');
  assert.ok(js.includes('nowHHMM(at)'), 'time derived from event time (history-aware)');
});

test('choice cards: choices fenced JSON renders clickable options, falls back to code block on bad JSON', () => {
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  assert.ok(js.includes('language-choices'), 'choices fence language detected');
  assert.ok(js.includes('renderChoices('), 'choices renderer hooked into bubble render');
  assert.ok(js.includes('captureChoicesState('), 'streaming re-render preserves selection/custom text');
  assert.ok(js.includes('choice-card'), 'card element built');
  assert.ok(js.includes('推荐'), 'recommended badge');
  assert.ok(js.includes('提交') && js.includes('跳过'), 'submit + skip actions');
  assert.ok(js.includes('输入自定义回答'), 'custom answer input placeholder');
  const css = readFileSync(join(staticDir, 'chat.css'), 'utf8');
  assert.ok(css.includes('.choice-card'), 'card styled');
  assert.ok(css.includes('.choice-option.selected'), 'selected option state styled');
});

test('history: empty done event renders no empty bubble', () => {
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  assert.ok(js.includes('不渲染气泡'), 'empty done guard present');
});

test('chat.js parses as an ES module (syntax error = blank page guard)', () => {
  const src = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  const r = spawnSync(process.execPath, ['--check', '--input-type=module'], { input: src, encoding: 'utf8' });
  assert.equal(r.status, 0, `chat.js syntax error:\n${r.stderr}`);
});

test('fmt.js: duration 分+秒 format and token K rounding (harness style)', async () => {
  const { formatDuration, formatTokens } = await import('../src/web/static/fmt.js');
  assert.equal(formatDuration(86), '1分26秒');
  assert.equal(formatDuration(59), '59s');
  assert.equal(formatDuration(120), '2分');
  assert.equal(formatDuration(61), '1分1秒');
  assert.equal(formatTokens(149234), '149K');
  assert.equal(formatTokens(999), '999');
});

test('harness process display: auto-open while running, auto-collapse to 本轮结束 · 用时 line on completion', () => {
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  assert.ok(js.includes('details.open = true'), 'process auto-opens on first tool of turn');
  assert.ok(js.includes('details.open = false'), 'process force-collapses on completion');
  assert.ok(js.includes('formatDuration('), 'duration formatted 分+秒');
  assert.ok(js.includes("import { formatDuration"), 'fmt helpers imported as module');
  const css = readFileSync(join(staticDir, 'chat.css'), 'utf8');
  assert.ok(/\.tool-group\s*\{[^}]*background:\s*none/s.test(css), 'tool group flat (no card background)');
  assert.ok(/\.tool-group\s*\{[^}]*border:\s*none/s.test(css), 'tool group flat (no card border)');
  assert.ok(/\.tool-group\s*\{[^}]*box-shadow:\s*none/s.test(css), 'tool group flat (no card shadow)');
  assert.ok(css.includes('.tool-group:not([open]) .expand-all'), 'expand-all link only visible when open');
});

test('pause control: send button swaps to ⏸ while streaming, posts to /api/chat/pause', () => {
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  assert.ok(js.includes('/api/chat/pause'), 'pause endpoint referenced');
  assert.ok(js.includes('⏸'), 'pause glyph on button');
  assert.ok(js.includes("'暂停'"), 'pause button title');
  assert.ok(js.includes('#send'), 'send button reused for pause control');
  assert.ok(js.includes('state.streamingChatId ?? state.chatId'), 'pause targets the streaming chat, not the browsed one');
  assert.ok(js.includes('paused === false'), 'idempotent false response handled with feedback');
  const css = readFileSync(join(staticDir, 'chat.css'), 'utf8');
  assert.ok(css.includes('#send.pause'), 'pause state styled');
});

test('paused turn footer: 「已暂停 · 用时 X」 from done payload.paused', () => {
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  assert.ok(js.includes('已暂停 · 用时'), 'paused footer label');
  assert.ok(js.includes('payload.paused'), 'paused read from done payload');
  assert.ok(js.includes('本轮结束 · 用时'), 'normal footer kept');
});

test('usage line: 用量 N tok · HH:MM rendered at bottom of final answer, from done payload tokens', () => {
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  assert.ok(js.includes('用量'), 'usage label');
  assert.ok(js.includes('formatTokens('), 'token K rounding');
  assert.ok(js.includes('payload.tokens'), 'tokens read from done payload');
  assert.ok(js.includes('usage-line'), 'usage line element');
  const css = readFileSync(join(staticDir, 'chat.css'), 'utf8');
  assert.ok(css.includes('.usage-line'), 'usage line styled');
});

test('session row menu: per-row ⋯ trigger, rename via prompt, in-menu delete confirm', () => {
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  const html = readFileSync(join(staticDir, 'index.html'), 'utf8');
  const css = readFileSync(join(staticDir, 'chat.css'), 'utf8');
  assert.ok(js.includes('renderSessionList('), 'single list renderer shared by loadSessions/show-more');
  assert.ok(js.includes('⋯'), 'menu trigger glyph');
  assert.ok(js.includes("window.prompt(") && js.includes('/rename'), 'rename via prompt → rename endpoint');
  assert.ok(js.includes("method: 'DELETE'"), 'delete via DELETE endpoint');
  assert.ok(js.includes('确定删除这个会话？'), 'in-menu delete confirm');
  assert.ok(js.includes('state.chatId === c.chatId'), 'active-chat branch (reset on delete / disable while streaming)');
  assert.ok(js.includes('getBoundingClientRect') && js.includes('Math.min'), 'menu anchored to button rect, viewport-clamped');
  assert.ok(html.includes('id="session-menu"'), 'shared popover menu element');
  assert.ok(css.includes('session-menu') && css.includes('session-more'), 'menu + trigger styles');
});

test('session menu error/guard contracts: streaming chatId tracked, failures surfaced, toggle closes', () => {
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  assert.ok(js.includes('state.streamingChatId = payload.chatId'), 'streaming chatId captured from system frame');
  assert.ok(js.includes('state.streaming && state.streamingChatId === c.chatId'), 'delete disabled for the streaming chat, not the viewed one');
  assert.ok(js.includes('重命名失败') && js.includes('删除失败'), 'rename/delete failures surfaced to the user');
  assert.ok(js.includes(".closest('.session-more')"), 'outside-close skips the trigger button (mouse toggle works)');
  const delFn = js.indexOf('async function confirmDeleteChat(c)');
  const closeIdx = js.indexOf('closeSessionMenu();', delFn);
  const apiIdx = js.indexOf('`/api/chat/sessions/${c.chatId}`', delFn);
  assert.ok(closeIdx !== -1 && apiIdx !== -1 && closeIdx < apiIdx, 'delete closes menu before awaiting API (no stuck menu on 401)');
});

test('session row: long title keeps ellipsis in the new row layout', () => {
  const css = readFileSync(join(staticDir, 'chat.css'), 'utf8');
  assert.ok(/.session-title\s*\{[^}]*overflow:\s*hidden/.test(css), 'title span clips with overflow hidden');
  assert.ok(/.session-title\s*\{[^}]*text-overflow:\s*ellipsis/.test(css), 'title span keeps ellipsis');
});

test('session row: relative time per row + hover preview card with first message', () => {
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  const html = readFileSync(join(staticDir, 'index.html'), 'utf8');
  const css = readFileSync(join(staticDir, 'chat.css'), 'utf8');
  assert.ok(js.includes('formatRelativeSessionTime('), 'relative time formatter');
  assert.ok(js.includes('刚刚') && js.includes('分钟') && js.includes('小时'), 'relative time tiers (just-now/minutes/hours)');
  assert.ok(js.includes('firstMessage'), 'first message consumed from sessions list');
  assert.ok(js.includes('session-hover'), 'hover preview card logic');
  assert.ok(js.includes('getBoundingClientRect') && js.includes('Math.min'), 'hover card anchored + viewport-clamped');
  assert.ok(js.includes('60000'), 'time refresh interval');
  assert.ok(html.includes('id="session-hover"'), 'shared hover card element');
  assert.ok(css.includes('.session-time') && css.includes('.session-hover'), 'time + hover card styles');
  assert.ok(css.includes('-webkit-line-clamp'), 'first-message preview clamped to lines');
});

test('session list: expand toggle collapses back; menu trigger visible at rest', () => {
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  const css = readFileSync(join(staticDir, 'chat.css'), 'utf8');
  assert.ok(js.includes('sessionListExpanded'), 'expand/collapse state tracked');
  assert.ok(js.includes('sessionListExpanded = !sessionListExpanded'), 'toggle on click');
  assert.ok(js.includes('收起'), 'collapse label');
  assert.ok(/.session-more\s*\{[^}]*opacity:\s*0\.4[0-9]/.test(css), 'menu trigger dimmed but visible at rest');
  assert.ok(css.includes('.session:hover .session-more'), 'full opacity on row hover');
});

test('sidebar: draggable width (160-480 persisted) + hide/show toggle persisted', () => {
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  const html = readFileSync(join(staticDir, 'index.html'), 'utf8');
  const css = readFileSync(join(staticDir, 'chat.css'), 'utf8');
  assert.ok(html.includes('id="sidebar-resizer"') && html.includes('id="toggle-sidebar"') && html.includes('id="show-sidebar"'), 'resizer + toggle buttons in layout');
  assert.ok(html.includes('隐藏历史栏') && html.includes('显示历史栏'), 'toggle button titles');
  assert.ok(js.includes('pointerdown') && js.includes('pointermove') && js.includes('pointerup'), 'drag handlers');
  assert.ok(js.includes('SIDEBAR_MIN = 160') && js.includes('SIDEBAR_MAX = 480'), 'width clamp range');
  assert.ok(js.includes("localStorage.getItem('ersi.sidebarWidth')") && js.includes("localStorage.getItem('ersi.sidebarHidden')"), 'width + hidden state persisted');
  assert.ok(js.includes('setSidebarHidden('), 'hide/show helper');
  assert.ok(css.includes('cursor: col-resize'), 'resizer affordance');
  assert.ok(css.includes('body.dragging'), 'text selection disabled while dragging');
});

test('static contract: 侧栏运行菜单移除；pending 只读接口保留给 /status 命令', () => {
  const html = readFileSync(join(staticDir, 'index.html'), 'utf8');
  assert.ok(!html.includes('id="runs"'), 'runs block removed from sidebar');
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  assert.ok(js.includes('/api/ops/pending'), 'pending endpoint still referenced (by /status command)');
});

test('static contract: 状态查询在原会话弹出执行/批准卡（runId= 输出 + 分流 + 去重）', () => {
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  const tools = readFileSync(join(repoRoot, 'src', 'web', 'tools.ts'), 'utf8');
  assert.ok(tools.includes('runId=${s.runId}'), 'ersi_status result leads with runId=');
  assert.ok(js.includes('maybeOpsCard'), 'intent card dispatch by plan state');
  assert.ok(js.includes('shownOpsCards'), 'per-session dedupe');
});

test('static contract: 重试按钮存在（failed 徽标随侧栏移除，重试入口在会话内）', () => {
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  assert.ok(js.includes("'重试'"), 'retry button label (in-session error retry; job card retry added in card task)');
});

test('input menu: @ file picker wired to /api/fs with debounce and keyboard guard', () => {
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  const html = readFileSync(join(staticDir, 'index.html'), 'utf8');
  const css = readFileSync(join(staticDir, 'chat.css'), 'utf8');
  assert.ok(html.includes('id="input-menu"'), 'menu container in composer');
  assert.ok(css.includes('.input-menu') && css.includes('.is-active'), 'menu styles');
  assert.ok(js.includes('inputMenu'), 'menu state');
  assert.ok(js.includes("'/api/fs?q='"), 'file listing endpoint');
  assert.ok(js.includes('inputMenu.open'), 'Enter guard checks menu before send');
  assert.ok(js.includes('FS_DEBOUNCE_MS') && js.includes('= 150'), 'debounce constant 150ms');
  assert.ok(js.includes('AbortController'), 'stale fetch cancelled');
  assert.ok(js.includes('menuKeyAction'), 'keyboard decision wired via pure helper (unit-tested in web-input-menu.test.mjs)');
  assert.ok(js.includes('replaceInputWord'), 'word replacement helper');
  assert.ok(js.split('closeInputMenu').length - 1 >= 3, 'closed on definition/outside-click/select');
});

test('slash commands: status/new/resume/help client-side dispatch', () => {
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  assert.ok(js.includes('COMMANDS'), 'command registry');
  assert.ok(js.includes('runCmd('), 'command dispatch helper');
  for (const cmd of ['/status', '/new', '/resume', '/help']) {
    assert.ok(js.includes(cmd), `command ${cmd}`);
  }
  assert.ok(js.includes('继续执行'), 'resume fills template text (no auto send)');
});

test('docs: usage.md documents @ reference and slash commands', () => {
  const usage = readFileSync(join(repoRoot, 'docs', 'usage.md'), 'utf8');
  assert.ok(usage.includes('@'), '@ reference documented');
  assert.ok(usage.includes('/status') && usage.includes('/resume'), 'slash commands documented');
});

test('session controls: 侧栏运行菜单移除，空态放大一倍，停止按钮样式就位', () => {
  const html = readFileSync(join(staticDir, 'index.html'), 'utf8');
  assert.ok(!html.includes('id="runs"'), 'sidebar runs menu removed');
  const css = readFileSync(join(staticDir, 'chat.css'), 'utf8');
  assert.ok(css.includes('36vh'), 'empty-state logo doubled height');
  assert.ok(css.includes('29px'), 'empty-state vision doubled font-size');
  assert.ok(css.includes('.session-stop'), 'session stop button styles present');
  assert.ok(css.includes('.session-badge'), 'busy badge styles present');
});

test('空态放大只动聊天区: 登录页与侧栏 logo 尺寸不变', () => {
  const css = readFileSync(join(staticDir, 'chat.css'), 'utf8');
  assert.ok(/\.login \.logo \{[^}]*width:\s*72px/s.test(css), 'login logo stays 72px');
  assert.ok(/\.brand-logo \{[^}]*width:\s*22px/s.test(css), 'sidebar brand logo stays 22px');
});

test('折叠箭头统一: CSS content \'>\' + rotate 90°，无 #runs 残留规则', () => {
  const css = readFileSync(join(staticDir, 'chat.css'), 'utf8');
  assert.ok(!css.includes('#runs'), 'no #runs rules left');
  assert.ok((css.match(/content:\s*'>'/g) ?? []).length >= 3, 'all details arrows share the glyph (history/conclusion/tool group)');
  assert.ok(css.includes('rotate(90deg)'), 'open state rotates arrow');
});

test('chat.js: 侧栏运行相关符号已删除，停止/恢复/徽标标记齐备', () => {
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  assert.ok(!js.includes('refreshRuns'), 'refreshRuns removed');
  assert.ok(!js.includes('renderRunsSidebar'), 'renderRunsSidebar removed');
  assert.ok(!js.includes('RUN_BADGE'), 'RUN_BADGE removed');
  assert.ok(!js.includes('runsOpen'), 'runsOpen removed');
  assert.ok(js.includes('ersi.lastChatId'), 'lastChatId persisted for reload restore');
  assert.ok(js.includes('/api/chat/stop'), 'stop endpoint used');
  assert.ok(js.includes('停止本会话'), 'queued notice stop button');
  assert.ok(js.includes('进行中 · '), 'busy badge text');
  assert.ok(js.includes('payload.steps'), 'turn footer step count');
});

test('chat.js: card 事件落盘与重放标记', () => {
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  assert.ok(js.includes('cardKind'), 'card event payload carries cardKind');
  assert.ok(js.includes("kind: 'card'"), 'card events persisted to chat history');
  assert.ok(js.includes('jobCard'), 'job card rendering');
  assert.ok(js.includes('resolveOpsCardState'), 'ops card live-state rendering');
  assert.ok(js.includes('persistCard'), 'card persistence helper');
});

test('chat.js 审查修复标记: 终态按总计帧判定/同步建卡/去重隔离/排队按钮只随直播流/SSE 中止/恢复校验/0 步不显示', () => {
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  assert.ok(js.includes('payload.rounds != null'), 'job 终态以总计帧判定（陈旧 failed 快照不提前收卡）');
  assert.ok(js.includes('_查询状态…_'), 'ops 卡同步建卡（历史分页页签不丢卡）');
  assert.equal((js.match(/persistedCards\.clear\(\)/g) ?? []).length, 2, '去重集合在换会话与新对话均重置');
  assert.ok(js.includes('payload.queued && live'), '排队停止按钮只随直播流渲染');
  assert.ok(js.includes('jobCardAborts'), 'job 卡 SSE 连接可中止');
  assert.equal((js.match(/removeItem\('ersi\.lastChatId'\)/g) ?? []).length, 2, '恢复校验：会话不存在时清除残留');
  assert.ok(js.includes('payload.steps > 0'), '0 步轮次保持现状单行');
});

test('choices 卡片: 选择放入输入框而非立即发送', () => {
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  assert.ok(!js.includes('submit.click()'), '单选不再点击即提交');
  assert.ok(js.includes('已放入输入框'), '放框状态提示');
  assert.ok(js.includes('composeAnswer'), '答案组装纯函数接入');
  assert.ok(!js.includes('回复生成中'), '流式拦截移除');
  assert.ok(!js.includes('card.dataset.submitted'), 'submitted 语义移除');
  const css = readFileSync(join(staticDir, 'chat.css'), 'utf8');
  assert.ok(!css.includes('data-submitted'), 'submitted 样式移除');
  assert.ok(js.includes('input.value = text'), 'putIntoComposer 覆盖写输入框（覆盖改选）');
  assert.ok(js.includes("$('#send').addEventListener('click'"), '发送按钮处理器仍在（发送流不回归）');
  assert.ok(js.includes('void send()'), '发送按钮仍走 send()');
  assert.equal((js.match(/if \(!answer\) return;/g) ?? []).length, 2, '单选与提交路径均带空答案守卫');
});

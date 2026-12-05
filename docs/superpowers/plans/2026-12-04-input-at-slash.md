# DreamGrad 输入框增强（@ 引用仓库文件 + / 快捷命令）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 输入框支持 `@` 引用仓库文件（只插路径、不注入内容）与 `/` 快捷命令菜单；Enter 发送 / Shift+Enter 换行语义不变。

**Architecture:** 新增只读 `GET /api/fs?q=` 端点（walk E-RSI + llm-rsi 两仓库返回匹配路径，纯列表不读内容）；前端在现有 textarea 上加一个绝对定位候选面板（复用 session-menu 弹层模式），`@` 触发文件候选（防抖 fetch），`/` 触发命令菜单（纯客户端分发），选中后以反引号路径/模板文本替换触发词。

**Tech Stack:** Node.js 内置 http + node:test；无框架无构建原生 ES module 前端（chat.js/chat.css/index.html）。

**Spec:** `docs/superpowers/specs/2026-12-04-input-at-slash-design.md`

## Global Constraints

- `/api/fs` 只读：只返回路径列表，绝不读文件内容；候选范围仅 E-RSI + llm-rsi 本地仓库，远端 `/mnt/data/XRSI` 不纳入。
- Enter（不带 Shift）发送、Shift+Enter 换行语义不变（现有 `chat.js:1192` 逻辑保留）。
- 任何新增文案/注释不得出现其他 Agent 编排框架品牌名（guard 测试扫描强制）。
- 工作区有用户未提交的 WIP 改动：commit 一律 `git add` 精确文件清单，禁止 `git add -A` / `.`。
- 前端沿用现有模式：`$`/`el`/`api` 助手、绝对定位弹层 + 外部点击关闭（session-menu 同款）。
- 提交信息末尾加 `Co-Authored-By: Claude <noreply@anthropic.com>`。

## Review Focus

1. **面板打开时按 Enter 误发送消息**（而非选中文件）——面板打开时 Enter/Tab 必须先走选中分支。→ Task 2 测试钉住：keydown 处理中 `inputMenu.open` 守卫。
2. **刚输入 `@`（q 为空）面板空白**——空 q 也要返回候选（前 50 个文件）。→ Task 1 测试钉住：`q=` 空串返回 >0 且 ≤50 条。
3. **仓库内 symlink 目录被跟进，列表逃出仓库边界**——walk 必须跳过符号链接。→ Task 1 测试钉住：symlink 指向 E-RSI 根的文件不出现在 llm-rsi 结果里。
4. **输入框失焦/点击别处后菜单残留遮挡界面**——外部点击与选中后都要关闭。→ Task 2 测试钉住：`closeInputMenu` 出现 ≥3 处（定义 + 外部点击 + 选中后）。
5. **`/resume` 不带 runId 时误发空消息**——只填模板文本进输入框，不自动 send。→ Task 3 测试钉住：`继续执行` 模板串存在且经 `runCmd` 分发。

---

### Task 1: 只读 /api/fs 文件列表端点

**Files:**
- Create: `src/web/fslist.ts`
- Modify: `src/web/server.ts`（import 区 + ops 路由之后新增路由；`node:path` import 补 `resolve`，模块顶部加 `const repoRoot = resolve(dirname(import.meta.dirname), '..');`）
- Test: `test/web-server.test.mjs`（顶部 helper 区加 `loginCookie`，文件尾部追加 4 个测试）

**Interfaces:**
- Produces: `GET /api/fs?q=<string>` → 200 `{ files: [{ repo: 'ersi' | 'llm-rsi', path: string }] }`；未登录 401；`q` 截断 200 字符；≤50 条；前缀匹配排在子串匹配前。
- Produces: `export async function listRepoFiles(q: string, roots: ReadonlyArray<{ repo: 'ersi' | 'llm-rsi'; root: string }>, limit?: number): Promise<Array<{ repo: string; path: string }>>`（limit 默认 50）

- [ ] **Step 1: Write the failing tests**

在 `test/web-server.test.mjs` 的 `cookieValue` 之后加 helper：

```js
async function loginCookie(srv, secrets) {
  const r = await req(`${srv.url}/api/auth/login`, { method: 'POST', body: { token: secrets.token }, csrf: false });
  return cookieValue(r.cookies);
}
```

文件尾部追加 4 个测试：

```js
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
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/web-server.test.mjs`
Expected: 4 个新测试 FAIL（路由不存在返回 404；首个 401 断言也失败）。

- [ ] **Step 3: Implement `listRepoFiles` in `src/web/fslist.ts` and the route in `src/web/server.ts`**

`src/web/fslist.ts`：
```ts
export type FsRepo = 'ersi' | 'llm-rsi';
export async function listRepoFiles(
  q: string,
  roots: ReadonlyArray<{ repo: FsRepo; root: string }>,
  limit = 50,
): Promise<Array<{ repo: FsRepo; path: string }>>
```
算法约定（测试已钉死，实现不得偏离）：
- 每个 root 递归 walk：`readdir(dir, { withFileTypes: true })`，**每层目录条目按名字 localeCompare 排序**（保证空 q 结果确定性）；目录名在 `new Set(['node_modules', '.git', 'dist', 'build', 'coverage'])` 或名字以 `.` 开头 → 跳过；`isSymbolicLink()` → 跳过（文件与目录都不跟进）；目录本身不进结果。
- 路径 = 仓库相对路径，posix 风格（`/` 分隔）。
- 匹配：`q.trim()` 为空 → 全收；否则 `path.toLowerCase().includes(q.toLowerCase())`。
- 排序：以 q 开头（忽略大小写）的排前，其次按路径长度升序，再按 localeCompare。
- 按 roots 传入顺序拼接两仓库结果，`slice(0, limit)`；visited 总数上限 10000（防病态）。
- root 不存在（llm-rsi 未检出）→ 该仓库返回空数组，不抛错。

`src/web/server.ts` 路由（`/api/ops/pending` 块之后）：
```ts
if (req.method === 'GET' && path === '/api/fs') {
  if (requireAuth() === null) return;
  const q = (url.searchParams.get('q') ?? '').slice(0, 200);
  const files = await listRepoFiles(q, [
    { repo: 'ersi', root: repoRoot },
    { repo: 'llm-rsi', root: resolveLlmRsiPath() },
  ]);
  sendJson(res, 200, { files });
  return;
}
```
（`resolveLlmRsiPath` 已在 server.ts 导入；`repoRoot` 按 Files 说明新增。）

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/web-server.test.mjs`
Expected: 全 PASS。

- [ ] **Step 5: Typecheck**

Run: `npm run typecheck`
Expected: 干净通过。

- [ ] **Step 6: Commit**

```bash
git add src/web/fslist.ts src/web/server.ts test/web-server.test.mjs
git commit -m "feat(web): GET /api/fs 只读文件列表端点（@ 引用候选）"
```

---

### Task 2: 输入候选面板骨架 + @ 文件候选

**Files:**
- Modify: `src/web/static/index.html`（`#composer` 内、textarea 之后加 `<div id="input-menu" class="input-menu hidden" role="listbox"></div>`）
- Modify: `src/web/static/chat.css`（`.input-menu` 样式族）
- Modify: `src/web/static/chat.js`
- Test: `test/web-static.test.mjs`

**Interfaces:**
- Consumes: `GET /api/fs`（Task 1）。
- Produces（Task 3 依赖）：模块级 `const inputMenu = { open: false, mode: 'file', q: '', items: [], active: 0 };`（item 形状 `{ label, sub, value, disabled? }`）；函数 `triggerInputMenu()`、`closeInputMenu()`、`renderInputMenu()`、`replaceInputWord(replacement)`；常量 `FS_DEBOUNCE_MS = 150`。本任务 `/` 触发时直接 `closeInputMenu()`（命令菜单留给 Task 3）。

- [ ] **Step 1: Write the failing test**

```js
test('input menu: @ file picker wired to /api/fs with debounce and keyboard guard', () => {
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  const html = readFileSync(join(staticDir, 'index.html'), 'utf8');
  const css = readFileSync(join(staticDir, 'chat.css'), 'utf8');
  assert.ok(html.includes('id="input-menu"'), 'menu container in composer');
  assert.ok(css.includes('.input-menu') && css.includes('.is-active'), 'menu styles');
  assert.ok(js.includes('inputMenu'), 'menu state');
  assert.ok(js.includes("'/api/fs'"), 'file listing endpoint');
  assert.ok(js.includes('inputMenu.open'), 'Enter guard checks menu before send');
  assert.ok(js.includes('FS_DEBOUNCE_MS') && js.includes('= 150'), 'debounce constant 150ms');
  assert.ok(js.includes('AbortController'), 'stale fetch cancelled');
  assert.ok(js.includes('ArrowDown') && js.includes('ArrowUp'), 'keyboard navigation');
  assert.ok(js.includes('replaceInputWord'), 'word replacement helper');
  assert.ok(js.split('closeInputMenu').length - 1 >= 3, 'closed on definition/outside-click/select');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/web-static.test.mjs`
Expected: 新测试 FAIL（`input-menu`/`inputMenu` 等标记不存在）。

- [ ] **Step 3: Implement menu skeleton and file mode**

`index.html`：`#composer` 内加 `<div id="input-menu" class="input-menu hidden" role="listbox"></div>`。

`chat.css`：
```css
#composer { position: relative; } /* 若已有则不改 */
.input-menu { position: absolute; bottom: calc(100% + 8px); left: 8px; right: 8px; max-height: 240px; overflow-y: auto; z-index: 30; background: var(--panel); border: 1px solid var(--border); border-radius: 10px; }
.input-menu-item { display: flex; justify-content: space-between; gap: 10px; padding: 7px 10px; font-size: 13px; cursor: pointer; }
.input-menu-item.is-active { background: var(--accent-soft); }
.input-menu-item .sub { color: var(--muted); font-size: 12px; }
.input-menu-item.is-disabled { color: var(--muted); cursor: default; }
```
（颜色变量沿用现有 `--panel/--border/--accent-soft/--muted`；`.hidden` 已存在。）

`chat.js`（一次写全，测试钉死标记）：
1. 模块级：`const inputMenu = { open: false, mode: 'file', q: '', items: [], active: 0 };`、`const FS_DEBOUNCE_MS = 150;`、`let fsDebounce = null; let fsAbort = null;`。
2. `triggerInputMenu()`：取 `value.slice(0, selectionStart)`，正则 `/(?:^|\s)([@/])(\S*)$/` 匹配触发词；无匹配或 `state.streaming` → `closeInputMenu()`。`@` → mode `'file'`，防抖 150ms 后 `api('/api/fs?q=' + encodeURIComponent(q))`（新请求先 `fsAbort.abort()` 换新 AbortController），`json.files` 映射为 `{ label: f.path, sub: f.repo, value: f.path }`，空结果 → 单条 `{ label: '无匹配文件', disabled: true }`；`/` → 本任务直接 `closeInputMenu()`。每次更新 `active = 0` 后 `renderInputMenu()`。
3. `renderInputMenu()`：重建 `#input-menu` 子节点（`el('div', 'input-menu-item' + (active?' is-active':'') + (disabled?' is-disabled':''), label)` + sub 小字）；item 绑定 click 选中、mouseenter 置 active；`hidden` 类随 `inputMenu.open` 切换。
4. keydown：现有 `$('#input').addEventListener('keydown', ...)`（chat.js:1192）顶部插入面板分支——`inputMenu.open` 时：Enter/Tab → 选中当前项并 `e.preventDefault(); return;`；ArrowDown/ArrowUp → 移动 active 并重渲染；Escape → `closeInputMenu()`；以上都不得落入 Enter 发送分支。
5. 选中文件：`replaceInputWord('`' + item.value + '`')`（反引号包路径）。
6. `replaceInputWord(replacement)`：按触发词正则的 match.index 定位词起点，拼接 `before + replacement + after` 写回 `#input`，光标移到末尾、聚焦输入框、`closeInputMenu()`、`updateSendState()`。
7. 外部点击：现有 session-menu 的全局 click 监听里加 `if (inputMenu.open && e.target !== $('#input') && !$('#input-menu').contains(e.target)) closeInputMenu();`。

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/web-static.test.mjs`
Expected: 全 PASS。

- [ ] **Step 5: Full suite + typecheck**

Run: `npm test && npm run typecheck`
Expected: 全绿 + tsc 干净。

- [ ] **Step 6: Commit**

```bash
git add src/web/static/chat.js src/web/static/chat.css src/web/static/index.html test/web-static.test.mjs
git commit -m "feat(web): 输入框 @ 文件候选面板（防抖 /api/fs + 键盘导航 + 反引号路径插入）"
```

---

### Task 3: / 快捷命令菜单与使用说明

**Files:**
- Modify: `src/web/static/chat.js`
- Modify: `docs/usage.md`
- Test: `test/web-static.test.mjs`

**Interfaces:**
- Consumes: Task 2 的 `inputMenu`/`triggerInputMenu`/`renderInputMenu`/`replaceInputWord`；现有 `api()`、`addBubble()`、`resetToNewChat()`、`updateSendState()`。
- Produces: `const COMMANDS = [...]`；`async function runCmd(cmd)`；trigger/render 的 `mode === 'cmd'` 分支。

- [ ] **Step 1: Write the failing tests**

```js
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
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/web-static.test.mjs`
Expected: 2 个新测试 FAIL。

- [ ] **Step 3: Implement command registry, dispatch, and docs**

`chat.js`：
1. 模块级 `const COMMANDS = [{ cmd: '/status', desc: '运行状态概览' }, { cmd: '/new', desc: '新建对话' }, { cmd: '/resume', desc: '续跑指定 run（走浏览器批准）' }, { cmd: '/help', desc: '快捷命令说明' }];`
2. `triggerInputMenu()` 的 `/` 分支（替换 Task 2 的直接关闭）：mode `'cmd'`，`items = COMMANDS.filter((c) => c.cmd.slice(1).includes(q)).map((c) => ({ label: c.cmd, sub: c.desc, value: c.cmd }))`，空结果 → 单条 `{ label: '无匹配命令', disabled: true }`。
3. 选中命令 → `await runCmd(item.value)`。
4. `async function runCmd(cmd)`：
   - `/status`：`const { json } = await api('/api/ops/pending');` 统计 `json?.runs` 的 kind 计数（draft/frozen/active/failed），`addBubble('system', { note: '**运行状态**：草稿 X · 已冻结 X · 执行中 X · 已失败 X' })`，随后 `replaceInputWord('')` 清词。**不发消息给模型。**
   - `/new`：`replaceInputWord('')`；`resetToNewChat()`。
   - `/resume`：`replaceInputWord('继续执行')`（触发词后的残留文本如 runId 原样保留在输入框，由用户确认后 Enter 发送，走既有「继续执行 <runId>」意图流）。**不自动 send。**
   - `/help`：`addBubble('system', { note: '**输入框**：\`@\` 引用仓库文件 · \`/status\` 运行状态 · \`/new\` 新对话 · \`/resume <runId>\` 续跑 · \`/help\` 本说明。Enter 发送，Shift+Enter 换行。' })`，随后 `replaceInputWord('')`。
   - 文案不得出现其他 Agent 编排框架品牌名（guard 扫描强制）。

`docs/usage.md`：加「输入框快捷输入」小节——`@` 引用仓库文件（只插路径、Agent 自行读取）、`/status` 运行状态、`/new` 新对话、`/resume <runId>` 续跑模板、`/help` 帮助、Enter 发送 / Shift+Enter 换行。

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/web-static.test.mjs`
Expected: 全 PASS。

- [ ] **Step 5: Full suite + typecheck**

Run: `npm test && npm run typecheck`
Expected: 全绿 + tsc 干净。

- [ ] **Step 6: Commit**

```bash
git add src/web/static/chat.js docs/usage.md test/web-static.test.mjs
git commit -m "feat(web): / 快捷命令菜单（status/new/resume/help）与使用说明"
```

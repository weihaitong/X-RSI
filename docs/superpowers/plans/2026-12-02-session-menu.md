# 会话行下拉菜单（编辑标题 / 删除会话）实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** DreamGrad 侧栏每个会话行获得 `⋯` 下拉菜单：编辑标题（prompt 改名）、删除会话（菜单内二次确认），后端补齐 rename/delete 两个端点。

**Architecture:** 后端在 `history.ts` 增加 `renameChat`/`deleteChat`（index.json 元数据 + JSONL 文件管理），`server.ts` 注册两个走 `requireMutationGuard` 的路由；前端在无框架 chat.js 中把列表渲染合并为单一函数并挂一个共享 popover 菜单（定位到按钮 rect、视口夹紧；外点/Escape/滚动关闭——参照外部工作台的会话行菜单交互模式）。

**Tech Stack:** Node ≥22 原生 http + node:test（`npm test`）、tsc（`npm run typecheck`）；前端原生 ES module（无框架无构建），vendored marked/DOMPurify 不动。

**Spec:** `docs/superpowers/specs/2026-12-02-session-menu-design.md`

## Global Constraints

- 变更端点走 `requireMutationGuard`（Origin + CSRF 头 `x-requested-with: ersi-web`）；401/403 语义与现有端点一致。
- 命名守卫：全仓库（src/bin/docs/test/config、package.json）不得出现外部参照项目品牌名——代码、注释、文档、提交信息一律写「外部工作台」，不得点名。
- chatId 必须先通过 `/^[A-Za-z0-9._-]{1,64}$/` 校验才允许进入文件路径拼接（防穿越）。
- title trim 后非空且 ≤40 字，存储 trim 后的值；rename 不得 bump updatedAt（列表顺序不变）。
- 前端无框架：chat.js 必须过 `node --check --input-type=module` 解析守卫；白色简约主题（`--bg` 浅色 / `--panel` 白）现有 theme 测试不得破坏。
- 提交到 `feat/web-console` 分支，提交信息前缀 `feat(web):`；每个任务结束时对应测试通过。

## Review Focus

1. **删除当前打开的会话后 UI 停在已删会话** → 删的是当前会话时重置为新对话空态（Task 3 契约：`state.chatId === c.chatId` 分支 + `resetToNewChat`）。
2. **正在流式对话的会话被删**（JSONL 删后事件续写产生孤儿）→ 该会话删除项禁用（Task 3 契约：同一分支断言 streaming 禁用）。
3. **删除后 JSONL 文件残留**（磁盘垃圾）→ Task 2 测试断言文件确实消失。
4. **rename 把会话顶到列表最前**（顺序被意外打乱）→ Task 1 测试断言 updatedAt 不变、列表顺序不变。
5. **菜单在视口底部/右侧被裁剪** → Task 3 契约断言 `getBoundingClientRect` 定位 + `Math.min` 夹紧。

---

### Task 1: 重命名端点（后端）

**Files:**
- Modify: `src/web/history.ts`（新增 `renameChat`）
- Modify: `src/web/server.ts`（新增 rename 路由，放在 chat 段 `/api/chat/messages` GET 历史路由之后）
- Test: `test/web-server.test.mjs`

**Interfaces:**
- Produces: `renameChat(stateRoot: string, user: string, chatId: string, title: string): Promise<boolean>` — loadWebIndex 找不到该 chat → `false`；找到 → 只改 `title`（存 trim 后值），saveWebIndex，返回 `true`。**不 bump updatedAt**。
- 路由：`POST /api/chat/sessions/<chatId>/rename`，body `{title}`。校验顺序：requireMutationGuard → chatId 正则 → body.title 为 string 且 trim 非空且 ≤40（否则 400）→ renameChat false → 404，true → 200 `{}`。

- [ ] **Step 1: 写失败测试**（web-server.test.mjs 末尾追加，用现有 `startServer`/`req`/`cookieValue` 助手）

```js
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
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/web-server.test.mjs`
Expected: FAIL — rename 请求得到 404（路由未注册）

- [ ] **Step 3: 实现 `renameChat` 与路由**

`history.ts`：`export async function renameChat(...)` 按 Interfaces 块实现（结构仿照 `touchChat`）。
`server.ts`：在 chat 段注册 `POST` 路由，`segments.length === 5 && segments[4] === 'rename'`，复用现有 `requireMutationGuard`/`readBody`/chatId 正则。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test test/web-server.test.mjs`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/web/history.ts src/web/server.ts test/web-server.test.mjs
git commit -m "feat(web): 会话重命名端点 POST /api/chat/sessions/:id/rename"
```

---

### Task 2: 删除端点（后端）

**Files:**
- Modify: `src/web/history.ts`（新增 `deleteChat`）
- Modify: `src/web/server.ts`（新增 DELETE 路由，与 Task 1 路由相邻）
- Test: `test/web-server.test.mjs`

**Interfaces:**
- Consumes: 无（与 Task 1 并列，直接复用 `loadWebIndex`/`saveWebIndex`/`seqCache`）。
- Produces: `deleteChat(stateRoot: string, user: string, chatId: string): Promise<boolean>` — index 中找不到 → `false`；找到 → 从 index 移除并 saveWebIndex，`rmSync(chatFile(...), { force: true })` 删 JSONL，`seqCache.delete(chatFile(...))` 清计数缓存，返回 `true`。
- 路由：`DELETE /api/chat/sessions/<chatId>`（无 body 读取）。requireMutationGuard → chatId 正则（400）→ deleteChat false → 404，true → 200 `{}`。

- [ ] **Step 1: 写失败测试**

```js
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
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/web-server.test.mjs`
Expected: FAIL — DELETE 请求得到 404

- [ ] **Step 3: 实现 `deleteChat` 与路由**

`history.ts`：按 Interfaces 块实现（需 import `rmSync` from `node:fs`）。
`server.ts`：注册 `DELETE` 路由，`segments.length === 4`，复用 guard 与正则。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test test/web-server.test.mjs`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/web/history.ts src/web/server.ts test/web-server.test.mjs
git commit -m "feat(web): 会话删除端点 DELETE /api/chat/sessions/:id（元数据+JSONL+seq 缓存）"
```

---

### Task 3: 前端会话行菜单（chat.js / index.html / chat.css）

**Files:**
- Modify: `src/web/static/chat.js`（合并列表渲染 + 菜单交互）
- Modify: `src/web/static/index.html`（共享 popover `#session-menu`）
- Modify: `src/web/static/chat.css`（行内 `⋯` 按钮 + 弹出菜单样式）
- Test: `test/web-static.test.mjs`

**Interfaces:**
- Consumes: `POST /api/chat/sessions/<chatId>/rename`（Task 1）、`DELETE /api/chat/sessions/<chatId>`（Task 2）；现有 `api()` 助手（DELETE 需传 `body: {}` 以触发 CSRF 头）。
- Produces（前端内部，契约测试锚定的名字）:
  - `renderSessionList(list)` — 渲染传入数组到 `#session-list`；`loadSessions` 取前 10 调它 + 控制 `#show-more`；show-more 处理器取全量调它。行结构：标题 + `⋯` 按钮 `button.session-more`（`event.stopPropagation()`，点击打开菜单）。
  - `openSessionMenu(chat, anchorRect)` — `#session-menu` 显示于 `getBoundingClientRect` 右下方，`Math.max/Math.min` 夹紧到视口；外点/Escape/滚动关闭（document mousedown + window scroll/keydown）。
  - `resetToNewChat()` — 从 `#new-chat` 处理器抽取：`state.chatId = null; state.cursor = null;` 清空 timeline、隐藏 `#load-earlier`、`printTimeLine(nowHHMM())`。
  - 菜单项：**编辑标题** → `window.prompt('会话名称', 当前标题)` → POST rename → `loadSessions()`；**删除会话** → 菜单切换确认态「确定删除这个会话？/删除/取消」→ DELETE → `loadSessions()`；若 `state.chatId === c.chatId` 且该会话在流式中（`state.streaming`）→ 删除项 `disabled`；删的是当前打开的会话 → 先 `resetToNewChat()`。
- index.html：`</aside>` 前或 body 末尾加 `<div id="session-menu" class="session-menu hidden" role="menu"></div>`（`position: fixed`）。
- chat.css：`.session { position: relative }`；`.session-more` 默认隐藏、行 hover 显现；`#session-menu` 白面板（`var(--panel)`/`var(--border)`/`var(--shadow)`）+ 菜单项按钮 + 确认态样式；不破坏现有 theme 测试。

- [ ] **Step 1: 写失败契约测试**（web-static.test.mjs 追加）

```js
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
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/web-static.test.mjs`
Expected: FAIL — `renderSessionList(` 等断言不成立

- [ ] **Step 3: 实现前端**（按 Interfaces 块；`#new-chat` 处理器改调 `resetToNewChat()`）

菜单弹出后只渲染两个按钮（`el('button', ...)` + `textContent`，不接 innerHTML 模板字符串）；确认态把菜单内容换为提示行 + 删除/取消两个按钮（删除按钮 `is-danger` 样式）。菜单状态记在模块级 `sessionMenu = { chatId }`。

- [ ] **Step 4: 全量验证**

Run: `npm test` 与 `npm run typecheck`
Expected: 全部通过（含新增契约测试、既有 layout/theme/命名守卫、chat.js ES module 解析守卫）

- [ ] **Step 5: 提交**

```bash
git add src/web/static/chat.js src/web/static/index.html src/web/static/chat.css test/web-static.test.mjs
git commit -m "feat(web): 侧栏会话行下拉菜单——编辑标题/删除（外部工作台交互模式）"
```

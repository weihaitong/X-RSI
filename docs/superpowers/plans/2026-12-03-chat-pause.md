# 聊天暂停（方案 A：abort 中止本轮）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 会话（轮次）流式进行中，用户可点击暂停按钮中止本轮，保留部分输出与上下文，可发新消息继续。

**Architecture:** 前端流式期间把发送按钮换成暂停按钮，点击 POST `/api/chat/pause`；pi-hub 的 `pauseChat` 置暂停标志、调用 Pi SDK `abort()`、入队 system 提示；SDK 收尾的 `agent_settled` 投影为 done 事件并携带 `paused` 标志，前端渲染「已暂停 · 用时 X」。无新依赖，无新流协议。

**Tech Stack:** Node 24 + `node:test`（现有套件）、TypeScript（node strip-types）、@earendil-works/pi-coding-agent 1.6.0、原生 fetch/SSE。

**Spec:** `docs/superpowers/specs/2026-12-03-chat-pause-design.md`

## Global Constraints

- 不新增依赖；不改变现有流协议（SSE 帧、事件 kind）。
- 路由沿用现有模式：`requireMutationGuard()`、`readBody`、chatId 正则 `/^[A-Za-z0-9._-]{1,64}$/`。
- 固定文案：system note =「本轮已暂停，可输入新消息继续。」；暂停收尾标签 =「已暂停 · 用时 X」；正常收尾标签 =「本轮结束 · 用时 X」。
- Pi SDK 只有 abort 语义，无原轮续传；暂停后靠用户发新消息继续。
- 测试与实现走 TDD：先写失败测试、跑红、最小实现、跑绿、提交。

## Review Focus

1. **暂停与 settle 竞态**：点击暂停的瞬间轮次刚好结束 → `pauseChat` 返回 `false`，不得误置 paused 标志（Task 1 idle 测试 + Task 2 幂等测试）。
2. **历史回放一致性**：`paused` 随 done 事件落盘 JSONL，回放时标签一致（Task 1 断言 done payload 含 paused；Task 3 断言 finishTurn 分支）。
3. **SSE 断开后暂停仍可用**：pause 是独立 HTTP 请求，不依赖流存活（Task 2 端点测试独立于流）。
4. **未知 chatId / 无会话**：pause 返回 200 `{paused:false}`，绝不 500（Task 2）。
5. **按钮只出现在流式期间**：空闲态恢复发送按钮，避免误点（Task 3 静态断言 setStreaming 分支）。

---

### Task 1: pi-hub 暂停中枢（abort + 提示 + paused 标志）

**Files:**
- Modify: `src/web/pi-hub.ts`（`PiSessionLike`、`ChatState`、`project()`、`PiHub`、`prompt()` 复位处）
- Test: `test/web-pi-hub.test.mjs`（`fakeBindings` 增加 `abort`；新增 3 个测试）

**Interfaces:**
- Consumes: 无（基础层）。
- Produces:
  - `PiSessionLike.abort(): Promise<void>`
  - `PiHub.pauseChat(chatId: string): Promise<boolean>` —— 会话忙时调 abort、入队 note、置 `st.pausedThisTurn=true`、返回 true；无会话或空闲返回 false。
  - done 事件 payload 增加 `paused: boolean`（`agent_settled` 投影时取 `st.pausedThisTurn`）；`prompt()` 开头复位 `st.pausedThisTurn = false`。

- [ ] **Step 1: 写失败测试**

在 `web-pi-hub.test.mjs` 的 `fakeBindings` 假会话上增加 `abort`（记入 record），并新增：

```js
test('pauseChat: busy session → abort called, queue note, done carries paused flag', async () => {
  // ensureChat 后 session.isStreaming = true；session.prompt 置空实现（不自动发事件）
  // const gen = hub.prompt('chat-1', 'hello'); await gen.next(); // 用户事件
  // assert.equal(await hub.pauseChat('chat-1'), true);
  // session.emit({type:'agent_settled'});
  // 排空 gen：
  //   断言 record 含 { abort: true }
  //   断言 system note 存在且 payload.note.includes('已暂停')
  //   断言 done 事件 payload.paused === true
});

test('pauseChat: idle session → false, no abort, no note', async () => {
  // isStreaming = false → pauseChat 返回 false；events 中无 system note；record 无 abort
});

test('next prompt resets the paused flag: done carries paused=false', async () => {
  // 第一次 prompt 中 pauseChat → done.paused === true
  // 第二次 prompt（不再 pause）→ done.paused === false
});
```

- [ ] **Step 2: 跑测试验证失败**

Run: `node --test test/web-pi-hub.test.mjs`
Expected: 新增 3 个测试失败（`pauseChat` 不存在 / done 无 paused），其余通过。

- [ ] **Step 3: 实现 `pi-hub.ts`**

- `PiSessionLike` 增加 `abort(): Promise<void>;`
- `ChatState` 增加 `pausedThisTurn: boolean`（初始化 false）。
- `project(event, toolNames, turnTokens, paused)` 增加第 4 参；`agent_settled` 分支的 done payload 改为 `{ delta: '', done: true, tokens: turnTokens, paused: paused === true }`；subscribe 调用点传 `st.pausedThisTurn`。
- `prompt()` 在 reset 块（`st.turn = {...}` 处）加 `st.pausedThisTurn = false;`
- 新增 `pauseChat(chatId)`：`chatState(chatId)`；`!st.session || st.session.isStreaming !== true` → 返回 false；否则置 `st.pausedThisTurn = true`、`enqueue` system note（`{ note: '本轮已暂停，可输入新消息继续。' }`，markDone=false）、`await st.session.abort()`、返回 true。导出类型 `PiHub` 增加 `pauseChat(chatId: string): Promise<boolean>`，`createPiHub` 返回值加 `pauseChat`。

- [ ] **Step 4: 跑测试验证通过**

Run: `node --test test/web-pi-hub.test.mjs`
Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git add src/web/pi-hub.ts test/web-pi-hub.test.mjs
git commit -m "feat(web): pauseChat abort semantics with queue note and paused flag"
```

---

### Task 2: 服务端暂停端点

**Files:**
- Modify: `src/web/server.ts`（在 `/api/chat/messages` 路由之后新增路由）
- Test: `test/web-server.test.mjs`（沿用现有 deps 注入与路由测试风格）

**Interfaces:**
- Consumes: `deps.hub.pauseChat(chatId: string): Promise<boolean>`（Task 1）。
- Produces: `POST /api/chat/pause`，body `{ chatId }` → 200 `{ paused: boolean }`；body 缺 chatId 或非法 → 400；未登录 → 401（requireMutationGuard）。

- [ ] **Step 1: 写失败测试**

```js
test('POST /api/chat/pause: busy chat → hub.pauseChat called, 200 {paused:true}', async () => {
  // deps.hub.pauseChat 桩返回 true；POST { chatId:'c1' } → 200、body.paused === true、桩收到 'c1'
});
test('POST /api/chat/pause: idle/unknown chat → 200 {paused:false}, never 500', async () => {
  // 桩返回 false → 200 {paused:false}
});
test('POST /api/chat/pause: invalid chat-id → 400; unauthenticated → 401', async () => {
  // chatId 不合 /^[A-Za-z0-9._-]{1,64}$/ → 400；无守卫 → 401
});
```

- [ ] **Step 2: 跑测试验证失败**

Run: `node --test test/web-server.test.mjs`
Expected: 新增测试失败（端点不存在），其余通过。

- [ ] **Step 3: 实现路由**

在 `/api/chat/messages` 之后插入：`req.method === 'POST' && path === '/api/chat/pause'` 分支——`requireMutationGuard()`、`readBody`、chatId 校验（同正则，缺省 400）、`const paused = await deps.hub.pauseChat(chatId)`、`sendJson(res, 200, { paused })`。

- [ ] **Step 4: 跑测试验证通过**

Run: `node --test test/web-server.test.mjs`
Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git add src/web/server.ts test/web-server.test.mjs
git commit -m "feat(web): POST /api/chat/pause endpoint (idempotent)"
```

---

### Task 3: 前端暂停按钮与「已暂停」收尾

**Files:**
- Modify: `src/web/static/chat.js`（`setStreaming`、`finishTurn`、新增 `pauseChat()` 请求函数、`#send` 点击路由）
- Modify: `src/web/static/chat.css`（`#send.pause` 样式，沿用 celadon 主色）
- Test: `test/web-static.test.mjs`（静态断言，沿用现有 `js.includes` 风格）

**Interfaces:**
- Consumes: `POST /api/chat/pause`（Task 2）、done 事件 `payload.paused`（Task 1）。
- Produces: 无对外接口（纯前端）。

- [ ] **Step 1: 写失败测试**

```js
test('pause control: send button swaps to ⏸ while streaming, posts to /api/chat/pause', () => {
  // js.includes('/api/chat/pause')、js.includes('⏸')、js.includes('setStreaming(') 与按钮切换逻辑标记
  // html/css: '#send' 样式可切换（css.includes('#send.pause')）
});
test('paused turn footer: 「已暂停 · 用时 X」 label from done payload.paused', () => {
  // js.includes('已暂停 · 用时')、js.includes('payload.paused')、js.includes('本轮结束 · 用时')
});
```

- [ ] **Step 2: 跑测试验证失败**

Run: `node --test test/web-static.test.mjs`
Expected: 新增测试失败，其余通过。

- [ ] **Step 3: 实现前端**

- `setStreaming(on)`：on=true 时 `#send` 内容换成 ⏸（title=暂停、加 `pause` class），点击路由到 `pauseChat()`；on=false 恢复原发送图标（title=发送）。流式期间不禁用该按钮。
- 新增 `async function pauseChat()`：`fetch('/api/chat/pause', { method:'POST', headers:{'content-type':'application/json','x-requested-with':CSRF}, body: JSON.stringify({ chatId: state.chatId }) })`；非 2xx → `addBubble('system', { error: ... })`；成功无需额外动作（done 事件经现有 SSE 到达）。按钮点击处区分 `state.streaming`：流式中走 pauseChat，否则走 send。
- `finishTurn(payload, target, at)`：label 改为 `payload.paused ? '已暂停 · 用时 …' : '本轮结束 · 用时 …'`（复用同一 `formatDuration(secs)`）。
- `chat.css`：`#send.pause` 沿用现有按钮色与圆形形态（视觉细节自定，不引入新色板）。

- [ ] **Step 4: 跑测试验证通过**

Run: `node --test test/web-static.test.mjs`
Expected: 全部 PASS。

- [ ] **Step 5: 全量验证 + 提交**

Run: `npm test && npx tsc -p tsconfig.json --noEmit`
Expected: 全绿、typecheck 干净。

```bash
git add src/web/static/chat.js src/web/static/chat.css test/web-static.test.mjs
git commit -m "feat(web): pause button during streaming and 已暂停 turn footer"
```

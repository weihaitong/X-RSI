# DreamGrad 会话控制与详情增强实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 按已批准设计实现 DreamGrad 9 条会话控制与详情增强（空态放大、进行中可见与总步骤/耗时、箭头统一、删侧栏运行、可暂停可停止、刷新恢复、停止按会话隔离、排队提示可停止、#9 回归）。

**Architecture:** 会话忙状态由 pi-hub 内存记账并合并进会话列表接口；「停止」= SDK `clearQueue()` + `abort()`（按 chatId 隔离）；job/操作卡以 kind='card' 事件持久化进 JSONL，重放按实时状态渲染；总步骤/总耗时来自 state.json 新增字段（核心 loop 只加计数不动逻辑）。

**Tech Stack:** Node 22 + TypeScript（无框架无构建前端）、node:test、原生 ES module、localStorage。测试命令 `npm test`（`node --test "test/*.test.mjs"`）、类型检查 `npm run typecheck`。

**Spec:** `docs/superpowers/specs/2026-12-04-dreamgrad-session-controls-design.md`（本计划从 spec 论证，执行者两篇都要读）

## Global Constraints

- 基线 = **当前工作区**（loop.ts/ops.ts/jobs.ts 等有未提交改动）；提交时只 `git add` 本任务列出的文件，**禁止 `git add -A`/`.`**；文件级 add 会把该文件既有未提交改动一并带入，属预期。提交到当前分支（main），不 push。
- 测试与类型检查全绿才算任务完成；新增测试文件放 `test/` 下 `*.test.mjs`，由 `npm test` 通配收集。
- 不新增依赖；state.json **只加字段**（`steps` 缺省 0、`finishedAt` 可选），不改现有字段语义、不做迁移。
- HMAC 人工门（gate/approve/run/resume 流程）、全局操作锁（op.lock）、job 执行语义一律不动。
- 文案/注释中文，沿用现有风格；「停止」按钮文案「停止本会话」，排队提示原文案不变。
- 服务端新增/修改端点沿用 requireMutationGuard（Origin + CSRF）与现有校验规则。

## Review Focus

1. **刷新时 job 正在跑**：历史重放含 job card 事件，必须重建进度卡（快照渲染）并重挂 SSE 续显——pin：Task 7 的 `describeJobSnapshot` 纯函数测试。
2. **停止后排队消息不得续跑**（#8 核心）——pin：Task 2 的「停止清排队」测试。
3. **停止 A 会话不得影响 B 会话**（#7 不变量）——pin：Task 2 的「并发双会话隔离」测试。
4. **已完成 run 的 ops 卡不得再给「执行」**——pin：Task 7 的 `resolveOpsCardState` 纯函数测试。
5. **旧 state.json（无 steps/finishedAt）加载不崩**——pin：Task 1 的缺省兼容测试。

---

### Task 1: 核心 state/loop — 累计步骤与终态时间（最小侵入）

**Files:**
- Modify: `src/state.ts`（RunState 类型、loadState 缺省）
- Modify: `src/loop.ts`（每处 `state.step = <next>` 迁移点 + `state.steps += 1`，约 8 处；终态 saveState 处写 `finishedAt`）
- Modify: `src/ops.ts`（`OpsStatusResult` 增 `steps: number; finishedAt?: string`，`opsStatus` 透出）
- Test: `test/state.test.mjs`、`test/loop.test.mjs`

**Interfaces:**
- Consumes: 无
- Produces: `RunState.steps: number`（loadState 缺省 0）、`RunState.finishedAt?: string`；`opsStatus()` 返回含 `steps`、`finishedAt`（Task 4、7 依赖）

- [ ] **Step 1: 写失败测试（state.test.mjs）**

```js
test('loadState 旧文件缺 steps/finishedAt → 缺省 0/undefined，不抛错', ...)
// 构造无新字段的 state.json → loadState 返回 steps:0、finishedAt:undefined
```

- [ ] **Step 2: 写失败测试（loop.test.mjs，复用现有 fake llmrsi 驱动器）**

```js
test('loop 步骤迁移累加 steps；终态写 finishedAt', ...)
// 驱动一轮完整迁移 → 终态 state.steps 等于迁移次数、state.finishedAt 为 ISO 字符串
// resume 路径：续跑后 steps 继续累加不重计
```

- [ ] **Step 3: 运行测试确认失败**

Run: `node --test test/state.test.mjs test/loop.test.mjs`
Expected: 新用例 FAIL（steps 未定义）

- [ ] **Step 4: 实现** — `RunState` 增 `steps: number`、`finishedAt?: string`；`loadState` 读不到时补 `steps: 0`；loop.ts 每个 `state.step = <next>` 处同块 `state.steps += 1`；终态两次 saveState 处写 `state.finishedAt = new Date().toISOString()`；`OpsStatusResult` 增字段并透出

- [ ] **Step 5: 运行测试确认通过**

Run: `node --test test/state.test.mjs test/loop.test.mjs`
Expected: PASS（含既有用例全绿）

- [ ] **Step 6: 提交**

```bash
git add src/state.ts src/loop.ts src/ops.ts test/state.test.mjs test/loop.test.mjs
git commit -m "feat(ersi): state.json 累计步骤 steps 与终态 finishedAt（只加字段）"
```

---

### Task 2: pi-hub — 停止/忙状态/排队标记

**Files:**
- Modify: `src/web/pi-hub.ts`
- Test: `test/web-pi-hub.test.mjs`

**Interfaces:**
- Consumes: 无（SDK 已有 `clearQueue()`/`pendingMessageCount`，`agent-session.js:1131,2055`）
- Produces:
  - `PiSessionLike` 增 `clearQueue(): { steering: string[]; followUp: string[] }`、`pendingMessageCount: number`
  - `PiHub.stopChat(chatId): Promise<boolean>`（busy 时 clearQueue+abort+enqueue 停止提示，返回 true；否则 false；只碰该 chatId）
  - `PiHub.chatStatus(chatId): { busy: boolean; steps: number; startedAtMs: number | null }`（busy = isStreaming || pendingMessageCount>0；steps/startedAtMs 为**忙时段**记账，跨排队不断档）
  - done 事件 payload 增 `steps`（本轮 turn.tools）与 `durationMs`；排队提示 payload 增 `queued: true`
  - Task 3、6 依赖

- [ ] **Step 1: 写失败测试** — fake session 增可变的 `isStreaming`/`pendingMessageCount` 与记录型 `clearQueue`/`abort`；用例：

```js
test('stopChat: busy → clearQueue+abort+停止提示事件，返回 true；只触碰目标 chat', ...)
test('stopChat 并发隔离: 停 chat-A 不动 chat-B（B 仍 busy、无 abort 记录）', ...)
test('stopChat: 空闲/未知 → false，不调 clearQueue/abort', ...)
test('stopChat 后排队消息不再续跑: 停止后 fake 不再触发 queued prompt 的执行', ...)
test('chatStatus: busy/steps/startedAtMs 忙时段累计；排队消息到来不断档归零', ...)
test('done 事件带 steps 与 durationMs；排队提示带 queued:true', ...)
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test test/web-pi-hub.test.mjs`
Expected: 新用例 FAIL

- [ ] **Step 3: 实现** — ChatState 增 `busyStartedAtMs`/`busySteps`（空闲→忙起表、忙→空闲清表、工具事件累加）；prompt() 记单轮 `turnStartedAtMs`；project/订阅里 done 事件补 steps/durationMs、排队提示补 queued 标记；PiHub 增 stopChat/chatStatus；PiSessionLike 接口补两成员

- [ ] **Step 4: 运行确认通过**

Run: `node --test test/web-pi-hub.test.mjs`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/web/pi-hub.ts test/web-pi-hub.test.mjs
git commit -m "feat(web): PiHub 停止/忙状态记账/排队标记（按 chatId 隔离）"
```

---

### Task 3: server — stop 端点、sessions busy 合并、card 事件白名单

**Files:**
- Modify: `src/web/server.ts`
- Test: `test/web-server.test.mjs`（fakeHub 增 `stopChat`/`chatStatus` 桩）

**Interfaces:**
- Consumes: Task 2 的 `hub.stopChat`/`hub.chatStatus`
- Produces: `POST /api/chat/stop` → `{ stopped: boolean }`；`GET /api/chat/sessions` 项增 `busy/steps/startedAtMs`；`POST /api/chat/events` 接受 kind `'card'`（payload `{ cardKind: 'job'|'ops', runId }`，chatId 必填、runId 过 `validateRunId`）。Task 6、7 依赖

- [ ] **Step 1: 写失败测试**

```js
test('POST /api/chat/stop: busy → 200 {stopped:true} 调 hub.stopChat；idle → {stopped:false}', ...)
test('POST /api/chat/stop: 无 cookie 401、无 CSRF 头 403、非法 chatId 400', ...)
test('GET /api/chat/sessions: 每项含 busy/steps/startedAtMs（来自 hub.chatStatus）', ...)
test('POST /api/chat/events kind=card: 落 JSONL；非法 runId 400；card 无 chatId 400；user/system 仍可用', ...)
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test test/web-server.test.mjs`
Expected: 新用例 FAIL

- [ ] **Step 3: 实现** — stop 路由（同 pause 的校验/守卫模式）；sessions 路由合并 chatStatus；events 白名单扩 'card' + runId 校验（card 要求 chatId 必填）

- [ ] **Step 4: 运行确认通过**

Run: `node --test test/web-server.test.mjs`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/web/server.ts test/web-server.test.mjs
git commit -m "feat(web): /api/chat/stop 端点、会话列表 busy 合并、card 事件白名单"
```

---

### Task 4: jobs — 终态帧与 endedAt 权威来源

**Files:**
- Modify: `src/web/jobs.ts`（`markJobEnded(stateRoot, runId, endedAt?): Promise<void>`；`reattachJobs` 死 pid 重挂以 state.json `finishedAt` 补 endedAt）
- Modify: `src/web/server.ts`（job SSE 终态帧增字段；终态时调 markJobEnded）
- Test: `test/web-jobs.test.mjs`、`test/web-server.test.mjs`

**Interfaces:**
- Consumes: Task 1 的 `opsStatus().finishedAt/steps/rounds`、Task 3 的现有 job SSE 路由
- Produces: 终态 job 帧 `{ ..., steps, rounds: rounds.length, startedAt, endedAt }`；web index job meta 在终态时获得 endedAt。Task 7 依赖

- [ ] **Step 1: 写失败测试**

```js
test('markJobEnded: 写 index job meta endedAt（幂等）', ...)  // web-jobs.test.mjs
test('reattachJobs: 死 pid 且 state.json 有 finishedAt → endedAt=finishedAt；无 → now', ...)  // web-jobs.test.mjs
test('jobs SSE 终态帧带 steps/rounds/startedAt/endedAt，且 index 回写 endedAt', ...)  // web-server.test.mjs 扩展既有 'jobs SSE' 用例
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test test/web-jobs.test.mjs test/web-server.test.mjs`
Expected: 新用例 FAIL

- [ ] **Step 3: 实现** — markJobEnded；reattachJobs 补 finishedAt 分支；server.ts job SSE 循环终态分支组装新字段并调 markJobEnded（endedAt 缺省 now）

- [ ] **Step 4: 运行确认通过**

Run: `node --test test/web-jobs.test.mjs test/web-server.test.mjs`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/web/jobs.ts src/web/server.ts test/web-jobs.test.mjs test/web-server.test.mjs
git commit -m "feat(web): job 终态帧总步骤/轮次/耗时，endedAt 以 state.finishedAt 为准"
```

---

### Task 5: 前端样式与结构 — 空态放大、删侧栏运行、箭头统一、新样式

**Files:**
- Modify: `src/web/static/chat.css`、`src/web/static/index.html`
- Test: `test/web-static.test.mjs`（文本断言）

**Interfaces:**
- Consumes: 无
- Produces: `.hero-logo { height: 36vh; min-height: 192px; max-height: 360px }`、`.hero-vision { font-size: 29px }`；`.session-badge.busy`（accent 底+脉冲圆点）、`.session-stop`、ops 卡完成态样式；index.html 无 `#runs`；所有 details 折叠箭头统一 `content: '>'` + rotate 90°。Task 6、7 依赖

- [ ] **Step 1: 写失败测试（web-static.test.mjs）**

```js
test('index.html 已移除侧栏运行菜单；chat.css 含放大空态与停止按钮样式', ...)
// html 不含 'id="runs"'；css 含 '36vh'、'29px'、'.session-stop'
test('空态放大只动聊天区: .login .logo 仍 72px（登录页不动）', ...)
test('折叠箭头统一: css 含 "content: '>'" 且不含 #runs 相关规则', ...)
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test test/web-static.test.mjs`
Expected: 新用例 FAIL

- [ ] **Step 3: 实现** — 删 `#runs` 块；改空态两处尺寸（仅 `#empty-state` 内）；新增徽标/⏹/ops 完成态样式；逐条核对 `#history`、`.conclusion`、tool 三组 `summary::before` 均为 `content: '>'` + rotate（补任何漏网元素）

- [ ] **Step 4: 运行确认通过**

Run: `node --test test/web-static.test.mjs`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/web/static/chat.css src/web/static/index.html test/web-static.test.mjs
git commit -m "feat(web): 空态放大一倍、删除侧栏运行菜单、箭头统一、进行中徽标样式"
```

---

### Task 6: chat.js — 会话控制（删运行菜单引用、刷新恢复、徽标轮询、停止入口）

**Files:**
- Modify: `src/web/static/chat.js`
- Test: `test/web-static.test.mjs`（标记断言）

**Interfaces:**
- Consumes: Task 3 的 `/api/chat/stop`、sessions `busy/steps/startedAtMs`；Task 5 的样式类名
- Produces: 删除 `refreshRuns`/`renderRunsSidebar`/`RUN_BADGE`/`ersi.runsOpen` 及全部调用点（`/status` 保留）；`ersi.lastChatId` localStorage 记录与启动恢复；会话行 busy 徽标「进行中 · N 步 · X分」+ ⏹ → POST /api/chat/stop；有 busy 时 5s 轮询 sessions；排队提示气泡（`queued:true`）渲染「停止本会话」按钮；`finishTurn` 收尾行「本轮结束 · 共 N 步 · 用时 X」。Task 7 依赖

- [ ] **Step 1: 写失败测试（web-static.test.mjs，读 chat.js 文本）**

```js
test('chat.js: 侧栏运行相关符号已删除，停止/恢复/徽标标记齐备', ...)
// 不含 'refreshRuns'、'renderRunsSidebar'、'RUN_BADGE'、'runsOpen'
// 含 'ersi.lastChatId'、'/api/chat/stop'、'停止本会话'、'进行中 · '、'共 N 步'
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test test/web-static.test.mjs`
Expected: 新用例 FAIL

- [ ] **Step 3: 实现** — 按 Produces 逐项；发送按钮 ⏸ 行为不变

- [ ] **Step 4: 运行确认通过**

Run: `node --test test/web-static.test.mjs`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/web/static/chat.js test/web-static.test.mjs
git commit -m "feat(web): 会话控制——忙徽标/停止/刷新恢复/排队停止按钮/轮次步骤数"
```

---

### Task 7: chat.js — 卡持久化与重放（job 卡 + 操作卡）

**Files:**
- Create: `src/web/static/card-state.js`（纯函数，Node 可测）
- Modify: `src/web/static/chat.js`（import card-state；addBubble 'card' 分支；jobCard/addCard target 线程化；card 事件落盘与去重）
- Test: `test/web-card-state.test.mjs`（新）、`test/web-static.test.mjs`（标记断言）

**Interfaces:**
- Consumes: Task 3 的 card 事件白名单；Task 4 的终态帧字段；Task 6 的 target 化渲染入口
- Produces:
  - `resolveOpsCardState(planExists: boolean, phase: string | null): 'draft' | 'frozen' | 'done' | 'missing'`（草稿→draft；已冻结未终态→frozen；completed/failed→done；plan 缺失→missing）
  - `describeJobSnapshot(snapshot: { rounds: number; steps: number; startedAt?: string; endedAt?: string }): string` → `共 N 轮 · M 步 · 用时 X`（无 endedAt 用 now）
  - `startJobOp` 成功后落 card 事件（cardKind 'job'）；ops 卡弹卡处（`approveCard`/`runCard`/`reportCard` 三处）落 card 事件（cardKind 'ops'），按 shownOpsCards 去重（历史重放时把 card 事件 runId 塞回集合防重复落盘）
  - 重放渲染：'job' → 快照渲染 + SSE 重挂 + 终态文案 + failed 时「重试」按钮（startJobOp('resume') gate 流程）；'ops' → 按 resolveOpsCardState 渲染（frozen→执行、draft→查看并批准、done→完成标签无按钮、missing→不渲染）

- [ ] **Step 1: 写失败测试（web-card-state.test.mjs + web-static.test.mjs）**

```js
test('resolveOpsCardState: draft/frozen/done/missing 判定', ...)
test('describeJobSnapshot: 共 N 轮 · M 步 · 用时 X（endedAt 缺失用 now）', ...)
test('chat.js: card 事件落盘与重放标记', ...) // 含 'cardKind'、'jobCard'、'resolveOpsCardState'
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test test/web-card-state.test.mjs test/web-static.test.mjs`
Expected: 新用例 FAIL

- [ ] **Step 3: 实现** — 按 Produces 逐项；jobCard/addCard 接受 target 参数（历史分页页签容器内正确渲染）

- [ ] **Step 4: 运行确认通过**

Run: `node --test test/web-card-state.test.mjs test/web-static.test.mjs`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/web/static/chat.js src/web/static/card-state.js test/web-card-state.test.mjs test/web-static.test.mjs
git commit -m "feat(web): 操作卡与 job 卡持久化进会话历史，重放按实时状态渲染"
```

---

### Task 8: 全量回归与逐条核验

**Files:**
- Modify: 无（如需微调按需）
- Test: 全量

- [ ] **Step 1: 全量测试与类型检查**

Run: `npm test && npm run typecheck`
Expected: 全绿（含 #9 回归：loop.test.mjs 的 WBTERM_NO_BRING_TO_FRONT 断言、web-workspace-browser.test.mjs 的 wbtermEnvFor 断言）

- [ ] **Step 2: 手动核验清单（对照 spec 9 条，逐条打勾并记录结果）**

1. 新对话空态 logo/愿景放大一倍；登录页与侧栏尺寸不变。
2. job 执行中卡片可见；结束显示「共 N 轮 · M 步 · 用时 X」；忙会话行显示「进行中 · N 步 · X分」；轮次收尾「共 N 步」。
3. 折叠箭头统一 '>' + 旋转。
4. 侧栏无「运行」；失败 run 在卡上可重试；批准/执行/续跑均在会话内。
5. 执行中会话可暂停（⏸）可停止（⏹/停止按钮），刷新后入口仍在。
6. 刷新后自动回到上次会话，内容与进行中状态一致。
7. 停止当前会话时，另一运行中会话不受影响。
8. 排队提示气泡出现「停止本会话」，点击后当前轮与排队消息均终止。
9. 回归：job 执行期间 workbench 不再抢焦点（服务已重启到含修复的代码）。
（注：服务由用户自行管理——核验前需重启 dreamgrad 到新代码）

- [ ] **Step 3: 若有问题按 systematic-debugging 修复后重跑 Step 1；全部通过后向用户汇报结果**

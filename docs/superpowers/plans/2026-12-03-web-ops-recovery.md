# DreamGrad 运行恢复入口 + 结论原窗口 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 侧栏「运行」折叠块作为常驻恢复入口（待批准/待执行/执行中/已暂停），复用现有批准弹窗 + HMAC gate 流程；执行过程与结论（SUMMARY 内联）始终留在当前窗口聊天流内；修复 choices 选项卡选中无提交反馈的歧义。

**Architecture:** 后端新增只读 `GET /api/ops/pending`（纯函数 `listPendingRuns` 扫描 `experiments/` 分类，`opPending` 包装，`server.ts` 注册路由）；前端在 `index.html` 侧栏加 `<details id="runs">`，`chat.js` 渲染/刷新/接线按钮（复用 `openDraftModal`/`startJobOp`），`jobCard` 终态内联渲染 SUMMARY.md（复用现有 artifacts 路由与 marked/DOMPurify）；choices 卡加状态行 + 聚焦提交 + 流式提示。

**Tech Stack:** Node 内置 http + TypeScript（后端，`tsc -p tsconfig.json` 类型检查）；原生 ES module 前端（chat.js/chat.css/index.html，无构建）；node:test（`node --test test/web-server.test.mjs test/web-static.test.mjs`）。

**Spec:** `docs/superpowers/specs/2026-12-03-web-ops-recovery-design.md`

## Global Constraints

- **不 commit / 不 push**（沿用 chat-ux 计划约定：由用户决定提交时机）；改动叠加在当前工作区未提交的 chat-ux 改动之上，两者互不破坏。
- 只跑受影响测试 + 类型检查：`node --test test/web-server.test.mjs test/web-static.test.mjs` 与 `npm run typecheck`，保持全绿。
- 不得出现任何其他 Agent 编排框架品牌名（guard 测试强制）。
- 安全底线零改动：`/api/ops/gate` → `/api/ops/approve` / `/api/ops/run` / `/api/ops/resume` 的 HMAC gate 与内容绑定（409 重确认）逻辑一行不动；`pending` 只读、无 gate、不泄露凭据。
- llm-rsi 代码与远端路径硬约束不动。
- 前端无框架无构建；非可信文本一律 `textContent` 上屏（XSS 纪律）；SUMMARY.md 渲染走现有 `marked` + `DOMPurify`（`/vendor/` 已引入）；`window.open` 只保留为结论卡内用户主动点击的小字备用链接。
- 前端无测试基建：Task 3–6 的行为验证 = `test/web-static.test.mjs` 契约冒烟（结构断言）+ 浏览器手验清单（每任务列出具体检查项）。

## Review Focus

| 输入/条件 | 期望行为 | 钉住它的测试 |
|---|---|---|
| experiments 下混入非 run 条目（散文件、无 JSON 的空目录） | 跳过不抛错，接口仍 200 | Task 1 测试 3 |
| 草稿/plan/state JSON 损坏（非法 JSON） | 该 run 跳过，不拖垮整个列表 | Task 1 测试 3 |
| 终态时 SUMMARY.md 不存在（failed / 未生成） | 结论区显示终态行 + 「无报告」提示，不报错 | Task 5 手验清单 3 |
| SSE 重连/重复事件再次到达终态 | `conclusionShown` 防重，不重复渲染结论 | Task 5 手验清单 4 |
| choices 卡片在流式期间点「提交」 | 状态行提示「回复生成中…」，不再静默 return | Task 6 手验清单 2 |
| 徽标计数 | 只计 draft+frozen（真正需人工动作的），active 不计 | Task 3 手验清单 3 |

---

### Task 1: `listPendingRuns` 纯函数 + 单元测试

**Files:**
- Modify: `src/ops.ts:245-253`（`opsStatus` 之后新增导出）
- Test: `test/web-server.test.mjs`（文件尾部加 2 个新 test；复用 `fakeLlmRoot()` 与 `setupRunDir()` helper）

**Interfaces:**
- Consumes: 现有 `experimentsDir`、`readDraft`、`readPlan`、`loadState`（`src/state.ts`）、`Phase` 类型。
- Produces:
  ```ts
  export type PendingRun = {
    runId: string;
    kind: 'draft' | 'frozen' | 'active';
    target: string;
    mode?: string;          // frozen/active：plan.mode
    phase?: Phase;          // active：state.phase（running|paused）
    candidateIds?: string[];// draft：md ✅ 行 id
    updatedAt: number;      // run 目录 statSync.mtimeMs
  };
  export async function listPendingRuns(llmRsi: string): Promise<PendingRun[]>
  ```
  分类规则（逐目录 try/catch，失败跳过该目录）：
  - `draft`：有 `candidates.draft.json` 且无 `plan.json` → `readDraft` 取 target + keptIds；
  - `frozen`：有 `plan.json` 且（无 `state.json` 或 phase ∈ planned/approved）→ `readPlan` 取 target/mode；
  - `active`：phase ∈ running/paused → target/mode/phase；
  - completed/failed → 不列。按 `updatedAt` 倒序。

- [ ] **Step 1: 写失败测试**（`test/web-server.test.mjs` 尾部，import 加 `listPendingRuns`）

测试 1「listPendingRuns 分类与排除终态」：

```js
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
  const runs = await listPendingRuns(llmRoot);
  const byId = Object.fromEntries(runs.map((r) => [r.runId, r]));
  assert.equal(runs.length, 3);
  assert.equal(byId['r-draft'].kind, 'draft');
  assert.deepEqual(byId['r-draft'].candidateIds, ['c1']);
  assert.equal(byId['r-frozen'].kind, 'frozen');
  assert.equal(byId['r-frozen'].mode, 'auto');
  assert.equal(byId['r-active'].kind, 'active');
  assert.equal(byId['r-active'].phase, 'running');
});
```

测试 2「listPendingRuns: 非 run 条目与损坏 JSON 跳过不抛错」：`experiments/` 下写散文件 `notes.txt`、空目录 `empty/`、目录 `r-broken/` 内含非法 `candidates.draft.json` → `listPendingRuns` 返回仅含合法 run，不抛错。

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test test/web-server.test.mjs`
Expected: 2 个新测试 FAIL（`listPendingRuns` 未导出）。

- [ ] **Step 3: 实现 `listPendingRuns` 于 `src/ops.ts`**

`readdirSync(root)` 遍历，`statSync(dir).isDirectory()` 过滤；每个目录 `try { … } catch { continue }`；用 `existsSync` 判断三件套存在性，`readDraft`/`readPlan`/`loadState` 取字段；`Phase` 从 `./state.ts` 导入（已有导入，追加类型名）。

- [ ] **Step 4: 跑测试确认通过**

Run: `node --test test/web-server.test.mjs`
Expected: 全 PASS（含原有用例）。

- [ ] **Step 5: 类型检查**

Run: `npm run typecheck`
Expected: 通过。

---

### Task 2: `opPending` + `GET /api/ops/pending` 路由 + HTTP 测试

**Files:**
- Modify: `src/web/ops.ts:149`（`opStatus` 之后新增导出）
- Modify: `src/web/server.ts:319-329`（`/api/ops/status` 无参版路由之后插入新路由）；`:14` import 列表加 `opPending`
- Test: `test/web-server.test.mjs`（加 1 个 HTTP 测试）

**Interfaces:**
- Consumes: Task 1 的 `listPendingRuns`；`resolveLlmRsiPath()`（web/ops.ts 内已有）、`mapOpsError`。
- Produces: `opPending(): Promise<OpResult>` → 200 `{ runs: PendingRun[] }`；`GET /api/ops/pending`（`requireAuth()` 无参，GET 只读无 CSRF）。

- [ ] **Step 1: 写失败测试**（web-server.test.mjs）

```js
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
```

（沿用现有 `startServer`/`req`/`setupRunDir`/`cookieValue` helper。）

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test test/web-server.test.mjs`
Expected: 新测试 FAIL（404，路由未注册）。

- [ ] **Step 3: 实现路由与 handler**

`opPending`：`try { return { status: 200, json: { runs: await listPendingRuns(resolveLlmRsiPath()) } } } catch (e) { return mapOpsError(e) }`。路由：`if (req.method === 'GET' && path === '/api/ops/pending') { if (requireAuth() === null) return; const r = await opPending(); sendJson(res, r.status, r.json); return; }`。

- [ ] **Step 4: 跑测试确认通过 + 类型检查**

Run: `node --test test/web-server.test.mjs && npm run typecheck`
Expected: 全 PASS。

---

### Task 3: 侧栏「运行」块（标记 + 渲染 + 刷新时机 + 徽标 + 契约冒烟）

**Files:**
- Modify: `src/web/static/index.html:30-34`（`#history` details 块之后插入）
- Modify: `src/web/static/chat.js`（`loadSidebarPrefs` 附近加 `refreshRuns`/`renderRunsSidebar`；调用点见 Step 3）
- Modify: `src/web/static/chat.css`（`.runs-*` 样式）
- Test: `test/web-static.test.mjs`（加 1 个契约测试）

**Interfaces:**
- Consumes: `GET /api/ops/pending`（Task 2）；现有 `api()` helper、`openDraftModal`（草稿行点击/按钮，Task 4 前先用它）。
- Produces: `refreshRuns(): Promise<void>`（GET → 渲染/静默清空）；`renderRunsSidebar(runs: PendingRun[]): void`。

- [ ] **Step 1: index.html 加标记**

```html
<details id="runs">
  <summary>运行 <span id="runs-badge" class="runs-badge hidden">0</span></summary>
  <ul id="runs-list"></ul>
</details>
```

- [ ] **Step 2: 写契约失败测试**（web-static.test.mjs）

`test('static contract: 运行侧栏标记与 pending 引用', …)`：fetch `/` → `assert.ok(html.includes('id="runs"'))`；读 `chat.js` 文件 → `assert.ok(js.includes('/api/ops/pending'))`、`assert.ok(js.includes('refreshRuns'))`。

- [ ] **Step 3: 实现 `refreshRuns` / `renderRunsSidebar`**

- `refreshRuns`：`api('/api/ops/pending')`；status !== 200 → 清空 `#runs-list`、徽标 hidden、return；否则 `renderRunsSidebar(json.runs)`。
- `renderRunsSidebar`：每行 `li.run-row` = runId 文本（`draft` → 点击 `openDraftModal(runId)`；其余暂不响应，Task 4 补 `openPlanModal`）+ 徽章 span（待批准/待执行/执行中/已暂停）+ 动作按钮：`draft` → `查看并批准`（`openDraftModal`）；`frozen` → `执行`（`startJobOp('run', runId)`）；`active` 且 phase paused → `续跑`（`startJobOp('resume', runId)`）；running 无按钮。全部文本经 `textContent`。
- 徽标：`badgeCount = runs.filter(r => r.kind === 'draft' || r.kind === 'frozen').length`；0 → hidden，否则显示数字。
- 展开偏好：`localStorage 'ersi.runsOpen'`，`loadSidebarPrefs()` 里初始化 `#runs.open`，`#runs` 上 `toggle` 事件持久化。
- 调用点（`void refreshRuns()`）：页面启动（`loadSessions()` 成功后）、`openChat` 末尾、`stream()` 结束处（现有 `await loadSessions()` 旁）、`#modal-confirm` approve 成功分支、`startJobOp` 成功分支（`jobCard(runId)` 之后）。

- [ ] **Step 4: CSS**

`.runs-badge`（小圆点计数、accent 底色）、`.run-row`（runId 截断 + 徽章 + 按钮排布）、`.run-badge` 状态色变体（draft=待定 accent、frozen=暖色、active=静音）。沿用主题变量 `--border/--accent/--muted`。

- [ ] **Step 5: 跑测试**

Run: `node --test test/web-server.test.mjs test/web-static.test.mjs && npm run typecheck`
Expected: 全 PASS。

- [ ] **Step 6: 浏览器手验**（`dreamgrad web` 已跑在 8376；改完强刷 Ctrl/Cmd+Shift+R）

手验清单 1：侧栏出现「运行」块，`20261203-163250-dsv41flash` 显示「待批准」+「查看并批准」；点「查看并批准」弹窗显示草稿正文与「批准冻结」按钮；关弹窗后徽标仍为 1。
手验清单 2：无 pending 时徽标隐藏。
手验清单 3：徽标只计待批准+待执行（构造一个执行中 run 观察不计入）。

---

### Task 4: 计划查看弹窗 + 侧栏按钮接线补全

**Files:**
- Modify: `src/web/static/chat.js`（`openDraftModal` 附近加 `openPlanModal`；`#modal-confirm` 点击分支加 modalMode 判断）

**Interfaces:**
- Consumes: `GET /api/plan/:runId`（现有）；`startJobOp('run', …)`；`$('#modal')` 结构与 `#modal-confirm`。
- Produces: `openPlanModal(runId: string): Promise<void>`；`state.modalMode: 'draft' | 'plan'`（`openDraftModal` 内设 `'draft'`）。

- [ ] **Step 1: 实现 `openPlanModal`**

GET `/api/plan/${runId}`；status !== 200 → `addBubble('system', { error })` 返回。否则：`state.runId = runId; state.modalMode = 'plan'`；`#modal-title` = `计划 · ${runId}`；`#modal-body` = md 摘要（候选行 `- {id} {delta}（{pod}）`、`模式 {mode} · 窗口 {window.start}–{window.end}`，文本拼自 json，经 `md()` 渲染）；`#modal-confirm` 文本改「执行」、移除 hidden；打开 modal。

- [ ] **Step 2: `#modal-confirm` 点击分支**

现有 handler 顶部：`const d = state.draft; if (!d) return;` 改为先判 `state.modalMode`：`'plan'` → 关 modal、恢复 confirm 文本「批准冻结」、`void startJobOp('run', state.runId)`；`'draft'` → 现有流程不变。`openDraftModal` 内显式设 `state.modalMode = 'draft'` 且 confirm 文本重置「批准冻结」。

- [ ] **Step 3: 侧栏 runId 点击接线**

`renderRunsSidebar` 中 `frozen` 行 runId 点击 → `openPlanModal(runId)`。

- [ ] **Step 4: 浏览器手验**

手验清单 1：侧栏「待执行」run 行点 runId → 弹窗显示候选/mode/窗口，「执行」按钮可用；点「执行」→ 弹窗关闭、时间线追加「已发起 run」气泡 + `执行进度 · runId` 卡（**留在当前窗口**）。
手验清单 2：再开一次「待批准」弹窗，confirm 文案已恢复「批准冻结」。
手验清单 3：`openPlanModal` 对不存在的 runId → system 错误气泡，不弹窗。

---

### Task 5: 终态结论内联（jobCard）+ reportCard 同窗口化

**Files:**
- Modify: `src/web/static/chat.js`（`jobCard` 事件循环、`reportCard`）
- Modify: `src/web/static/chat.css`（`.conclusion`）

**Interfaces:**
- Consumes: `/api/ops/jobs/:runId/events`（现有 SSE，payload.phase ∈ Phase）；`/api/artifacts/:runId/SUMMARY.md`（现有，返回 text/markdown）；`marked`/`DOMPurify`（全局 vendor）。
- Produces: `appendConclusion(container: HTMLElement, runId: string, phase: string): Promise<void>`（`jobCard` 与 `reportCard` 共用）。

- [ ] **Step 1: 实现 `appendConclusion`**

`container` 内加 `details.conclusion`（`<summary>运行结论</summary>` + `div.conclusion-body`，默认展开）：`fetch('/api/artifacts/' + runId + '/SUMMARY.md')` → 200 → body 内联渲染（`md()` 现有 helper，走 DOMPurify）；非 200 → `phase: {phase}` 终态行 + muted 小字「无 SUMMARY 报告」。末尾附小字链接 `<a href="/api/artifacts/{runId}/SUMMARY.md" target="_blank" rel="noopener">新标签页打开</a>`（仅 200 时附）。所有动态文本 textContent/md 渲染。

- [ ] **Step 2: `jobCard` 终态接线**

事件循环内、`paused` 分支旁加：

```js
if ((payload.phase === 'completed' || payload.phase === 'failed') && !body.dataset.conclusionShown) {
  body.dataset.conclusionShown = '1';
  void appendConclusion(body, runId, payload.phase);
  void refreshRuns(); // 终态后从侧栏移除
}
```

- [ ] **Step 3: `reportCard` 改造**

卡片标题改 `报告 · ${runId}`；创建后立即 `void appendConclusion(body, runId, 'completed')`；原「打开报告」按钮删除（结论已内联），卡片保留标题与结论区。

- [ ] **Step 4: CSS**

`.conclusion`（边框分隔、`summary` 可点、`conclusion-body` 上边距、max-height 滚动）。

- [ ] **Step 5: 浏览器手验**

手验清单 1：冻结并执行一个 run，`执行进度` 卡到 completed 后自动出现「运行结论」内联全文，不弹新标签。
手验清单 2：聊天里让 agent 出报告 → 报告卡内联渲染在时间线（同窗口）。
手验清单 3：failed run（或删掉 SUMMARY.md 的 run）→ 结论区显示终态行 + 「无 SUMMARY 报告」，页面无报错。
手验清单 4：SSE 重连/多次终态事件 → 结论只渲染一次。
手验清单 5：终态后侧栏该 run 消失。

---

### Task 6: choices 选项卡交互修复

**Files:**
- Modify: `src/web/static/chat.js`（`captureChoicesState`、`buildChoiceCard`）
- Modify: `src/web/static/chat.css`（`.choice-status`）

**Interfaces:**
- Consumes: `state.streaming`（现有）；`renderChoices` 的 prev 恢复机制。
- Produces: `captureChoicesState` 增加 `status: string`；`buildChoiceCard` 内 `.choice-status` 元素与交互规则。

- [ ] **Step 1: `captureChoicesState` 增补**

返回对象加 `status: card.querySelector('.choice-status')?.textContent ?? ''`（流式重渲染恢复用）。

- [ ] **Step 2: `buildChoiceCard` 改造**

- `actions` 上方加 `<div class="choice-status muted"></div>`；`if (prev?.status) statusEl.textContent = prev.status`。
- 选项行 click 末尾（`sync()` 后）：`submit.focus()` + `statusEl.textContent = '已选 n 项 · 点「提交」发送回答'`（n = 单选恒 1，多选 `selected.size`）。
- 自定义输入 input 事件：`statusEl.textContent = '将发送自定义回答 · 点「提交」'`。
- 提交 click 顶部替换静默 return：`if (card.dataset.submitted === '1') return; if (state.streaming) { statusEl.textContent = '回复生成中，请稍后提交'; return; }`。

- [ ] **Step 3: CSS**

`.choice-status`（muted 小字、上边距；提示时不加粗不变色即可，简单文案）。

- [ ] **Step 4: 浏览器手验**

手验清单 1：点选项 → 高亮 + 焦点落到「提交」+ 状态行「已选 1 项 · 点『提交』发送回答」。
手验清单 2：流式期间点「提交」→ 状态行变「回复生成中，请稍后提交」，不发送；流结束后再点 → 正常发送（以用户消息身份上屏）。
手验清单 3：多选卡选 2 项 → 「已选 2 项 · 点『提交』发送回答」；切换自定义输入 → 状态行切换文案。
手验清单 4：提交后卡片锁定（再点无反应），刷新重开会话状态恢复（提交态/跳过态照旧）。

- [ ] **Step 5: 跑测试**

Run: `node --test test/web-server.test.mjs test/web-static.test.mjs && npm run typecheck`
Expected: 全 PASS。

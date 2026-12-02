# E-RSI Web 操作台（ersi web）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为 E-RSI 新增 `ersi web` 子命令——chat 式闭环 Web 操作台（提计划/改草稿/批准/执行/报告，聊天历史持久），同套代码支持 A（本机）→ C（远端）部署。

**Architecture:** Node 内置 http + SSE 的薄 web 层；Pi SDK（`@earendil-works/pi-coding-agent` 1.6.0 钉版本）services 模式内嵌当聊天大脑，闭环操作以自定义工具注入；变更操作全部经浏览器 HMAC 人工门；执行类操作 spawn 现有 CLI 为 detached 子进程。

**Tech Stack:** Node ≥ 22（TS 直跑，type stripping）、node:http/node:crypto、Pi SDK 1.6.0、前端原生 JS（无框架无构建）+ vendored marked/DOMPurify（MIT）。

**Spec:** `docs/superpowers/specs/2026-12-02-ersi-web-console-design.md`（本计划从 spec 论证，执行者两份都读）

## Global Constraints

- **命名守卫**：全仓库（src/bin/docs/test/config/package.json）不得出现守卫测试禁用的品牌名（测试以正则拼接构造，大小写不敏感）。本计划文档、全部新代码、vendored 文件均受此约束——引用参考实现一律称「参考实现」，不写其名与路径。
- **llm-rsi 零改动**；产物只写其 `experiments/<run-id>/`。
- 退出码 0/1/2/3 语义不变；现有 93/93 测试与 `npm run typecheck` 全程保持全绿。
- 变更类步骤仅夜间窗口（llm-rsi policy 硬编码）；`/mnt/data/eval_scripts` 生产目录禁读写。
- 唯一新增运行时依赖：`@earendil-works/pi-coding-agent@1.6.0`（精确钉版）。其余全部 Node 内置。
- 凭据不进 index.json、job 日志、聊天历史、产物。
- 实施在分支 `feat/web-console` 上进行（main 已推送 v1）；每个任务结束时 commit，全程不 push。

## Review Focus

以下五类输入/失效模式 spec 隐含、任务测试最易漏掉、最可能咬到真实用户，每个都已钉进所属任务的测试：

1. **批准卡渲染后草稿被模型改掉** → approve 必须拒绝并强制重新确认（任务 9 测试）。
2. **非 loopback 绑定且未配置 token** → 启动直接拒绝 exit 2（任务 11 测试）。
3. **产物路由路径穿越**（`../`、绝对路径、符号链接）→ 404/403（任务 9 测试）。
4. **wbterm 当前标签页 pod 身份与预期不符** → 操作阻断 + 告警，绝不带病执行（任务 7 测试）。
5. **job 进行中 web 服务重启** → 状态/进度/锁正确重挂，不重复启动（任务 6 测试）。

---

### Task 1: 提取 CLI 命令核心到 `src/ops.ts`（重构，行为不变）

**Files:**
- Create: `src/ops.ts`
- Modify: `src/cli.ts`（cmdX 变薄壳）
- Test: `test/ops.test.mjs`（新建）；现有 `test/*.test.mjs` 全部作为回归门

**Interfaces:**
- Produces（后续任务依赖）:
  - `experimentsDir(llmRsi: string): string`
  - `runDirOf(llmRsi: string, runId: string): string`（plan.json 不存在抛错）
  - `readPlan(llmRsi: string, runId: string): Plan`
  - `latestRunDir(llmRsi: string): Promise<string | null>`
  - `opsPlan(opts: { target: string; piMode: boolean; candidatesFile?: string; workload?: string; maxRounds: number }): Promise<{ runId: string; accepted: number; rejected: number; draftPath: string; mdPath: string }>`
  - `opsApprove(opts: { runId: string; workload?: string; maxRounds?: number }): Promise<{ digest: string; candidates: Plan['candidates']; mode: 'auto' | 'per-round'; window: { start: string; end: string } }>`
  - `opsStatus(runId?: string): Promise<{ runId: string; phase: Phase; round: number; step: StepName; queue: string[]; rounds: RoundRecord[]; paused: { reason: 'window' | 'user' } | null } | null>`
  - `opsReport(runId: string): Promise<{ summaryPath: string; paretoPath: string }>`
  - `readDraft(llmRsi: string, runId: string): { draft: { target: string; maxRounds: number; workload?: string; candidates: Candidate[] }; md: string; keptIds: string[] }`

- [ ] **Step 1: 写失败测试 `test/ops.test.mjs`**

用与 `test/cli.test.mjs` 相同的 fake llm-rsi 手法（tmp home + fakeRoot + 假 bin/llmrsi 与 bin/wbterm 脚本 + 假 target profile + 假 yaml），断言：
- `opsPlan({target:'dsv41flash', piMode:false, candidatesFile, maxRounds:3})` 产出 draft.json/md，返回 runId 与 accepted/rejected 计数；
- `readDraft` 返回 md 文本与 `keptIds`（✅ 行集合）；
- `opsApprove({runId, workload})` 冻结后 `plan.json`/`plan.digest` 存在、返回 digest 非空、mode 与窗口正确；
- `opsStatus(runId)` 读 state.json 返回 phase/round/step；
- `latestRunDir` 在有多个 run 目录时选 mtime 最新且有 state.json 者。

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test test/ops.test.mjs`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 `src/ops.ts`：把 `cli.ts` 中 `experimentsDir`/`runDirOf`/`readPlan`/`latestRunDir` 与 `cmdPlan`/`cmdApprove`/`cmdStatus`/`cmdReport` 的函数体移入并导出为上述签名**

要求：函数体逐字搬运；原 `fail(msg, code)` 调用改为抛 `OpsError`（`export class OpsError extends Error { constructor(msg: string, readonly code: 1|2|3) }`，ops.ts 定义），cli.ts 各 cmdX 变薄壳：组装参数 → `try { 调 ops.ts } catch (e) { e instanceof OpsError ? fail(e.message, e.code) : throw e }` → 打印返回数据。`process.stdout.write` 改为返回数据由调用方打印。新增 `readDraft` 读 draft.json/draft.md 并解析 keptIds（正则 `/^\s*-\s*✅\s+(\S+)/gm`）。`opsStatus` 无 run 时返回 null（CLI 侧转 fail 2，web 侧转 404）。

- [ ] **Step 4: 跑全部测试确认通过**

Run: `node --test "test/*.test.mjs" && npm run typecheck`
Expected: 全部 PASS（93 个旧测试 + 新 ops 测试）

- [ ] **Step 5: Commit**

```bash
git add src/ops.ts src/cli.ts test/ops.test.mjs
git commit -m "refactor: extract CLI command cores into src/ops.ts for web reuse"
```

---

### Task 2: 状态根 + web 数据面（`src/web/webstate.ts`、`src/web/history.ts`）

**Files:**
- Create: `src/web/webstate.ts`、`src/web/history.ts`
- Test: `test/web-state.test.mjs`

**Interfaces:**
- Consumes: `atomicWrite`（src/state.ts）
- Produces:
  - `resolveStateRoot(env: NodeJS.ProcessEnv): string`（`ERSI_STATE_ROOT` 优先，否则 `~/.local/state/ersi/`）
  - `loadWebIndex(stateRoot: string): Promise<WebIndex>` / `saveWebIndex(stateRoot, index)`（atomicWrite；`WebIndex = { version: 1; users: string[]; chats: ChatMeta[]; jobs: JobMeta[] }`；`ChatMeta = { chatId, user, title, createdAt, updatedAt }`；`JobMeta = { runId, kind: 'run'|'resume', pid, startedAt, endedAt?, phase? }`）
  - `webDirs(stateRoot): { root, sessions, chats, jobs }`（`<root>/web/{pi-sessions,chats,jobs}` 并 ensure 存在）
  - `appendChatEvent(stateRoot, chatId, user, event: WebChatEvent): Promise<number>`（追加 JSONL `<root>/web/chats/<user>/<chatId>.jsonl`，返回自增 seq）
  - `readChatEvents(stateRoot, user, chatId, opts: { limit?: number; beforeId?: number }): Promise<{ events: WebChatEvent[]; hasMore: boolean; nextCursor: number | null }>`（按 seq 倒序分页；`WebChatEvent = { seq, kind: 'user'|'assistant'|'tool'|'card'|'system', payload: unknown, at: string }`）
  - `listChats(stateRoot, user): ChatMeta[]`（按 updatedAt 倒序）

- [ ] **Step 1: 写失败测试 `test/web-state.test.mjs`**（tmp state root）

断言：
- `resolveStateRoot` 缺省落 `~/.local/state/ersi/`，`ERSI_STATE_ROOT` 覆盖；
- index.json 首次不存在 → `loadWebIndex` 返回默认结构，`saveWebIndex` 后原子写回、二次 load 一致；
- `appendChatEvent` 连续追加 60 条 → 分页 `limit:50` 返回 50 条 + `hasMore:true` + `nextCursor` 指向第 10 条 seq，`beforeId` 续取返回剩余 10 条 + `hasMore:false`，两次结果无重复且顺序稳定；
- `listChats` 按 updatedAt 倒序。

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test test/web-state.test.mjs`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现两个模块**（JSONL 追加用 `appendFileSync`+`\n` 分隔；seq 用 `readChatEvents` 读最后一行推导或独立计数器文件——实现者二选一，测试为准）

- [ ] **Step 4: 跑测试确认通过**

Run: `node --test test/web-state.test.mjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/web/webstate.ts src/web/history.ts test/web-state.test.mjs
git commit -m "feat(web): state root and chat history data layer"
```

---

### Task 3: draft 变换 + jail 读工具 + 工具注册表（`src/web/tools.ts`）

**Files:**
- Create: `src/web/tools.ts`
- Test: `test/web-tools.test.mjs`

**Interfaces:**
- Consumes: `readDraft`/`opsPlan`/`opsStatus`/`opsReport`（Task 1）、`resolveLlmRsiPath`/`loadProfile`（src/config.ts）
- Produces:
  - `transformDraftRemove(md: string, ids: string[]): { md: string; removed: string[]; missing: string[] }`（把对应 `- ✅ id ...` 行改为 `- ❌ id ...`，逐行精确匹配）
  - `transformDraftAdd(md: string, candidate: Candidate, profile: TargetProfile, yamlText: string): { md: string; error?: string }`（`validateCandidate` 不过 → error；过 → 追加 `- ✅ id delta（pod）— rationale` 行；同 id 已存在 → error）
  - `writeDraftMd(runDir: string, md: string): Promise<void>`（atomicWrite）
  - `allowedRoots(): string[]`（[E-RSI repoRoot, resolveLlmRsiPath(), experimentsDir(llmRsi)]）
  - `isPathAllowed(p: string, roots: string[]): boolean`（resolve 后必须落在某根内；不存在也按 resolve 判定）
  - `jailedReadTools(roots: string[]): ToolDefinition[]`（4 个 defineTool：`ersi_read`/`ersi_grep`/`ersi_find`/`ersi_ls`——用 SDK `createReadTool` 等构造后覆写 execute 先 `isPathAllowed` 检查，拒绝返回错误文本「path not allowed」；name/label/description/parameters 自 SDK 复制）
  - `ersiToolRegistry(): ToolDefinition[]`（`ersi_plan`/`ersi_show_draft`/`ersi_draft_remove`/`ersi_draft_add`/`ersi_status`/`ersi_report`，handlers 调 Task 1 的 ops.ts 与 draft 变换；`ersi_plan` 参数含 `target`/`workload?`；`ersi_draft_remove(ids)` 变换后落盘；无任何工具能写 plan.json/approval.json）

- [ ] **Step 1: 写失败测试 `test/web-tools.test.mjs`**（tmp runDir + 假 profile + 假 yaml）

断言：
- `transformDraftRemove`：删 c1/c3 → 对应行变 ❌，其余 ✅ 不动；不存在的 id 进 `missing`；
- `transformDraftAdd`：合法候选追加 ✅ 行；`validateCandidate` 拒绝的候选返回 error 且 md 不变；重复 id 返回 error；
- `isPathAllowed`：`experiments/x/a.json` 允许；`../../etc/passwd`、`/etc/passwd`、`~/.pi/agent/models.json` 拒绝；
- `ersiToolRegistry()`：6 个工具名齐全、每个有 parameters schema；
- `jailedReadTools(roots)`：4 个工具名齐全；execute 对根外路径返回「path not allowed」文本（用 SDK 定义构造后的工具直接调 execute）。

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test test/web-tools.test.mjs`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 `src/web/tools.ts`**（需在 `package.json` 添加 `"@earendil-works/pi-coding-agent": "1.6.0"` 并 `npm install`；`defineTool`/`createReadTool` 等从该包导入）

- [ ] **Step 4: 跑测试确认通过**

Run: `node --test test/web-tools.test.mjs && npm run typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/web/tools.ts test/web-tools.test.mjs package.json package-lock.json
git commit -m "feat(web): tool registry, draft transforms, jailed read tools"
```

---

### Task 4: 鉴权（`src/web/auth.ts`）

**Files:**
- Create: `src/web/auth.ts`
- Test: `test/web-auth.test.mjs`

**Interfaces:**
- Produces:
  - `newBootSecrets(): { token: string; cookieKey: Buffer }`（`randomBytes(32)` 两枚；token 是给用户输入的明文，cookieKey 是签名密钥）
  - `issueSessionCookie(cookieKey: Buffer, user: string, ttlMs: number): { value: string; expiresAt: number }`（`user.expires.signature` 格式，HMAC-SHA256）
  - `verifySessionCookie(cookieKey: Buffer, value: string | undefined, now: number): string | null`（合法返回 user，否则 null）
  - `checkOrigin(req, baseOrigin): boolean`（Host 头与 baseOrigin 一致或 Origin 头为空/同源）
  - `requireCsrf(req): boolean`（变更请求必须带 `X-Requested-With: ersi-web` 头）
  - `verifyBootToken(secrets, candidate: string): boolean`（timingSafeEqual）

- [ ] **Step 1: 写失败测试 `test/web-auth.test.mjs`**

断言：
- `issueSessionCookie` → `verifySessionCookie` 返回 user；改 1 字节 → null；过期 → null；
- `verifyBootToken` 正确 token 通过、错误/空拒绝；
- `checkOrigin`：Host 一致通过；`Origin` 头存在且与 baseOrigin 不同源拒绝；`requireCsrf` 缺头拒绝。

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test test/web-auth.test.mjs`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 `src/web/auth.ts`**（node:crypto 的 createHmac/timingSafeEqual/randomBytes）

- [ ] **Step 4: 跑测试确认通过**

Run: `node --test test/web-auth.test.mjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/web/auth.ts test/web-auth.test.mjs
git commit -m "feat(web): token auth, signed session cookies, origin/csrf checks"
```

---

### Task 5: HMAC 人工门（`src/web/gate.ts`）

**Files:**
- Create: `src/web/gate.ts`
- Test: `test/web-gate.test.mjs`

**Interfaces:**
- Produces:
  - `issueGate(opts: { op: 'approve'|'run'|'resume'; runId: string; payloadHash: string; secret: Buffer; ttlMs: number; now: number }): string`（HMAC-SHA256 over `op|runId|payloadHash|expiresAt`，base64url，返回含 expiresAt 的自包含 token）
  - `verifyGate(token: string, opts: { op; runId; payloadHash; secret; now }): { ok: true } | { ok: false; reason: 'bad-signature'|'expired'|'mismatch' }`

- [ ] **Step 1: 写失败测试 `test/web-gate.test.mjs`**

断言：签发→同参验签 ok；改 payloadHash / runId / op 任一 → mismatch；改签名 1 字节 → bad-signature；now 超过 expiresAt → expired。

- [ ] **Step 2: 跑测试确认失败**（同上模式）

- [ ] **Step 3: 实现 `src/web/gate.ts`**

- [ ] **Step 4: 跑测试确认通过**

Run: `node --test test/web-gate.test.mjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/web/gate.ts test/web-gate.test.mjs
git commit -m "feat(web): HMAC human gate for mutation endpoints"
```

---

### Task 6: 全局操作锁 + job 管理（`src/web/jobs.ts`）

**Files:**
- Create: `src/web/jobs.ts`
- Test: `test/web-jobs.test.mjs`

**Interfaces:**
- Consumes: `loadWebIndex`/`saveWebIndex`（Task 2）、`resolveLlmRsiPath`（config）、`loadState`（state.ts）
- Produces:
  - `acquireOpLock(stateRoot: string, op: string, runId: string, pid: number): Promise<{ ok: true; token: string } | { ok: false; holder: string }>`（锁文件 `<root>/web/op.lock` 写 `{op, runId, pid, at}`；已存在且 pid 未死 → 拒绝；pid 已死 → 抢占。holder 用于报错文案）
  - `releaseOpLock(stateRoot, token): Promise<void>`
  - `startJob(stateRoot, opts: { runId: string; kind: 'run'|'resume'; auto: boolean; spawnImpl?: typeof spawn }): Promise<{ pid: number; logPath: string }>`（先 `acquireOpLock`，再 spawn `node <repoRoot>/src/cli.ts <run|resume> [--plan <runId>] [--auto]`，`detached: true`、stdio 指向 `<root>/web/jobs/<runId>.log`（append）、env 加 `LLM_RSI`；记录 JobMeta 进 index.json）
  - `tailJobLog(stateRoot, runId, sinceBytes): Promise<{ delta: string; size: number }>`
  - `reattachJobs(stateRoot): Promise<JobMeta[]>`（扫 index.json jobs：pid 死且 state.json 相位为终态 → 补 endedAt/phase；pid 活 → 保留；锁文件引用已死 pid → 清锁）
  - `jobPhase(runId): Promise<Phase | null>`（读 llm-rsi experiments state.json）

- [ ] **Step 1: 写失败测试 `test/web-jobs.test.mjs`**（tmp state root + tmp fake llm-rsi + 注入 spawnImpl）

断言：
- `acquireOpLock` 二次获取被拒且 holder 正确；伪造 holder pid 为已死 pid → 可抢占；release 后可再获取；
- `startJob`：spawnImpl 收到 `node <repo>/src/cli.ts run --plan r1 --auto` 形态参数（只断言 argv 尾段与 env.LLM_RSI）、返回 pid、index.json jobs 出现记录、日志文件创建；
- `tailJobLog` 写日志后返回增量且 sinceBytes 续读不重复；
- `reattachJobs`：pid 已死 + state.json phase=completed → 补终态；pid 活 → 保留；
- `jobPhase` 读假 state.json 返回 phase。

- [ ] **Step 2: 跑测试确认失败**（同上模式）

- [ ] **Step 3: 实现 `src/web/jobs.ts`**（pid 存活性用 `process.kill(pid, 0)` try/catch 判定）

- [ ] **Step 4: 跑测试确认通过**

Run: `node --test test/web-jobs.test.mjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/web/jobs.ts test/web-jobs.test.mjs
git commit -m "feat(web): global op lock and detached job management"
```

---

### Task 7: podguard —— wbterm 操作前 pod 身份自动核对

**Files:**
- Create: `src/web/podguard.ts`
- Modify: `src/shell.ts`（runCli 加核对钩子，默认关闭）
- Test: `test/web-podguard.test.mjs`

**Interfaces:**
- Consumes: `runCli`（shell.ts）、`loadProfile`（config.ts）
- Produces:
  - `guardEnvFor(profile: TargetProfile, plan: Plan): NodeJS.ProcessEnv`（返回 `{ ERSI_POD_GUARD: JSON.stringify({ expected: string }) }`；expected = 计划候选 pod 角色对应的 `profile.pods[role]`；档案未登记 pods → 返回空对象并 `warn` 一次）
  - `runCli` 增强：当 `bin === 'wbterm'` 且 env 含 `ERSI_POD_GUARD` 时，先执行一次 `wbterm exec 'hostname'`（复用现有 spawn 路径、落 receipt），stdout 首行 trim 后与 `expected` 比对；不符 → 抛 `Error('pod identity mismatch: expected <e>, got <g> — aborted')`；`ERSI_POD_GUARD` 缺省不存在 → 行为与现在完全一致（CLI 路径不变）

- [ ] **Step 1: 写失败测试 `test/web-podguard.test.mjs`**（tmp fake llm-rsi，fake bin/wbterm 脚本按参数输出：`exec 'hostname'` 输出伪造 pod 名，其他 exec 输出 `{}`）

断言：
- `guardEnvFor`：档案 pods.prefill 已登记 → 返回含 expected 的 env；未登记 → 空对象；
- runCli 带 guard 且 fake hostname 与 expected 一致 → 正常返回；
- 带 guard 且 hostname 不符 → 抛错、错误消息含 expected 与 got、且**后续真实命令未被执行**（fake 脚本用侧写文件计数断言）；
- 不带 guard env → 无 hostname 预检（侧写文件无 hostname 记录）；
- bin==='llmrsi' 带 guard env → 不预检（照常执行）。

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test test/web-podguard.test.mjs`
Expected: FAIL（runCli 无此行为）

- [ ] **Step 3: 实现 `src/web/podguard.ts` + `src/shell.ts` 钩子**（预检失败时子进程不启动；预检本身也写 receipt）

- [ ] **Step 4: 跑测试确认通过（含回归）**

Run: `node --test test/web-podguard.test.mjs && node --test test/cli.test.mjs && node --test test/loop.test.mjs`
Expected: 全部 PASS（旧行为不变）

- [ ] **Step 5: Commit**

```bash
git add src/web/podguard.ts src/shell.ts test/web-podguard.test.mjs
git commit -m "feat(web): podguard — hostname identity check before wbterm ops"
```

---

### Task 8: Pi 会话中枢（`src/web/pi-hub.ts`，SDK 注入化）

**Files:**
- Create: `src/web/pi-hub.ts`
- Test: `test/web-pi-hub.test.mjs`

**Interfaces:**
- Consumes: `ersiToolRegistry`/`jailedReadTools`/`allowedRoots`（Task 3）、`webDirs`/`appendChatEvent`（Task 2）
- Produces:
  - `type PiSessionLike = { prompt(text: string): Promise<void>; subscribe(fn: (e: unknown) => void): () => void; dispose(): void }`
  - `type PiHubBindings = { createSession(opts: { cwd: string; sessionDir: string; customTools: unknown[] }): Promise<PiSessionLike> }`（生产实现用 `createAgentSession({ cwd, sessionManager: SessionManager.create(cwd, sessionDir), customTools, tools: [], noTools: 'all' })`；测试注入 fake）
  - `createPiHub(opts: { stateRoot: string; user: string; bindings: PiHubBindings }): { ensureChat(chatId: string): Promise<PiSessionLike>; prompt(chatId: string, text: string): AsyncIterable<WebChatEvent>; disposeChat(chatId): Promise<void> }`
  - 事件投影：SDK `message_update/text_delta` → `{kind:'assistant', payload:{delta}}`；`tool_call`/`tool_result` → `{kind:'tool', payload}`；turn 结束 → `{kind:'assistant', payload:{delta:'', done:true}}`；事件同时经 `appendChatEvent` 落盘

- [ ] **Step 1: 写失败测试 `test/web-pi-hub.test.mjs`**（fake bindings：记录 createSession 收到的 opts、subscribe 回调可控触发、prompt 可控）

断言：
- `ensureChat` 创建会话时传入的 `sessionDir` = `<root>/web/pi-sessions/<user>/<chatId>/`，`cwd` = E-RSI repoRoot，`customTools` 含 6 个 ersi_* 与 4 个 jail 读工具（按 name 集合断言），`tools: []` + `noTools: 'all'`（无内置写工具）；
- fake 触发 `text_delta` 事件 → `prompt()` 迭代器产出 assistant delta 事件，且 `appendChatEvent` 落盘（读 JSONL 断言条数）；
- 同一 chatId 二次 `ensureChat` 复用同一会话（fake createSession 只被调一次）；
- `disposeChat` 调 fake dispose。

- [ ] **Step 2: 跑测试确认失败**（同上模式）

- [ ] **Step 3: 实现 `src/web/pi-hub.ts`**（生产 bindings 导出 `defaultPiHubBindings()`；SDK 事件名以安装包 d.ts 为准：`message_update`/`agent_settled` 等）

- [ ] **Step 4: 跑测试确认通过**

Run: `node --test test/web-pi-hub.test.mjs && npm run typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/web/pi-hub.ts test/web-pi-hub.test.mjs
git commit -m "feat(web): Pi SDK chat hub with injectable bindings"
```

---

### Task 9: HTTP 服务 + ops 端点 + 产物路由（`src/web/server.ts`、`src/web/ops.ts`、`src/web/artifacts.ts`）

**Files:**
- Create: `src/web/server.ts`、`src/web/ops.ts`、`src/web/artifacts.ts`
- Test: `test/web-server.test.mjs`（HTTP 集成：起真实 http 服务 + 注入 fake hub/fake spawn/fake 时间）

**Interfaces:**
- Consumes: Task 1–8 全部
- Produces:
  - `createWebServer(opts: { stateRoot: string; secrets: { token: string; cookieKey: Buffer; gateKey: Buffer }; host: string; port: number; deps: { hub: ReturnType<typeof createPiHub>; spawnImpl?: typeof spawn; now?: () => Date } }): Promise<{ server: HttpServer; url: string }>`（deployed 后调 `server.listen(host, port)`）
  - 路由（spec §5.6 全量）：
    - `POST /api/auth/login`（token 校验 → Set-Cookie）、`POST /api/auth/logout`
    - `GET /api/chat/sessions`、`POST /api/chat/messages`（SSE 流）、`GET /api/chat/sessions/:id/messages?limit&beforeId`
    - `GET /api/draft/:runId`（`{ md, payloadHash: sha256Text(md) }`）
    - `POST /api/ops/gate`（`{op, runId, payloadHash}` → gate token）
    - `POST /api/ops/approve`（gate 验签 + **当前 draft.md 哈希与 payloadHash 重算比对，不符 → 409 拒绝**；通过 → `opsApprove` 冻结）
    - `POST /api/ops/run`、`POST /api/ops/resume`（gate 验签 + `startJob`）
    - `GET /api/ops/status/:runId`（只读，无需 gate）
    - `GET /api/ops/jobs/:runId/events`（SSE 尾随 job 日志 + state.json 相位）
    - `GET /api/artifacts/:runId/:file`（白名单 `SUMMARY.md`/`pareto.html`，resolve 后必须在 experiments/<runId>/ 内）
  - 全部变更端点：cookie 会话 + CSRF 头 + Origin 校验；未登录 401；gate 缺失/无效 403
  - SSE 统一信封：`data: {"v":1,"kind":...,"payload":...}`

- [ ] **Step 1: 写失败测试 `test/web-server.test.mjs`**（tmp state root + fake llm-rsi + fake hub/spawn）

断言（每条用 node:http 请求真实端口）：
- 未登录访问 `GET /api/chat/sessions` → 401；login 错 token → 401；对 token → Set-Cookie，此后带 cookie + CSRF 头可用；
- Review Focus #1：`GET /api/draft/:runId` 得 hash H → `POST /api/ops/gate` 换 token → 篡改 draft.md（改一行 ✅）→ `POST /api/ops/approve` → **409**，且 plan.json 未生成；重新取 draft → 重新 gate → approve 200 → plan.json 生成；
- 无 gate / 坏签名 / 过期 gate → 403；
- Review Focus #3：`GET /api/artifacts/r1/../../etc/passwd`、`/api/artifacts/r1/plan.json`（非白名单）→ 404；
- `POST /api/chat/messages` 经 fake hub 流式返回 SSE 帧（断言 `data:` 帧信封带 `"v":1`）；
- 历史分页端点返回 `{messages, hasMore, nextCursor}` 形状；
- `POST /api/ops/run` 通过 gate → fake spawn 被调 + index.json 有 job。

- [ ] **Step 2: 跑测试确认失败**（同上模式）

- [ ] **Step 3: 实现三个模块**（http 内置模块；SSE 用 `Content-Type: text/event-stream` + 手动 `data:` 帧与 `retry:`；静态文件在 Task 10 接入，本任务先留 `GET /` 404）

- [ ] **Step 4: 跑测试确认通过**

Run: `node --test test/web-server.test.mjs && npm run typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/web/server.ts src/web/ops.ts src/web/artifacts.ts test/web-server.test.mjs
git commit -m "feat(web): HTTP server, ops endpoints with content-bound approve, artifact route"
```

---

### Task 10: 前端静态 UI（`src/web/static/`）

**Files:**
- Create: `src/web/static/index.html`、`src/web/static/chat.js`、`src/web/static/chat.css`、`src/web/static/vendor/marked.min.js`、`src/web/static/vendor/dompurify.min.js`（+ 各自 `.LICENSE` 头文件）
- Modify: `src/web/server.ts`（`GET /` 与静态路由：index.html/chat.js/chat.css/vendor/*）
- Test: `test/web-static.test.mjs`

**Interfaces:**
- Consumes: Task 9 的路由
- Produces: 登录页（token 输入）→ 聊天主界面：会话列表（最近 10 + 展开）、消息时间线（流式增量、markdown 渲染经 DOMPurify）、工具卡、计划卡（候选逐行 ✅/❌ + workload 明示）、批准卡（draft 全量 + 批准按钮 + 变更失效重确认）、job 进度卡（SSE 尾随日志 + 相位）、podguard 告警卡、报告卡（SUMMARY/pareto 链接）；「加载更早」按钮（beforeId 游标）；移动端响应式

- [ ] **Step 1: 下载 vendored 库（钉版本，含许可头）**

```bash
curl -sL https://cdn.jsdelivr.net/npm/marked@15.0.12/marked.min.js -o src/web/static/vendor/marked.min.js
curl -sL https://cdn.jsdelivr.net/npm/dompurify@3.2.6/dist/purify.min.js -o src/web/static/vendor/dompurify.min.js
```
并写 `.LICENSE` 头文件（MIT 全文 + 版本 + 来源 URL）；grep 确认两个文件不含守卫禁令品牌名。

- [ ] **Step 2: 写失败测试 `test/web-static.test.mjs`**（起 Task 9 的 server + 临时静态目录注入）

断言：
- `GET /` 200 且含 `<div id="app">`；`GET /chat.js`、`/chat.css`、`/vendor/marked.min.js` 200 且 Content-Type 正确；
- `GET /vendor/../server.ts`、`GET /..%2f..%2fetc%2fpasswd` → 404（静态路由穿越防护）；
- 静态树内所有 .js/.css/.html 文件不含守卫禁令品牌名（遍历读取断言）。

- [ ] **Step 3: 跑测试确认失败**

Run: `node --test test/web-static.test.mjs`
Expected: FAIL（静态路由未实现）

- [ ] **Step 4: 实现静态路由 + 前端三件套**（原生 ES module；SSE 用 `fetch` + ReadableStream 解析 `data:` 帧；批准卡流程：GET draft → gate → approve，409 时自动重取重渲染并提示「草稿已变化，请重新确认」）

- [ ] **Step 5: 跑测试确认通过**

Run: `node --test test/web-static.test.mjs && node --test test/guard.test.mjs`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add src/web/static/ src/web/server.ts test/web-static.test.mjs
git commit -m "feat(web): static chat UI with vendored markdown/sanitize libs"
```

---

### Task 11: `ersi web` 子命令 + 文档 + 全量回归

**Files:**
- Modify: `src/cli.ts`（HELP 增 `ersi web` 条目 + `case 'web'`）
- Create: `src/web/launch.ts`、`docs/web-migration.md`（A→C 迁移清单）
- Modify: `docs/usage.md`（web 章节）
- Test: `test/web-launch.test.mjs`

**Interfaces:**
- Consumes: `createWebServer`（Task 9）、`newBootSecrets`（Task 4）、`reattachJobs`（Task 6）
- Produces:
  - `launchWeb(opts: { host?: string; port?: number; token?: string; stateRoot?: string }): Promise<{ server; port: number; bootToken: string }>`（无配置 token → 生成并返回 bootToken 由调用方打印；非 loopback 且无 token → 抛 `Error`，cli 转 exit 2；启动后 `reattachJobs`）
  - cli：`ersi web [--host 127.0.0.1] [--port N] [--token <t>] [--state-root <dir>]`；打印 `web console: http://127.0.0.1:N  boot token: <t>`；SIGINT/SIGTERM 优雅停机（关 server、不杀 job）

- [ ] **Step 1: 写失败测试 `test/web-launch.test.mjs`**（临时状态根 + 端口 0 随机）

断言：
- Review Focus #2：`--host 0.0.0.0` 无 `--token` → exit 2 且 stderr 含拒绝原因；带 token → 启动成功；
- 无 token 时启动成功且打印的 boot token 可用（login 端点 200）；
- 重复启动同端口 → 报错退出非 0；
- SIGTERM → 进程优雅退出 exit 0。

- [ ] **Step 2: 跑测试确认失败**（同上模式）

- [ ] **Step 3: 实现 `src/web/launch.ts` + cli 接线 + 文档**

- [ ] **Step 4: 全量回归**

Run: `node --test "test/*.test.mjs" && npm run typecheck`
Expected: 全部 PASS（93 旧 + 全部新）

- [ ] **Step 5: Commit**

```bash
git add src/web/launch.ts src/cli.ts docs/usage.md docs/web-migration.md test/web-launch.test.mjs
git commit -m "feat(web): ersi web subcommand, launch config, A-to-C migration doc"
```

---

## 完成定义

- 全部 11 个任务 commit 于分支 `feat/web-console`，测试与 typecheck 全绿，guard 测试全绿。
- 手工验收（隔离靶机三件套可用时）：浏览器完成「提计划 → 改草稿 → 批准 → 执行 → 看进度 → 看报告」，聊天历史跨重启完整。
- 合并/推送前请用户确认（v1 已在 main 推送，本分支完成后需用户点头再 merge + push）。

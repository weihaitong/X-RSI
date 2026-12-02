# E-RSI Web 操作台设计（ersi web）

日期：2026-12-02 · 状态：待批准（builder 检查已回收，10 问全部闭合）

## 1. 意图与动机

E-RSI 闭环（观测 → Pi 提假设 → 人工核实冻结 → 夜间无人值守执行 → 判定 → 记录）已在 CLI 上端到端验证通过。用户不想再开终端敲命令，要求把整条链搬进浏览器，形态为 **chat 式对话操作台**：在聊天框里说话完成提计划、改草稿、批准、执行、看报告，聊天历史持久保留。部署分两阶段：先在 A（本机 localhost）使用，最终迁到 C（常开远端服务器）提供真正的远程访问，**两阶段同一套代码**。技术底座选型：Pi 当聊天大脑（Pi SDK 内嵌），E-RSI 闭环操作以自定义工具注入；整体借鉴用户自有 web+pi 操作台参考项目（不具名）的成熟模式契约，不搬代码。

## 2. 目标 / 非目标 / 反目标

**目标**

- `ersi web` 子命令：一条命令起本地（或远端）HTTP 服务，浏览器完成整条闭环。
- chat 历史持久化（Pi 会话原生持久 + web 索引），服务重启后可续。
- 人工门（approve / run / resume）全部经浏览器确认，模型不能自行触发变更。
- 执行类操作异步化：job 子进程复用 CLI 已验证代码路径，web 服务崩溃不影响夜间任务。
- **wbterm 铁律自动化**（用户决定，v1 做）：每次触发 wbterm 操作前自动核对 pod 身份。
- 数据模型 user-scoped（v1 单用户 admin + token；schema 预留多用户）。
- 代码精简：Node 内置模块 + 唯一运行时依赖 `@earendil-works/pi-coding-agent`（钉版本）；前端无框架无构建。
- 扩展性：工具注册表表驱动、事件信封带版本、新增操作 = 加一条注册项。

**非目标（v1 不做）**

- 多用户账户体系（登录页/角色/邀请）——只做数据模型预留。
- **生产靶机逐轮确认模式（approve-run）的 web 支持（用户决定，推迟 v2）**：现状 loop.ts 有 5 分钟硬超时且 state.json 不暴露「等待批准」态，支持它需改已验证核心代码（等待态暴露 + 超时可配）。v1 只支持隔离靶机 auto 模式（即当前 P6 验收路径，dsv41flash `isolated: true`）。
- web 内置终端 / 文件树（wbterm 与 CLI 已覆盖）。
- 替换 CLI（CLI 保留，供脚本与排障）。
- 手机推送/邮件通知。
- 给远端服务器 C 预置运行环境（node/pi/wbterm 登录/llm-rsi 检出）——运维清单，不做自动化。

**反目标（出现即失败）**

- web 层产生任何新的生产写入路径：一切远端操作仍走现有 E-RSI 代码 + wbterm（含 pod 身份自动核对，见 §5.4）。
- 凭据进入 web 产物、聊天历史或日志。
- chat/Pi 能绕过人工门触发变更。
- 引入其他 Agent 编排框架或触发全仓库命名守卫。

## 3. 约束（硬）

1. **命名守卫**：全仓库（src/bin/docs/test/config/package.json）不得出现守卫测试禁用的品牌名（测试以正则拼接构造，含大小写不敏感匹配）。本设计文档与全部 web 代码、vendored 前端库都受此约束。
2. **llm-rsi 零改动**；产物只写其 `experiments/<run-id>/`。
3. **退出码 0/1/2/3 语义**不变；Pi 子进程调用沿用 `-p --mode json -t Read`（现有 plan 提议路径不受本设计影响）。
4. **变更类步骤仅夜间窗口**（llm-rsi policy 硬编码）；跨夜 `ersi resume` 语义不变。
5. **wbterm 会话绑定与 pod 身份核对**：远端操作绑定当前 wbterm 会话；**v1 起自动化**——web 层在每次触发 wbterm 操作前执行 `hostname` 核对，与计划/档案预期 pod 身份比对，不符即阻断并告警（12-01 险情教训固化进代码）。
6. **`/mnt/data/eval_scripts` 生产目录禁读写**；远端操作一律 `/mnt/data/XRSI`。
7. 现有 93/93 测试与 tsc 必须保持全绿；guard 测试覆盖新增代码。
8. Node ≥ 22；运行环境 A 与 C 均为本机有 `pi` CLI（SDK 依赖其配置/凭据目录 `~/.pi/agent`）。

## 4. 方案选型（已定）

| 方案 | 说明 | 结论 |
|---|---|---|
| 甲：自建薄 web 层 + Pi SDK 内嵌 | `ersi web`：Node http + SSE + 静态 chat 页；Pi SDK services 模式内嵌；闭环操作为自定义工具 | **选用** |
| 乙：以 keel（原 pi-web-ui，412★ MIT 活跃）为底座改造 | 成熟通用工作台 UI，但 E-RSI 闭环语义仍要自建，vendor 债大、冗余面板多 | 弃 |
| 丙：vendor Pi 官方仓库 PR #8840 web 包 | 官方生态 vanilla TS，但 PR 已关未合并（上游死代码），收益不高于甲 | 弃 |

「开源采纳」落在正确位置：Pi 官方 SDK（GitHub 官方集成通道）+ 前端 vendored MIT 渲染库（marked + DOMPurify，许可头随附）。闭环语义渲染（计划卡/批准卡/进度卡）无开源先例，必须自建。

**参考实现（用户自有 web+pi 操作台项目，本文档不具名、代码不搬）**：本设计的下列契约与模式直接取自其成熟做法，经其生产验证：① chat 历史分页协议形状（`sessions/:id/messages?limit&beforeId` + hasMore/nextCursor）；② Pi SDK services 模式封装（独立 sessionDir、会话工具白名单钉死、SDK 调用注入化可单测）；③ HMAC 人工门（服务端签名 token 绑定 op+payloadHash+过期时间，仅浏览器 HttpOnly cookie 会话可获取，模型侧无法伪造）；④ SSE 单向流 + 事件投影；⑤ 服务重启后的会话重挂。E-RSI 版按自身规模实现（预计 src/web 约 2–3K 行 + 前端约 1K 行，而非参考项目的十万行级）。

## 5. 架构

### 5.1 部件（`src/web/`）

```
src/web/
  server.ts      HTTP 服务：路由、SSE、静态托管、启动/停机
  auth.ts        token 校验、HttpOnly cookie 会话、Origin/Host 检查
  gate.ts        HMAC 人工门：签发/验签（per-boot secret）
  pi-hub.ts      Pi SDK 会话中枢：per-chatId 会话生命周期、事件订阅
  tools.ts       工具注册表：ersi_* 自定义工具（表驱动）
  podguard.ts    wbterm 操作前的 pod 身份自动核对（铁律自动化）
  ops.ts         操作端点：approve/run/resume → jobs
  jobs.ts        job 管理：spawn CLI 子进程、日志尾随、锁、重挂
  history.ts     chat 索引（index.json，原子写）与分页游标
  artifacts.ts   只读产物路由（SUMMARY.md / pareto.html，路径穿越防护）
  static/        index.html + chat.js + chat.css + vendor/（marked、DOMPurify）
```

依赖：仅 `@earendil-works/pi-coding-agent`（钉版本）；其余全部 Node 内置。复用现有 `src/` 模块（config/state/shell 等）按 import 走，不复制。

### 5.2 数据面（全部 user-scoped，可整体搬迁 = A→C 迁移核心）

- **状态根**（我的决定）：默认 `~/.local/state/ersi/`（XDG，与 llm-rsi 的 `~/.local/state/llm-rsi` 习惯一致），可用 `ERSI_STATE_ROOT` 环境变量或 `--state-root` 覆盖；迁移 C 时整体拷贝此目录。

```
<状态根>/
  web/
    index.json                  web 索引：users[]、chats[]、jobs[]（atomicWrite，带 version）
    pi-sessions/<user>/<chatId>/   Pi 会话目录（SDK SessionManager 持久化）
    jobs/<runId>.log             job 输出日志（尾随推流源）
```

- run 侧状态仍以 llm-rsi `experiments/<run-id>/state.json` 为唯一权威（checkpoint），web 不复制。
- **全局操作锁**（我的决定）：同一时刻只允许一个变更类操作（含带观测的 plan 与 job）——wbterm 会话是环境单例，并发操作会交错到同一终端会话（险情教训）；锁文件 `<状态根>/web/op.lock`（pid+时间戳）。只读状态/报告全员共享。

### 5.3 Pi 会话（聊天大脑）

- SDK services 模式：`createAgentSessionServices` + `createAgentSessionFromServices` + `SessionManager`（同参考实现），`sessionDir` 指向 5.2 的 `pi-sessions/<user>/<chatId>/`。
- **聊天长存、跨多个 run**（我的决定）：SDK 的 cwd 在会话创建时固定，故 cwd 固定为 E-RSI 仓库根；所有 `ersi_*` 工具显式携带 runId（缺省用「最近 run」）。会话按 chatId 懒创建；服务重启后按 sessionDir 重开（历史天然可续）。
- **工具白名单**（创建时与每次 prompt 前双钉）：内置 `read/grep/find/ls` 换成 **jail 包装版**（我的决定）——只允许访问 E-RSI 仓库、llm-rsi 仓库、experiments 三个根之内，防聊天模型读到 `~/.pi/agent` 凭据或其他无关文件；外加注册表内 `ersi_*` 工具；**无 bash/edit/write**。写文件一律经 `ersi_draft_*` 专用工具（见 5.4）。
- 模型：沿用 Pi 默认模型（与 CLI 一致）；后续可加配置项。

### 5.4 闭环语义：工具与人工门

| 操作 | 通道 | 说明 |
|---|---|---|
| 提计划 | Pi 工具 `ersi_plan` | **复用现有已验证路径**（我的决定）：包装 plan 逻辑（观测 + 嵌套 Pi 提议，headless JSON 不变），产出 draft.json/draft.md 后渲染计划卡；workload 路径作工具参数（聊天里给出），缺省回退档案 `workload` 字段 |
| 改草稿 | Pi 工具 `ersi_draft_remove(ids)` / `ersi_draft_add(candidate)` | 行级固定变换（改 draft.md 的 ✅/❌），**冻结前可任意改，改了不产生冻结** |
| 看草稿 | Pi 工具 `ersi_show_draft` + `GET /api/draft/:runId`（浏览器端点，供批准卡渲染） | 读 draft.md 回显 |
| **批准冻结** | **仅浏览器端点** `POST /api/ops/approve` | **内容绑定**（我的决定）：批准卡渲染时计算 draft.md 哈希 → `POST /api/ops/gate` 换取绑此哈希的 gate token → 点击时 approve 端点重算当前 draft 哈希，**不符即拒绝并要求重新确认**（模型在渲染后改草稿也无法冻结「人没看过」的内容）；批准时重跑结构校验（CLI approve 同语义） |
| **执行/续跑** | **仅浏览器端点** `POST /api/ops/run` / `resume` | 携带 gate token；spawn `ersi run/resume` 子进程 |
| 状态/进度 | 只读：Pi 工具 `ersi_status` + `GET /api/ops/status/:runId` | state.json 快照，任何登录者可见 |
| 报告 | Pi 工具 `ersi_report` + 产物路由 | SUMMARY.md / pareto.html 只读服务 |

**核心不变式：一切使计划冻结、执行启动、改参的操作，只能由浏览器确认端点触发（HMAC gate 校验 + 内容绑定）；Pi 会话无任何写类工具。模型最多影响草稿呈现，冻结前一切以浏览器端所见为准。**

**pod 身份自动核对（podguard，用户决定 v1 自动化）**：web 层每次触发 wbterm 操作（经 job 的 CLI 路径与经 `ersi_plan` 的观测路径）前，先 `hostname` 核对当前 wbterm 标签页 pod 身份，与操作预期（计划 `pods` 角色/档案登记）比对；不符 → 阻断 + 告警卡进聊天，绝不带病执行。CLI 路径不做重复核对（web 触发点统一守一次）；纯 CLI 使用仍依操作员纪律。

### 5.5 异步 job 模型

- run/resume：spawn `node src/cli.ts run --plan <runId> [--auto]`（CLI 原路径，含窗口判断、checkpoint、自动回滚），stdio → `jobs/<runId>.log`；detached，web 服务崩溃不影响 job。
- 进度：log 尾随 + state.json 轮询 → SSE 事件信封 `{v:1, kind:'job', runId, phase, round, step, logTail}`。
- 重挂：web 重启后扫 jobs[]，按 state.json checkpoint 与锁恢复展示；终态（completed/failed/paused）回填 index.json。
- 幂等：run 启动前查全局操作锁与 state.json 当前 phase，重复/非法启动拒绝。

### 5.6 HTTP 契约（形状对齐参考实现）

```
POST /api/auth/login                {token} → Set-Cookie（HttpOnly, SameSite=Strict）
POST /api/auth/logout
GET  /api/chat/sessions             [ {chatId, title, updatedAt} ]（per user）
POST /api/chat/messages             {chatId?, message} → SSE（Pi 事件流，事件信封带 v）
GET  /api/chat/sessions/:id/messages?limit=50&beforeId  → {messages, hasMore, nextCursor}
GET  /api/draft/:runId              （批准卡渲染用：draft.md 内容 + 哈希）
POST /api/ops/gate                  {op, runId, payloadHash} → 短期 HMAC gate token（仅 cookie 会话可换）
POST /api/ops/approve               {runId, gate}（内容绑定：draft 哈希不符即拒绝）
POST /api/ops/run                   {runId, gate}
POST /api/ops/resume                {runId, gate}
GET  /api/ops/status/:runId         （只读快照）
GET  /api/ops/jobs/:runId/events    SSE（job 进度尾随）
GET  /api/artifacts/:runId/<白名单文件>  （只读，路径穿越/符号链接防护）
```

### 5.7 安全模型

- **绑定**：默认 `127.0.0.1`；`--host` 非 loopback 时强制要求 token 已配置，否则拒绝启动。
- **token 供给**（我的决定）：`ERSI_WEB_TOKEN` 环境变量 / `--token` 标志 / 0600 令牌文件三选一；**未配置时每次启动生成随机 token 并打印**（对齐参考实现的 BootCapabilityToken 模式）——loopback 也统一走 token，不搞免登录分支。
- **C 阶段 TLS**（我的决定）：C 部署必须经反向代理终止 TLS（写入迁移清单为硬要求，不在代码内做 TLS 服务）；Host/Origin 检查适配代理头。
- **会话**：login 后 HttpOnly + SameSite=Strict cookie；所有变更端点校验 Origin/Host + CSRF 头。
- **人工门**：gate token = HMAC-SHA256(per-boot secret, op|runId|payloadHash|expiresAt)，短过期；只有带 cookie 的浏览器会话能向签发端点换取；模型侧（Pi 工具）拿不到 secret、无法签发。
- **产物路由**：白名单文件名 + resolve 后必须仍在 experiments/<runId>/ 内。
- **凭据**：不进 index.json、不进 job 日志、不进产物；wbterm 凭据仍由 wbterm 自身管理；聊天历史经 jail 读工具与 draft 工具封闭，无读凭据通路。

### 5.8 稳定性与扩展性

- Pi 会话崩溃/模型错误：错误事件进聊天流（provider error 投影），会话可重开，不影响其他会话与 job。
- SSE 断线：前端重连；历史补齐走分页 API（游标去重）。
- 扩展性：`tools.ts` 注册表（name/schema/handler 一条记录）；事件信封 `{v:1, kind}`，前端忽略未知 kind；index.json schema 带 version 字段；用户维度贯穿全部 key。
- 可观测：web 服务结构化日志（stderr），job 日志独立文件。

### 5.9 前端形态（无框架无构建）

- 静态 `index.html` + 原生 ES module `chat.js` + `chat.css`；markdown 渲染用 vendored `marked`，XSS 消毒用 vendored `DOMPurify`（MIT，许可头随附，需过命名守卫）。
- 消息类型渲染：文本气泡（流式增量）、工具卡（参数/结果折叠）、**计划卡**（候选逐行 ✅/❌ + workload 明示 + 变更预览）、**批准卡**（当前 draft 全量展示 + 批准按钮 + gate 换取 + 内容变更即失效重确认）、**job 进度卡**（phase/round/step + 日志尾随 + 暂停/续跑提示）、**podguard 告警卡**、**报告卡**（SUMMARY 摘要 + pareto 链接）。
- 会话列表（最近 10 条 + 展开）、历史分页「加载更早」（beforeId 游标）、活动 turn 与历史 turn 分离渲染（模式同参考实现）。
- 手机可用（响应式），满足 C 阶段远程场景。

## 6. A→C 迁移（同一套代码）

- 代码不变，仅配置：`ersi web --host 0.0.0.0 --port N` + token + 反向代理 TLS（硬要求）。
- 迁移清单（文档化）：C 机装 node ≥ 22 + pi CLI（含 ~/.pi/agent 凭据配置）+ wbterm 登录态 + llm-rsi 检出 + 拷贝 `<状态根>`。
- 多用户启用路径（v1 后）：index.json users[] 已有 schema → 加登录账户/角色（viewer/operator），全局操作锁沿用 5.2。

## 7. 实施范围与验收

**留给构建者**：UI 细节与样式、事件信封字段细化、测试用例清单、日志格式。

**验收标准**

1. 浏览器内完成整条闭环（隔离靶机 auto 模式）：提计划 → chat 改草稿 → 浏览器批准 → 执行 → 进度实时可见 → 报告可看；聊天历史跨服务重启完整保留。
2. Pi 会话无写类工具、读工具被 jail 限制（测试断言工具白名单与路径拒绝）；伪造/缺失 gate token 的 approve/run 全部 401/403；批准卡渲染后草稿被改 → approve 被拒并强制重确认（测试覆盖）。
3. podguard：wbterm 标签页 pod 身份与预期不符时操作被阻断并告警（测试覆盖）。
4. 非 loopback 绑定 + 无 token 启动被拒；产物路由穿越攻击被拒；凭据不进聊天历史/日志/产物（测试断言）。
5. web 服务 kill 后，进行中的 job 不受影响；重启后状态/进度正确重挂。
6. 现有 93/93 测试、tsc、guard 测试全绿；新增 web 模块测试（工具注册表、gate、auth、draft 变换、分页、锁、podguard）全绿。
7. `ersi web --help` 与 A→C 迁移清单文档齐备。

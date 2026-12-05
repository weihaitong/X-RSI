# DreamGrad 会话控制与详情增强设计

日期：2026-12-04
状态：待批准

## 意图与背景

DreamGrad web（E-RSI/src/web）目前把「运行状态」挂在浏览器连接上：流式期间有 ⏸，但
刷新页面后前端失忆——服务端仍在跑，用户却看不到也停不了；job 进度卡只存在于发起它的
那次 DOM 里，刷新即丢；批准/执行等操作卡同样不落历史，刷新后冻结未执行的 run 失去
入口。用户提出 9 条改进，本设计将其收敛为一组会话级控制与详情展示能力。

## 目标

1. 聊天区空态 logo 与愿景文字放大一倍（只动空态，登录页/侧栏不动）。
2. 进行中状态可见、结束时给出总步骤与耗时：
   - (a) job（run 执行）：进度卡持久化进会话历史，刷新后重现；结束时卡片显示
     「共 N 轮 · M 步 · 用时 X」。
   - (b) 聊天会话：正在忙的会话在左侧会话列表行上显示「进行中 · N 步 · X分」徽标；
     轮次结束行显示「本轮结束 · 共 N 步 · 用时 X」。
3. 详情折叠箭头统一为 CSS `content: '>'` + 打开时旋转 90°（现状即此实现；本项 = 全量
   排查统一，清除任何漏用浏览器原生标记的元素）。⚠️ 若用户「换一下」指的是换别的
   字形，批准时需指出。
4. 删除左侧「运行」菜单；冻结/执行/重试等动作全部在会话内完成（失败 run 的「重试」
   按钮补到 job 进度卡上）。**操作卡落盘**：批准/执行卡以 card 事件写进会话历史，
   刷新后按实时状态重新渲染（已冻结→「执行」、已完成→「已完成」、草稿→「查看并
   批准」），已完成的 run 不再给「执行」。
5. 正在执行的会话可暂停、可停止（刷新后依然有入口）。
6. 刷新后自动重新打开上次查看的会话。
7. 停止动作严格按 chatId 作用，不影响其他运行中的会话。
8. 「上一轮仍在进行中，本条消息已排队」提示气泡附带「停止本会话」按钮（中止当前轮
   + 取消排队消息）。
9. 工作区浏览器只在首次拉起（登录场景）抢焦点；job/聊天侧 wbterm 输入全部静默。
   **查证结论：当前工作区 loop.ts 已给所有 llmrsi/wbterm 子进程注入
   `WBTERM_NO_BRING_TO_FRONT=1`（含回归测试），本链路已修。本条交付 = 确认现有回归
   测试覆盖并跑绿（服务需重启到含此改动的代码才能生效）。**

## 非目标 / 反目标

- 不做 WebSocket 大重构；SSE + 轮询维持现状。
- 不动 llm-rsi wbterm 的 bringToFront 机制本身。
- 不改 HMAC 人工门（批准/执行/续跑仍必须浏览器点击）、不改全局操作锁。
- 不改 job 执行语义（run/resume 路径不变）。
- 「停止」= 中止本轮 + 清空排队（会话保留、可继续用），不 dispose 会话（释放会话
  每次重开会重新装载资源，收益不明显；如需硬关闭可后续再加）。

## 约束

- 生产远端目录硬约束不变（生产 eval_scripts 禁用、远端一律 /mnt/data/XRSI）。
- state.json 是 E-RSI 唯一运行态持久化点；对其只做**加字段**（向后兼容，旧文件缺省
  读为 0/undefined），不改任何现有字段语义。
- 聊天历史 JSONL 只追加不修改；进度卡/操作卡以「card」事件进历史（WebChatEvent.kind
  已预留 'card'，目前未用）。
- 前端无框架无构建：原生 ES module + localStorage，不引入新依赖。

## 方案权衡

### 停止会话的实现（#5/#7/#8）
- **选：`clearQueue()` + `abort()`**。SDK 已提供两者：abort 中止当前轮并等空闲；
  clearQueue 清空 steering + followUp 队列（否则排队消息会在本轮结束后自动续跑，
  违背 #8）。会话保留，下一条消息直接继续。
- 弃：仅 abort——排队消息仍会执行，不满足「停止」语义。
- 弃：dispose——语义上更像「关闭」，但下次消息要重开会话（资源重载），且与「停止后
  继续用」的直觉不符。

### 总步骤数与总耗时的来源（#2a）
- **选：state.json 增加累计 `steps` 与终态 `finishedAt` 字段**（loop.ts 每次步骤迁移
  自增，终态 saveState 处写入时间；纯计数/记录不动逻辑）。刷新后服务端可重算、
  准确、零丢失；「没人看时跑完的 job」结束时间也有权威来源。
- 弃：前端从 SSE 数步骤迁移——刷新即丢，且与历史重放对不齐。
- 弃：不改核心 loop——无法在刷新后给出总步骤/总耗时，违背需求。

### 会话忙状态的上报（#2b/#5）
- **选：hub 内存忙状态合并进 GET /api/chat/sessions 响应**（busy/steps/startedAtMs
  字段），前端 5–10s 轮询刷新。忙状态天然是进程内状态，无需落盘。
- 弃：落盘 busy 字段——服务重启后必陈旧，还要清理逻辑。

### 卡的持久化（#2a/#4/#6）
- **选：卡以 kind='card' 事件写进会话 JSONL**（payload 带 cardKind: 'job'|'ops' 与
  runId），重放历史时按 runId 重建卡片，并**按实时状态渲染**（ops 卡 fetch
  /api/plan 与 /api/ops/status；job 卡取 opStatus 快照 + 重挂 SSE）。历史与 DOM 同源，
  换浏览器/换机不丢，且不会对已完成 run 误给「执行」。
- 弃：localStorage 保存 runId 索引——与聊天历史脱节，换浏览器丢失。
- 弃：历史重放时重新跑工具结果意图识别——依赖历史里恰好有带 runId 的工具结果，
  不完整且易误弹。

## 具体设计

### 后端

**pi-hub.ts**
- `PiSessionLike` 接口补 `clearQueue(): { steering: string[]; followUp: string[] }` 与
  `pendingMessageCount: number`（SDK 已实现，仅接口声明）。
- `PiHub` 增：
  - `stopChat(chatId): Promise<boolean>`：会话存在且（isStreaming 或排队非空）时
    `clearQueue()` + `abort()`，enqueue system 事件
    `{ note: '会话已停止（已取消排队消息），可输入新消息继续。' }`；空闲/未知返回
    false。**只触碰该 chatId 的 ChatState**（#7 不变量，配单测）。
  - `chatStatus(chatId): { busy: boolean; steps: number; startedAtMs: number | null }`。
    ChatState 增**忙时段**记账（`busyStartedAtMs`/`busySteps`）：空闲→忙时起表、
    忙→空闲清表、工具事件累加 busySteps——排队消息到来时不断档重置（否则 #8 场景
    徽标会归零）。busy = isStreaming || pendingMessageCount > 0。
- done 事件 payload 增加 `steps`（本轮 st.turn.tools）与 `durationMs`（单轮计时）；
  排队提示事件 payload 增加 `queued: true` 标记（前端据此渲染停止按钮）。

**server.ts**
- `GET /api/chat/sessions`：对每个 chat 合并 `hub.chatStatus` → 响应项增
  `busy/steps/startedAtMs`。
- 新端点 `POST /api/chat/stop`：requireMutationGuard；校验 chatId（同 pause 规则）；
  调 `hub.stopChat`；返回 `{ stopped }`。
- `POST /api/chat/events`：kind 白名单 user|system **扩为 user|system|card**；
  card 事件要求 chatId 必填 + runId 格式校验（validateRunId）；标题逻辑不动（card
  只进已有会话）。
- job SSE（`/api/ops/jobs/<id>/events`）：终态帧（completed/failed）附
  `steps`/`rounds: rounds.length`/`startedAt`/`endedAt`（endedAt 取 state.json
  finishedAt，缺省 now），并把 endedAt 回写 web index job meta；`reattachJobs`
  死 pid 重挂时同样以 finishedAt 补 endedAt。

**state.ts / loop.ts（核心，最小侵入）**
- `RunState` 增 `steps: number`（loadState 缺省补 0）与 `finishedAt?: string`
  （终态 saveState 时写入 ISO 时间）。
- loop.ts 每处 `state.step = <next>` 迁移点同时 `state.steps += 1`（约 8 处，含
  converge/terminal 迁移）；resume 路径继续累加（不重计）。
- `opsStatus` 透出 `steps` 与 `finishedAt`。

**jobs.ts**：不改（#9 已由 loop env 修复，见目标第 9 条）。

### 前端

**chat.css**
- 空态：`.hero-logo` 高度 18vh→36vh（min 192px / max 360px）；`.hero-vision`
  14.5px→29px。只动 `#empty-state`。
- 会话行「进行中」徽标样式（accent 底 + 脉冲圆点）、行内 ⏹ 停止按钮样式、ops 卡
  已完成态样式。
- 折叠箭头：逐一核对 `#history`、`.conclusion`、`.tool-group/.tool-step/.tool-think`
  的 `summary::before` 均为 `content: '>'` + rotate 90°，补任何遗漏（#runs 随删除
  一并移除）。

**index.html**
- 删除 `<details id="runs">` 整块及 `runs-badge` 相关标记。

**chat.js**
- 删除侧栏「运行」全套：`refreshRuns`/`renderRunsSidebar`/`RUN_BADGE`/`ersi.runsOpen`
  及所有调用点（`/status` 快捷命令保留，直接读 `/api/ops/pending`）。
- 空态尺寸随 CSS 走，无 JS 改动。
- 会话列表渲染：`c.busy` → 行内徽标「进行中 · N 步 · X分」+ ⏹ 按钮（click →
  `POST /api/chat/stop`，成功后刷新会话列表）；有任一 busy 时每 5s 拉取
  `/api/chat/sessions` 更新徽标（无 busy 停止轮询）。
- 卡持久化与重放：
  - `startJobOp` 成功后 `POST /api/chat/events`（kind 'card'，payload
    `{ cardKind: 'job', runId }`）；job 卡弹卡处（`maybeOpsCard` 的批准卡/执行卡/
    报告卡）同样落 card 事件（cardKind 'ops'）。落盘去重：同一会话同 runId 只落
    一张 ops 卡——渲染历史时把 card 事件里的 runId 塞进 `shownOpsCards`，弹卡前
    查重，已有的只渲染不落盘。
  - `addBubble` 增 'card' 分支（带 target 支持，历史分页页签容器也要能渲染卡）：
    - 'job' → `jobCard(runId, target)`：先取 `/api/ops/status/<runId>` 快照渲染
      （历史重放用），再接 SSE；终态帧渲染「共 N 轮 · M 步 · 用时 X」（N/M/用时
      取终态帧字段）；failed 终态加「重试」按钮（复用 startJobOp('resume') 的
      gate 流程——侧栏删除后失败 run 的唯一重试入口）。
    - 'ops' → 取 `/api/plan/<runId>` + `/api/ops/status/<runId>` 实时状态渲染：
      草稿→「查看草稿并批准」、已冻结未完成→「执行」、completed/failed→
      「已完成/已失败」标签（无按钮）、plan 缺失→不渲染。
  - `jobCard`/`addCard` 现写死追加到模块级 `#timeline`，需把 target 线程化
    （「加载更早消息」的页签容器内也要正确渲染）。
- 轮次收尾：`finishTurn` 用 done 事件 steps 渲染
  「本轮结束 · 共 N 步 · 用时 X」（无工具轮次保持现状单行）。
- 排队提示气泡：system 事件 `queued: true` → 渲染「停止本会话」按钮 →
  `POST /api/chat/stop`。
- 刷新恢复：`ersi.lastChatId` 记入 localStorage（openChat/新会话首帧 set，
  resetToNewChat 清）；启动时若有值 → `openChat(chatId)`；会话列表从服务端
  busy 字段恢复「进行中」徽标与 ⏹ 入口（#5/#6 闭环）。
- 发送按钮 ⏸（暂停）行为不变；停止动作统一走新端点。

### 测试

- pi-hub：stopChat 只影响目标 chat（并发两个 chat，停 A 不动 B）、空闲幂等 false、
  排队被清（停止后不再续跑排队消息）、忙时段统计跨排队累计不断档。
- state/loop：steps 迁移自增、finishedAt 终态写入、旧 state.json 缺省兼容。
- server：`/api/chat/stop` 鉴权/CSRF/校验；`/api/chat/sessions` busy 合并；
  `/api/chat/events` card 白名单与 runId 校验。
- #9 回归：确认 loop.test.mjs 现有断言（所有 loop 子进程 env 带
  WBTERM_NO_BRING_TO_FRONT=1）与 web-workspace-browser.test.mjs（wbtermEnvFor 返回
  该键）覆盖，跑绿。
- 现有测试全绿。

## 留给实现者的决定

- 徽标轮询间隔（5s 起步）与「进行中」样式细节。
- 「停止」按钮在会话行上的具体位置（行尾 ⏹ 与 ⋯ 菜单的关系）。
- 空态 logo 放大后超出视口的兜底（max-height 上限内自行调）。

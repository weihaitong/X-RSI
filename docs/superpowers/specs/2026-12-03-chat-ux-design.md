# DreamGrad 会话浏览体验优化（2026-12-03）

## 意图与背景

Web 操作台 DreamGrad 的会话浏览有四处体验缺口：历史栏看不出当前在看哪个会话；点 ＋ 新建会话后右侧只显示一行时间（品牌图标和愿景被时间行挤掉）；打开会话的分页按原始事件数（50 条）切片，页首可能落在轮次中间，且不保证覆盖最近 3 个完整对话；加载更早消息同样可能截断轮次。

## 目标

1. 左侧历史栏高亮当前展示的会话（切会话/新建/删除当前会话时随之变化）。
2. 新建会话时右侧展示区显示 DreamGrad 图标 + 愿景（复用现有 `#empty-state`）。
3. 打开会话首屏至少完整显示最近 3 次「输入 + 输出」（3 个完整轮次，以 user 事件为轮次边界）。
4. 每次点击「加载更早消息」至少补入 2 个完整轮次；页与页无缝、不重叠、不截断。

## 非目标 / 反目标

- 不改聊天流式渲染、不动 Pi 代理与安全 gate（HMAC 人工门）。
- 不改会话列表 API 形状（`/api/chat/sessions` 不变）。
- 反目标：不允许历史回放出现「无用户消息开头的工具组」；不允许为对齐轮次而无限回退（设硬上限）。
- 不做前端虚拟滚动或大列表性能优化（现有 10 条收起 + 展开模式不变）。

## 约束

- 无框架无构建：原生 ES module 前端，改动限于 `src/web/static/`。
- 分页语义改动在 `src/web/history.ts`，端点透传在 `src/web/server.ts`。
- 测试补在 `test/web-server.test.mjs`（既有 messages 分页用例处扩展）。
- 验证范围（用户指定）：只跑受影响测试 `node --test test/web-server.test.mjs` + `npm run typecheck`，不跑全套测试集。
- 仓库品牌约束照旧（不得出现其他 Agent 框架品牌名）。
- 改动落在本地 main 工作区，git 提交/推送由用户决定。

## 方案（选定：后端轮次对齐分页 + 前端高亮/空态修正）

### 1. 轮次对齐分页（后端）

`readChatEvents` 增加可选 `minTurns` 参数；`GET /api/chat/sessions/:id/messages` 透传 `minTurns` query（钳制 0–50，默认 0 = 现行行为）。

对齐算法（`beforeId` 过滤后的事件升序排列）：

1. 先按 `limit` 取末尾基准窗口；
2. 页首若不是 user 事件，回退到最近的 user 事件（把被截断轮次的开头补进来）；
3. 统计页内 user 事件数，不足 `minTurns` 则继续回退到更早的 user 事件，直到满足或到文件头；
4. 硬上限：回退最多到末 500 条事件处（极端长轮次防御，上限优先于 minTurns 保证）；
5. `hasMore = 页首之前还有事件`；`nextCursor = 页首事件 seq`（页首是 user 事件时，上一页自然结束于上一个完整轮次，无缝）。

前端调用：`openChat` 传 `limit=50&minTurns=3`；`load-earlier` 传 `limit=50&minTurns=2&beforeId=cursor`。渲染逻辑不变（渲染器本就按 user 事件重置轮次工具组）。

替代方案（已否）：前端拉大窗口自行裁剪——hasMore/游标正确性要前端自己推，两个页面入口各维护一套逻辑，不如后端一处收敛；且未来其他客户端同样受益。

### 2. 历史栏高亮（前端）

- `renderSessionList`：`chatId === state.chatId` 的行加 `.active` 类。
- 新增 `syncSessionActive()`：遍历现有行 toggle `.active`（不重拉列表），在 `openChat`、`resetToNewChat`、新会话首帧拿到 chatId 时调用；`loadSessions` 重渲染时由 `renderSessionList` 自然带上。
- CSS：`.session.active { background: var(--accent-soft); box-shadow: inset 2px 0 0 var(--accent); }`，`.session.active .session-title { font-weight: 600; }`（inset 阴影避免布局位移）。

### 3. 新建会话显示品牌（前端，修现存 bug）

- `resetToNewChat` 去掉 `printTimeLine(...)`（时间行把 `#empty-state` 挤掉），改为直接 `updateEmptyState()` → 图标 + 愿景 + 提示正常显示。
- `openChat` 改为先拉消息再决定是否打时间行：有事件才打印（空会话同样显示 empty-state）。

## 交给实现者的细节

- `minTurns` 计数只统计 `kind === 'user'` 事件；对齐/回退均以 user 事件为锚。
- 测试用例：轮次对齐（页首非 user 时回退）、minTurns 不足时扩展、不足 minTurns 的短会话返回全部、hasMore/nextCursor 重算、无 user 事件文件（全 system）返回全部、`minTurns` 未传时行为与现状一致。
- `renderSessionList` 高亮判断与 `syncSessionActive` 用同一 `state.chatId`，删除当前会话（`confirmDeleteChat` → `resetToNewChat`）后高亮自然清除。

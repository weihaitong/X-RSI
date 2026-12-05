# DreamGrad 运行恢复入口 + 结论原窗口呈现（设计）

## 意图与背景

情境操作卡片（批准/执行/报告）仅在 live 流式期间由工具结果触发（`runId=` 文本），且为前端瞬时 DOM 不落盘——刷新、重开会话即永久丢失；`ersi_plan` 失败时代理手工写草稿则卡片从未出现。2026-12-03 实况：run `20261203-163250-dsv41flash` 草稿有效但无任何入口可批准，用户被卡住。

目标：给一个**常驻恢复入口**，让「有草稿/有冻结计划」的 run 随时能回到批准/执行流程（复用现有浏览器 HMAC 人工门，安全底线不变）；并保证**执行过程与结论始终留在当前窗口的聊天流内**（2026-12-03 用户明确要求），不弹新标签页。

## 目标 / 非目标

- **做**：
  1. `GET /api/ops/pending` 只读接口：扫描 `experiments/`，只列未完结 run，按状态分类；
  2. 侧栏「运行」折叠块 + 待办徽标 + 操作按钮（查看并批准 / 执行 / 续跑）；
  3. `jobCard` 终态（completed/failed）自动内嵌结论：SUMMARY.md 内联渲染在卡片内；
  4. `reportCard`（聊天意图报告）由 `window.open` 新标签改为同窗口内联渲染；
  5. choices 选项卡：点选后自动聚焦「提交」+ 状态行文案；流式期间禁用提交，消除静默无效窗口。
- **不做**：不改 HMAC gate / approve 内容绑定；不加新流程（续跑复用现有 `startJobOp('resume')`）；不做历史重放重渲染卡片（被侧栏入口取代）；不加 Playwright。

## 约束

- 安全底线不变：批准/执行仍必须浏览器 HMAC 人工门 + 内容绑定（`/api/ops/gate` → `/api/ops/approve` 照旧）；`pending` 接口只读、无 gate 需求、不泄露凭据。
- 不动 llm-rsi 代码与远端路径硬约束。
- 新接口在 `test/web-server.test.mjs` 加用例；前端无测试基建（chat.js 为无框架 DOM 代码），浏览器手验；240/240 保持全绿 + tsc。

## 方案取舍（Approaches）

- **A 侧栏「运行」块（选中）**：常驻、可预期、任何会话都可见；代价 = 对「无固定操作按钮」决策的修订——但它是导航/恢复入口，批准动作本身仍走对话卡/弹窗 gate，安全语义不变。
- B 开会话时注入卡片到聊天流：保持纯对话流哲学，但「待办卡片出现在哪个会话」难以解释（run 归属会话 vs 当前打开的会话），不可预期 → 弃。
- C 顶部工具条按钮 + 弹窗列表：最显眼，但更直接地踩「无固定按钮」线，且用完即关，下次还要再点开 → 弃。

## 设计要点

1. **`GET /api/ops/pending`**：扫描 `experimentsDir`，分类：
   - `draft`：有 `candidates.draft.json`、无 `plan.json` → 待批准；
   - `frozen`：有 `plan.json`、无 `state.json`（或 phase ∈ planned/approved）→ 待执行；
   - `active`：phase ∈ running/paused → 执行中/暂停（paused 给「续跑」）；
   - terminal（completed/failed）不列。
   返回 `{ runId, kind, target, mode?, phase?, candidateIds?, updatedAt }`；mtime 倒序。
2. **侧栏**：`历史` details 下加 `<details id="runs">运行</details>`，summary 带待办徽标；每行 = runId（可点击弹窗看草稿/计划）+ 徽章（待批准/待执行/执行中/已暂停）+ 按钮（`查看并批准` → 现有 `openDraftModal`；`执行` → 现有 `startJobOp('run')`；`续跑` → 现有 `startJobOp('resume')`）。刷新时机：页面加载、开会话、每轮结束、任一 ops 操作完成后。
3. **执行过程留在原窗口**：`startJobOp` 已把「已发起」气泡 + `jobCard`（SSE 进度）追加进当前时间线——从侧栏点执行同样落在当前可见窗口，不改。
4. **结论留在原窗口**：`jobCard` 收到 terminal phase（completed/failed）时，fetch `/api/artifacts/<runId>/SUMMARY.md`，用 marked + DOMPurify 内联渲染进卡片（`<details>` 折叠，默认展开）；failed 或无 SUMMARY 时显示终态行 + 日志尾；卡内保留小字「新标签页打开」备用链接（secondary，不主动弹窗）。
5. **reportCard 同步改造**：聊天意图出的报告同样内联渲染（原 `window.open` 改为同窗口 details 渲染），体验一致。
6. **choices 选项卡**：点选项 → 选中 + `submit.focus()` + 卡片底部状态行「已选 n 项 · 点『提交』发送回答」；`state.streaming === true` 时点提交不静默 return，而是状态行提示「回复生成中，请稍后提交」（不用 disabled：卡片在 done 前最后一次渲染，disabled 会永久残留无法解除）。

## 留给实现者

- pending 接口排序、badge 文案、CSS 细节（沿用现有主题变量，白色简约风格）。
- SUMMARY 缺失/为空时的兜底文案与终态展示。
- 侧栏「运行」块展开状态偏好并入现有 `loadSidebarPrefs`。
- 徽标计数只统计 draft+frozen（真正需要人工动作的），active 只展示不计数。

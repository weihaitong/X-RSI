# 设计：DreamGrad 输入框增强（@ 引用仓库文件 + / 快捷命令）

日期：2026-12-04

## 意图与动机

让聊天输入框支持 Claude Code 类输入体验：`@` 引用仓库文件、`/` 快捷命令。用户在会话中能快速指认文件、触发常用动作，减少手打路径与重复指令。

用户已确认：`@` 走「只插路径」方案——不注入文件内容，Agent 靠自身 read 工具读取（方案 A）。

## 目标 / 非目标 / 反目标

- 目标：
  1. 输入 `@` 弹出文件候选面板（↑↓ 选择、Enter/Tab 选定、Esc 关闭）；选定的文件以反引号包路径的纯文本进输入框（chip 视觉推迟，2026-12-04 经用户批准的简化——textarea 换 contenteditable 会危及 Enter/Shift+Enter 语义），发送时序列化为纯文本路径；llm-rsi 条目带 `../llm-rsi/` 前缀（Agent cwd 是 E-RSI 根）。
  2. 输入 `/` 弹出命令菜单，第一批四条：`/status`（调现有 pending 接口显示）、`/new`（新对话）、`/resume <runId>`（菜单选填模板，或直输 `/resume <runId>` 发送时转成「继续执行」意图流，走现有浏览器 gate）、`/help`。
  3. 候选面板打开时 Enter 先选文件不发送；面板关闭后 Enter 发送照旧（Shift+Enter 换行不动）。
- 非目标：不注入文件内容进模型上下文；不做静态文件索引；不改动 Enter/Shift+Enter 现有语义；不新增对话流协议。
- 反目标：list 端点可读任意路径（路径逃逸）；面板打开时误触发发送。

## 约束

- 浏览器无法枚举服务器文件，候选需要只读 list 端点；候选范围 = llm-rsi + E-RSI 两个仓库。
- 沿用现有 chat.js 弹层模式（session-menu 绝对定位 + 外部点击关闭）与 `el`/`api` 助手。
- `@` 引用的是本地仓库路径（DreamGrad 与两个仓库同机），远端 `/mnt/data/XRSI` 不纳入候选。

## 方案对比

| 方案 | 做法 | 取舍 |
|------|------|------|
| **A（选定）** | 只读 `GET /api/fs?q=` 端点 + 前端候选面板 + 路径 chip | 候选实时；不含文件内容；改动最小 |
| B | 启动时生成静态文件索引 | llm-rsi 是活仓库（experiments 持续变化），索引会过期 |
| C | `@` 后手输路径、无候选 | 等于没有「引用仓库文件」体验 |

## 改动点

1. **server.ts**：`GET /api/fs?q=` 只读端点——在 llm-rsi + E-RSI 两个仓库内按路径前缀/子串匹配，排除 node_modules/.git 等目录，最多 50 条，返回 `[{ repo, path }]`。
2. **index.html / chat.css**：候选面板容器，复用 session-menu 样式族（绝对定位、跟随输入框）。
3. **chat.js**：
   - 输入框 keydown/input 分支：`@` 触发文件候选面板；`/` 触发命令菜单；面板打开时 Enter/Tab 选定、Esc 关闭、外部点击关闭。
   - chip 渲染与发送序列化（反引号包路径，Agent 自行 read）。
   - 四条命令：`/status` 调 `GET /api/ops/pending` 展示；`/new` 复用现有新建会话；`/resume <runId>` 填模板文本走现有 gate；`/help` 显示说明。
4. **测试**：web-server（/api/fs 过滤/上限/路径逃逸拒绝）、web-static（面板打开 Enter 不发送、chip 序列化、四条命令行为）。

## 留给实现者的自决项

- 匹配策略（前缀优先 + 子串兜底）与忽略目录清单。
- chip 的删除交互（退格整删 vs 当作普通文本编辑）。
- `/resume` 模板措辞与 `/help` 文案。

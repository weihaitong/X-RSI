# 会话行下拉菜单（编辑标题 / 删除会话）— 短设计

日期：2026-12-02 · 分支：feat/web-console · 状态：已批准（用户确认）

## 意图与目标

侧栏「历史」列表的每个会话目前是纯点击行，无法重命名或删除。给每行加 `⋯` 下拉菜单：
**编辑标题**、**删除会话**（菜单内二次确认）。参照外部工作台会话行菜单的交互模式
（`⋯` 按钮 → 定位弹出菜单 → prompt 改名 / 菜单内确认删除）。

**非目标**：归档/恢复（要改 ChatMeta 数据模型与列表分组，v1 不做，用户已认可）；
批量操作；拖拽排序。

**反目标**：不动聊天流、不动 gate/ops 安全边界；删除不可绕过 CSRF/Origin 校验。

## 约束

- 变更端点必须走 `requireMutationGuard`（Origin + CSRF 头）。
- 全仓库命名守卫：不得出现外部参照项目的品牌名（本仓库任何文件都不写）。
- 前端无框架无构建，原生 ES module；列表渲染目前在 chat.js 里重复两处，先合并。

## 方案（唯一一条路）

现状后端 `touchChat` 已支持改 title，但无删除能力；参照外部工作台的交互模式即可，无第二方案。

**后端**

- `history.ts` 新增：
  - `renameChat(stateRoot, user, chatId, title)`：index 中找不到 → 404；只改 title，
    **不 bump updatedAt**（保持列表顺序稳定，重命名不应把会话顶到最前）。
  - `deleteChat(stateRoot, user, chatId)`：从 index 移除 + 删除
    `<状态根>/web/chats/<user>/<chatId>.jsonl`（ENOENT 忽略）+ 清 seqCache 条目。
- `server.ts` 新增两个路由（均 `requireMutationGuard`，chatId 沿用现有正则）：
  - `POST /api/chat/sessions/:chatId/rename`，body `{title}`：trim 非空且 ≤40 字，
    否则 400。
  - `DELETE /api/chat/sessions/:chatId`（前端带空 `{}` body 以触发 CSRF 头）。

**前端**

- chat.js：会话列表渲染抽成单一 `renderSessionList(list)`（loadSessions 与展开更多共用）；
  每行加 `⋯` 按钮（hover 显现，不抢行点击）。
- 共享 popover 菜单（index.html 里一个 `#session-menu` div，定位到按钮 rect、
  视口夹紧）：外点/Escape/滚动关闭（参照模式）。
  - 编辑标题：`window.prompt` → POST rename → 刷新列表。
  - 删除会话：菜单内切换为确认态「确定删除这个会话？/删除/取消」→ DELETE → 刷新列表；
    若删的是当前打开会话 → 重置为新对话空态；当前流式中的会话删除项禁用
    （防 JSONL 被删后事件续写产生孤儿文件）。
- chat.css：菜单项、确认态、hover 显现样式（白色简约主题，DreamGrad 品牌）。

## 测试

web-server.test.mjs 补：rename 正例（index 更新、顺序不变）、404、非法 chatId 400、
无 CSRF 403、空/超长 title 400；delete 正例（index 移除 + JSONL 消失）、404、无 CSRF 403；
web-static 侧确认 chat.js 解析守卫仍过。全量测试 + tsc 通过后提交 feat/web-console。

## 留给实现者的自由

菜单样式细节、popover 定位常数、确认态文案微调——按现有白色主题与中文文案习惯自定。

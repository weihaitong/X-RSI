# 设计：DreamGrad 聊天暂停（方案 A：暂停 = 中止本轮）

日期：2026-12-03

## 意图与动机

用户在会话（轮次）进行中能够主动暂停：中断 agent 当前这一轮，保留已产出的部分内容与全部会话上下文，随后可发新消息（如「继续」）让 agent 接着干。

动机：12:02 生产事件暴露的真实需求——用户想干预进行中的会话，此前只能被动排队（followUp）或撞上 SDK 报错。

## 目标 / 非目标 / 反目标

- 目标：
  1. 流式期间发送按钮切换为暂停按钮；点击即中止本轮。
  2. 已流出的部分输出（文本/工具步骤）保留在时间线。
  3. UI 可见「已暂停」状态：system 提示 + 收尾标签「已暂停 · 用时 X」。
  4. 暂停后会话立即空闲，可正常发新消息。
- 非目标：不做前端冻结渲染（方案 B）；不做会话级禁发开关；不做原轮续传。
- 反目标：暂停后 agent 仍在后台盲跑（这正是否决方案 B 的原因）；暂停破坏历史 JSONL 回放一致性。

## 约束

- Pi SDK 只有 `abort(): Promise<void>`（中止当前操作并等待 agent 空闲），无 pause/resume。
- abort 后 SDK 照常发出 `agent_settled`，沿用现有 done 事件收流，无新增流协议。
- 前端在流式期间锁定输入（chat.js 现有 `state.streaming` 机制），暂停按钮复用同一状态位。

## 方案对比

| 方案 | 做法 | 取舍 |
|------|------|------|
| **A（选定）** | 暂停 = `abort()` 中止本轮 | 与 SDK 能力匹配；上下文保留；部分输出可看 |
| B | 前端冻结渲染，后台继续跑 | 实现简单但 agent 盲跑消耗 token/执行命令，违背暂停本意 |
| C | 会话级禁发门禁 | 范围不符（管的是"新消息"，不是"进行中的本轮"） |

## 改动点

1. **pi-hub.ts**
   - `PiSessionLike` 增加 `abort(): Promise<void>`。
   - `PiHub` 增加 `pauseChat(chatId)`：置 `st.pausedThisTurn = true` → 调 `session.abort()` → enqueue system note「本轮已暂停，可输入新消息继续。」。
   - done 事件（agent_settled 投影）携带 `paused: st.pausedThisTurn`，下一次 `prompt()` 时清空。
2. **server.ts**：`POST /api/chat/pause`，body `{ chatId }`，调 `hub.pauseChat`；无会话/空闲 → 200 幂等返回 `{ paused: false }`。
3. **chat.js**：流式期间发送按钮替换为暂停按钮（⏸），点击 POST pause；`finishTurn` 按 `payload.paused` 渲染「已暂停 · 用时 X」，否则维持「本轮结束 · 用时 X」。
4. **index.html / chat.css**：暂停按钮沿用现有 celadon 主色与圆形发送钮形态。
5. **测试**：web-pi-hub（abort 被调、note 事件、done.paused 标志）、web-server（pause 端点）、web-static（按钮替换 + 两种收尾标签）。

## 留给实现者的自决项

- 按钮切换的过渡动画与图标细节（⏸ 或 ■）。
- 暂停请求与 settle 的竞态（按钮点击瞬间轮次刚好结束）：幂等处理即可，`{ paused: false }` 不报错。
- 历史回放时 `paused` 标志随 done 事件重放，标签自然一致，无需额外处理。

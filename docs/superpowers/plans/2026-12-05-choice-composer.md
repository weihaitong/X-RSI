# 选项卡选择放入输入框实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** choices 选项卡的选择不再自动发送，改为把答案文本预填进底部输入框（可编辑、可改选），由用户确认后发送。

**Architecture:** 答案组装抽纯函数 `composeAnswer` 进 card-state.js（Node 可测）；chat.js 的 buildChoiceCard 单选/提交路径统一走 `putIntoComposer`（写输入框+聚焦+光标置尾）；移除 submit.click()、流式拦截与 submitted 语义。

**Tech Stack:** 原生 ES module（无框架无构建）、node:test、静态标记断言（既有模式）。

**Spec:** `docs/superpowers/specs/2026-12-05-choice-composer-design.md`

## Global Constraints

- 从 main 切新分支 `feat/choice-composer` 实现；提交只含本任务文件；不 push（收尾走 finishing 菜单）。
- `npm test`（node --test 全量）与 `npm run typecheck` 全绿才算完成。
- 文案：状态行「已放入输入框 · 可继续改选」；多选选中提示「已选 N 项 · 点「提交」放入输入框」；自定义输入提示「将放入输入框 · 点「提交」」。
- 不改 choices 围栏协议、卡片结构、持久化、captureChoicesState/renderChoices 恢复逻辑。

## Review Focus

1. **自定义回答提交**：输入了自定义文本后点「提交」→ 自定义文本入框（非选中项）——pin：Task 1 的 composeAnswer「自定义优先」断言。
2. **覆盖改选**：已放框后再点另一选项 → 输入框被替换——pin：Task 1 的静态断言（putIntoComposer 覆盖写 `$('#input').value = `）+ 手动核验清单。
3. **流式中放框**：流式进行中允许放框且不报错——pin：Task 1 静态断言不含「回复生成中」。
4. **空提交**：多选未选且无自定义点「提交」→ 不动作不发送——pin：Task 1 的 composeAnswer 空串断言 + 提交分支 `if (!answer) return` 标记。
5. **不回归发送流**：发送按钮/回车发送路径不受影响——pin：Task 1 静态断言 chat.js 仍含 `void send()` 于发送按钮处（发送按钮 click 处理器不变）。

---

### Task 1: 选项卡选择放入输入框

**Files:**
- Modify: `src/web/static/card-state.js`（增 `composeAnswer`）
- Modify: `src/web/static/chat.js`（buildChoiceCard 交互重做）
- Modify: `src/web/static/chat.css`（删 `[data-submitted="1"]` 规则）
- Test: `test/web-card-state.test.mjs`、`test/web-static.test.mjs`

**Interfaces:**
- Consumes: 无
- Produces: `composeAnswer(options: {id,label}[], selectedIds: string[], custom: string): string`（自定义非空优先；否则选中 label「、」join；全空 ''）

- [ ] **Step 1: 写失败测试（web-card-state.test.mjs）**

```js
test('composeAnswer: 自定义优先、多选 join、单选 label、空输入为空串', () => {
  const options = [{ id: '1', label: 'A' }, { id: '2', label: 'B' }];
  assert.equal(composeAnswer(options, ['1', '2'], ''), 'A、B');
  assert.equal(composeAnswer(options, ['2'], ''), 'B');
  assert.equal(composeAnswer(options, [], ' 我自己来 '), '我自己来', 'custom trim');
  assert.equal(composeAnswer(options, ['1'], '我自己来'), '我自己来', 'custom 优先');
  assert.equal(composeAnswer(options, [], ''), '');
});
```

- [ ] **Step 2: 写失败测试（web-static.test.mjs，chat.js 文本断言）**

```js
test('choices 卡片: 选择放入输入框而非立即发送', () => {
  const js = readFileSync(join(staticDir, 'chat.js'), 'utf8');
  assert.ok(!js.includes('submit.click()'), '单选不再点击即提交');
  assert.ok(js.includes('已放入输入框'), '放框状态提示');
  assert.ok(js.includes('composeAnswer'), '答案组装纯函数接入');
  assert.ok(!js.includes('回复生成中'), '流式拦截移除');
  assert.ok(!js.includes("card.dataset.submitted"), 'submitted 语义移除');
  const css = readFileSync(join(staticDir, 'chat.css'), 'utf8');
  assert.ok(!css.includes('data-submitted'), 'submitted 样式移除');
});
```

- [ ] **Step 3: 运行确认失败**

Run: `node --test test/web-card-state.test.mjs test/web-static.test.mjs`
Expected: 新用例 FAIL（composeAnswer 未导出 / 标记缺失）

- [ ] **Step 4: 实现** — card-state.js 增 `composeAnswer`；chat.js buildChoiceCard：单选点击与「提交」统一 `putIntoComposer(composeAnswer(...))`（空答案 return）；`putIntoComposer(text)` 写 `#input` + focus + `setSelectionRange(caret, caret)` + `updateSendState()`；删 submit.click()/流式拦截/submitted 检查与置位；状态文案按 Global Constraints；chat.css 删 `[data-submitted="1"]` 规则

- [ ] **Step 5: 运行确认通过 + 全量**

Run: `node --test test/web-card-state.test.mjs test/web-static.test.mjs && npm test && npm run typecheck`
Expected: 全绿

- [ ] **Step 6: 提交**

```bash
git add src/web/static/card-state.js src/web/static/chat.js src/web/static/chat.css test/web-card-state.test.mjs test/web-static.test.mjs docs/superpowers/specs/2026-12-05-choice-composer-design.md docs/superpowers/plans/2026-12-05-choice-composer.md
git commit -m "feat(web): choices 选项卡选择放入输入框（预填可改选，不再自动发送）"
```

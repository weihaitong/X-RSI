// 输入候选面板纯函数：键盘决策、状态摘要、resume 拦截、文件引用路径。
// 从 chat.js 抽出的无 DOM 模块，Node 可直接单测（chat.js 本身是浏览器模块无法在 Node 导入）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { menuKeyAction, statusSummary, resumeCommandText, fileRefFor } from '../src/web/static/input-menu.js';

test('menuKeyAction: Enter/Tab select only when a selectable item exists', () => {
  const selectable = { items: [{ label: 'a.md', value: 'a.md' }, { label: 'b.md', value: 'b.md' }], active: 1 };
  assert.equal(menuKeyAction(selectable, 'Enter', false), 'select');
  assert.equal(menuKeyAction(selectable, 'Tab', false), 'select');
  assert.equal(menuKeyAction({ items: [], active: 0 }, 'Enter', false), null, 'no items → fall through to send');
  assert.equal(menuKeyAction({ items: [{ label: '无匹配文件', disabled: true }], active: 0 }, 'Enter', false), null, 'disabled item → fall through');
  assert.equal(menuKeyAction(selectable, 'Enter', true), null, 'Shift+Enter → newline, never select');
});

test('menuKeyAction: arrows move only with items, Escape closes, other keys pass through', () => {
  assert.equal(menuKeyAction({ items: [{ label: 'a' }], active: 0 }, 'ArrowDown', false), 'move-down');
  assert.equal(menuKeyAction({ items: [{ label: 'a' }], active: 0 }, 'ArrowUp', false), 'move-up');
  assert.equal(menuKeyAction({ items: [], active: 0 }, 'ArrowDown', false), null);
  assert.equal(menuKeyAction({ items: [], active: 0 }, 'Escape', false), 'close');
  assert.equal(menuKeyAction({ items: [], active: 0 }, 'x', false), null);
});

test('statusSummary: counts draft/frozen by kind, running/paused/failed by phase', () => {
  const runs = [
    { runId: 'a', kind: 'draft' },
    { runId: 'b', kind: 'draft' },
    { runId: 'c', kind: 'frozen' },
    { runId: 'd', kind: 'active', phase: 'running' },
    { runId: 'e', kind: 'active', phase: 'paused' },
    { runId: 'f', kind: 'active', phase: 'failed' },
  ];
  assert.equal(statusSummary(runs), '**运行状态**：草稿 2 · 已冻结 1 · 执行中 1 · 已暂停 1 · 已失败 1');
  assert.equal(statusSummary([]), '**运行状态**：草稿 0 · 已冻结 0 · 执行中 0 · 已暂停 0 · 已失败 0');
  assert.equal(statusSummary(null), '**运行状态**：草稿 0 · 已冻结 0 · 执行中 0 · 已暂停 0 · 已失败 0');
});

test('resumeCommandText: /resume <runId> transforms to 继续执行, others untouched', () => {
  assert.equal(resumeCommandText('/resume 20261201-081540'), '继续执行 20261201-081540');
  assert.equal(resumeCommandText('/resume'), null);
  assert.equal(resumeCommandText('继续执行 20261201-081540'), null);
});

test('fileRefFor: llm-rsi entries get ../llm-rsi prefix, ersi stays as-is', () => {
  assert.equal(fileRefFor({ repo: 'llm-rsi', path: 'scripts/pd/current/p_dep8.sh' }), '../llm-rsi/scripts/pd/current/p_dep8.sh');
  assert.equal(fileRefFor({ repo: 'ersi', path: 'package.json' }), 'package.json');
});

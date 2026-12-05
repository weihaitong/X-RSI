// card-state 纯函数（Node 可测）：ops 卡实时状态判定 + job 卡快照总计文案。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveOpsCardState, describeJobSnapshot, composeAnswer } from '../src/web/static/card-state.js';

test('resolveOpsCardState: draft/frozen/done/missing 判定', () => {
  assert.equal(resolveOpsCardState(true, 'running'), 'frozen', '已冻结未终态 → 执行');
  assert.equal(resolveOpsCardState(true, 'paused'), 'frozen');
  assert.equal(resolveOpsCardState(true, null), 'frozen', 'plan 存在但相位未知 → 按冻结处理');
  assert.equal(resolveOpsCardState(true, 'completed'), 'done', '已完成 → 不再给执行');
  assert.equal(resolveOpsCardState(true, 'failed'), 'done');
  assert.equal(resolveOpsCardState(false, null), 'draft', '无 plan → 草稿阶段（查看并批准）');
  assert.equal(resolveOpsCardState(null, null), 'missing', 'plan 查询失败 → 不渲染');
});

test('describeJobSnapshot: 共 N 轮 · M 步 · 用时 X；endedAt 缺失用 now', () => {
  const t = describeJobSnapshot({ rounds: 2, steps: 9, startedAt: '2026-12-04T00:00:00Z', endedAt: '2026-12-04T00:02:00Z' });
  assert.equal(t, '共 2 轮 · 9 步 · 用时 2分');
  const live = describeJobSnapshot({ rounds: 1, steps: 3, startedAt: new Date(Date.now() - 65000).toISOString() });
  assert.match(live, /^共 1 轮 · 3 步 · 用时 1分\d+秒$/);
});

test('composeAnswer: 自定义优先、多选 join、单选 label、空输入为空串', () => {
  const options = [{ id: '1', label: 'A' }, { id: '2', label: 'B' }];
  assert.equal(composeAnswer(options, ['1', '2'], ''), 'A、B');
  assert.equal(composeAnswer(options, ['2'], ''), 'B');
  assert.equal(composeAnswer(options, [], ' 我自己来 '), '我自己来', 'custom trim');
  assert.equal(composeAnswer(options, ['1'], '我自己来'), '我自己来', 'custom 优先');
  assert.equal(composeAnswer(options, [], ''), '');
});

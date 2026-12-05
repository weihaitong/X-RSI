// 卡渲染纯函数（无 DOM）：ops 卡实时状态判定 + job 卡快照总计文案。
// 从 chat.js 抽出以便 Node 单测（chat.js 是浏览器模块，无法在 Node 导入）。
import { formatDuration } from './fmt.js';

/** ops 卡重放状态判定：
 *  - planExists=false → 'draft'（尚未冻结 → 查看并批准）
 *  - planExists=true 且 phase 终态（completed/failed）→ 'done'（不再给执行）
 *  - planExists=true 其余 → 'frozen'（已冻结未终态 → 执行）
 *  - planExists=null（查询失败）→ 'missing'（不渲染）
 */
export function resolveOpsCardState(planExists, phase) {
  if (planExists === null) return 'missing';
  if (!planExists) return 'draft';
  if (phase === 'completed' || phase === 'failed') return 'done';
  return 'frozen';
}

/** choices 选项卡答案组装：自定义文本非空优先（trim）；否则选中项 label 以「、」join；全空返回 ''。 */
export function composeAnswer(options, selectedIds, custom) {
  const customText = String(custom ?? '').trim();
  if (customText) return customText;
  const labels = (selectedIds ?? [])
    .map((id) => options?.find((o) => String(o.id ?? o.label) === id)?.label ?? null)
    .filter((l) => typeof l === 'string' && l !== '');
  return labels.join('、');
}

/** job 卡总计文案：「共 N 轮 · M 步 · 用时 X」；endedAt 缺失时用当前时间（进行中快照）。 */
export function describeJobSnapshot({ rounds, steps, startedAt, endedAt }) {
  const startMs = startedAt ? Date.parse(startedAt) : NaN;
  const endMs = endedAt ? Date.parse(endedAt) : Date.now();
  const parts = [`共 ${rounds ?? 0} 轮`, `${steps ?? 0} 步`];
  if (Number.isFinite(startMs)) {
    const secs = Math.max(1, Math.round((endMs - startMs) / 1000));
    parts.push(`用时 ${formatDuration(secs)}`);
  }
  return parts.join(' · ');
}

// 轮次调度（纯函数）：候选队列 + 确认轮规则。
// WIN → 候选留队首，下一轮即确认轮；终确认（ACCEPT/STRONG_ACCEPT）→ 出队；
// ROLLBACK/MARGINAL → 出队，若正处待确认则先前胜场作废。

import type { Verdict } from './judge.ts';

export type Sched = {
  queue: string[];
  winsInARow: Record<string, number>;
  pendingConfirm: string | null;
};

export function schedule(s: Sched, lastCandidateId: string, verdict: Verdict): Sched {
  const winsInARow = { ...s.winsInARow };
  let pendingConfirm = s.pendingConfirm;

  if (verdict === 'WIN') {
    pendingConfirm = lastCandidateId;
    winsInARow[lastCandidateId] = 1;
    return { queue: [...s.queue], winsInARow, pendingConfirm };
  }

  const queue = s.queue.filter((id) => id !== lastCandidateId);
  if (verdict === 'ACCEPT' || verdict === 'STRONG_ACCEPT') {
    pendingConfirm = null;
  } else if (pendingConfirm === lastCandidateId) {
    pendingConfirm = null; // 确认轮败/噪声 → 先前胜场作废
  }
  winsInARow[lastCandidateId] = 0;
  return { queue, winsInARow, pendingConfirm };
}

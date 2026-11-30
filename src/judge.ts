// 判定引擎（纯函数）：llm-rsi M5 §3.2 规格的代码化。
// 规则顺序钉死：观测缺失 → 硬底线 → 回滚门槛 → 噪声带 → 采纳门槛 → WIN。
// 只做确定性判定，叙述由 Pi 写。

import type { JudgeThresholds } from './config.ts';

export type Side = 'prefill' | 'decode';

export type ArmMetrics = {
  successRate: number;
  has5xx: boolean;
  kvTransferFailures: number;
  preemptions: number;
  kvUsagePct: number;
  oom: boolean;
  prefillMsPer1k?: number;
  tpotMs?: number;
  throughputTps?: number;
  nonTargetSideDegradationPct?: number;
  missingFamilies: string[];
};

export type RawVerdict = 'ROLLBACK' | 'MARGINAL' | 'WIN';
export type Verdict = RawVerdict | 'ACCEPT' | 'STRONG_ACCEPT';

export type MetricDelta = { metric: string; baseline: number; candidate: number; pctChange: number };

export type ClassifyResult = { verdict: RawVerdict; rule: string; deltas: MetricDelta[] };

export class JudgeUnavailableError extends Error {}

/** 指标级判定：返回 ROLLBACK / MARGINAL / WIN（确认轮规则在 toFinalVerdict）。 */
export function classify(
  baseline: ArmMetrics,
  candidate: ArmMetrics,
  side: Side,
  thresholds: JudgeThresholds,
  engramClass = false,
): ClassifyResult {
  const missing = [...new Set([...baseline.missingFamilies, ...candidate.missingFamilies])];
  if (missing.length > 0) {
    throw new JudgeUnavailableError(`missingFamilies: ${missing.join(', ')}`);
  }

  const primaryMetric = side === 'prefill' ? 'prefillMsPer1k' : 'tpotMs';
  const b = baseline[primaryMetric];
  const c = candidate[primaryMetric];
  if (b === undefined || c === undefined) {
    throw new JudgeUnavailableError(`primary metric ${primaryMetric} missing on ${side} side`);
  }
  const deltas: MetricDelta[] = [{ metric: primaryMetric, baseline: b, candidate: c, pctChange: ((c - b) / b) * 100 }];

  // 硬底线：任一不过 → ROLLBACK（优先级最高，先于噪声带与门槛）
  const hf = thresholds.hardFloor;
  if (candidate.successRate < hf.successRate) return { verdict: 'ROLLBACK', rule: 'hard-floor', deltas };
  if (candidate.has5xx) return { verdict: 'ROLLBACK', rule: 'hard-floor', deltas };
  if (candidate.kvTransferFailures > 0) return { verdict: 'ROLLBACK', rule: 'hard-floor', deltas };
  if (candidate.preemptions > 0) return { verdict: 'ROLLBACK', rule: 'hard-floor', deltas };
  if (candidate.kvUsagePct >= hf.kvUsageMax) return { verdict: 'ROLLBACK', rule: 'hard-floor', deltas };
  if (candidate.oom) return { verdict: 'ROLLBACK', rule: 'hard-floor', deltas };
  if ((candidate.nonTargetSideDegradationPct ?? 0) > hf.crossSideDegradationMaxPct) {
    return { verdict: 'ROLLBACK', rule: 'hard-floor', deltas };
  }

  const pct = deltas[0].pctChange;
  const improvePct = -pct; // 延迟类主指标：负变化 = 改善
  const rollbackPct = thresholds.rollbackPct[side];
  if (improvePct < -rollbackPct) return { verdict: 'ROLLBACK', rule: 'rollback-threshold', deltas };
  if (Math.abs(pct) <= thresholds.noisePct) return { verdict: 'MARGINAL', rule: 'noise-band', deltas };

  const adoptPct =
    side === 'prefill'
      ? engramClass
        ? thresholds.adopt.engramPct
        : thresholds.adopt.prefillPct
      : thresholds.adopt.decodePct;
  if (improvePct < adoptPct) return { verdict: 'MARGINAL', rule: 'below-adopt-above-noise', deltas };
  return { verdict: 'WIN', rule: 'adopt-threshold', deltas };
}

/** 指标级判定 + 确认轮规则 → 终态词表（ROLLBACK/MARGINAL/WIN/ACCEPT/STRONG_ACCEPT）。 */
export function toFinalVerdict(
  raw: RawVerdict,
  winsInARow: number,
  confirmRuns: number,
  improvePct: number,
  adoptPct: number,
): Verdict {
  if (raw !== 'WIN') return raw;
  if (winsInARow + 1 >= confirmRuns) {
    return improvePct >= 2 * adoptPct ? 'STRONG_ACCEPT' : 'ACCEPT';
  }
  return 'WIN'; // 待确认（报告渲染为 ACCEPT (1/2)）
}

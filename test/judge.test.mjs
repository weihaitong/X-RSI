import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, JudgeUnavailableError, toFinalVerdict } from '../src/judge.ts';
import { defaultThresholds } from '../src/config.ts';

const t = defaultThresholds();

function arm(over = {}) {
  return {
    successRate: 1,
    has5xx: false,
    kvTransferFailures: 0,
    preemptions: 0,
    kvUsagePct: 0.2,
    oom: false,
    missingFamilies: [],
    ...over,
  };
}

test('R1 prefill +32.9% → ROLLBACK (rollback-threshold)', () => {
  const r = classify(arm({ prefillMsPer1k: 259.65 }), arm({ prefillMsPer1k: 345.1 }), 'prefill', t);
  assert.equal(r.verdict, 'ROLLBACK');
  assert.equal(r.rule, 'rollback-threshold');
  assert.ok(r.deltas[0].pctChange > 32 && r.deltas[0].pctChange < 33);
});

test('R2a prefill -0.42% → MARGINAL (noise-band)', () => {
  const r = classify(arm({ prefillMsPer1k: 259.65 }), arm({ prefillMsPer1k: 258.56 }), 'prefill', t);
  assert.equal(r.verdict, 'MARGINAL');
  assert.equal(r.rule, 'noise-band');
});

test('R2b decode tpot +0.26% → MARGINAL (noise-band)', () => {
  const r = classify(arm({ tpotMs: 25.0 }), arm({ tpotMs: 25.065 }), 'decode', t);
  assert.equal(r.verdict, 'MARGINAL');
  assert.equal(r.rule, 'noise-band');
});

test('gap +3.2% prefill non-engram → MARGINAL (below-adopt-above-noise)', () => {
  const r = classify(arm({ prefillMsPer1k: 259.65 }), arm({ prefillMsPer1k: 251.34 }), 'prefill', t);
  assert.equal(r.verdict, 'MARGINAL');
  assert.equal(r.rule, 'below-adopt-above-noise');
});

test('engram class: +3.5% prefill → WIN (engram adopt 3%)', () => {
  const r = classify(arm({ prefillMsPer1k: 259.65 }), arm({ prefillMsPer1k: 250.56 }), 'prefill', t, true);
  assert.equal(r.verdict, 'WIN');
  assert.equal(r.rule, 'adopt-threshold');
});

test('non-engram +3.5% prefill → MARGINAL', () => {
  const r = classify(arm({ prefillMsPer1k: 259.65 }), arm({ prefillMsPer1k: 250.56 }), 'prefill', t);
  assert.equal(r.verdict, 'MARGINAL');
});

test('R3a -17.88% → WIN; final verdicts', () => {
  const r = classify(arm({ prefillMsPer1k: 259.65 }), arm({ prefillMsPer1k: 213.21 }), 'prefill', t);
  assert.equal(r.verdict, 'WIN');
  assert.equal(r.rule, 'adopt-threshold');
  assert.equal(toFinalVerdict('WIN', 1, 2, 17.88, 4), 'STRONG_ACCEPT');
  assert.equal(toFinalVerdict('WIN', 0, 2, 17.88, 4), 'WIN');
  assert.equal(toFinalVerdict('WIN', 1, 2, 5.0, 4), 'ACCEPT');
  assert.equal(toFinalVerdict('ROLLBACK', 0, 2, 0, 4), 'ROLLBACK');
  assert.equal(toFinalVerdict('MARGINAL', 0, 2, 0, 4), 'MARGINAL');
});

test('hard floor: successRate 0.97 + big improvement → ROLLBACK', () => {
  const r = classify(arm({ prefillMsPer1k: 259.65 }), arm({ prefillMsPer1k: 213.21, successRate: 0.97 }), 'prefill', t);
  assert.equal(r.verdict, 'ROLLBACK');
  assert.equal(r.rule, 'hard-floor');
});

test('hard floor: kvUsage 0.9 → ROLLBACK', () => {
  const r = classify(arm({ prefillMsPer1k: 259.65 }), arm({ prefillMsPer1k: 213.21, kvUsagePct: 0.9 }), 'prefill', t);
  assert.equal(r.verdict, 'ROLLBACK');
});

test('hard floor: crossSide +6% → ROLLBACK', () => {
  const r = classify(arm({ prefillMsPer1k: 259.65 }), arm({ prefillMsPer1k: 213.21, nonTargetSideDegradationPct: 6 }), 'prefill', t);
  assert.equal(r.verdict, 'ROLLBACK');
});

test('hard floor: preemptions 1 → ROLLBACK', () => {
  const r = classify(arm({ prefillMsPer1k: 259.65 }), arm({ prefillMsPer1k: 213.21, preemptions: 1 }), 'prefill', t);
  assert.equal(r.verdict, 'ROLLBACK');
});

test('missingFamilies non-empty → throws JudgeUnavailableError', () => {
  assert.throws(
    () => classify(arm({ prefillMsPer1k: 259.65 }), arm({ prefillMsPer1k: 213.21, missingFamilies: ['x'] }), 'prefill', t),
    JudgeUnavailableError,
  );
});

test('missing primary metric → throws JudgeUnavailableError', () => {
  assert.throws(() => classify(arm({}), arm({}), 'prefill', t), JudgeUnavailableError);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approvePlan, buildPlan, parseYamlLists, planDigest, validateCandidate } from '../src/plan.ts';

const yamlFixture = `
# 模拟 llm-rsi config/targets 的三区段 + bundle 登记
tunable:
  - --max-num-batched-tokens # 注释
  - --speculative-config
  - --max-num-seqs # 现 256
forbidden:
  - --tensor-parallel-size # 重建切分
  - --quantization
verified_bad:
  - --enable-chunked-prefill # ✗ 96% 失败
  - '--speculative-config:num_speculative_tokens=3' # ✗ 无正收益窗口
  - 'prefill:--max-num-batched-tokens=16384' # ✗ 显著劣化
verified_good_refs:
  - --max-model-len: 262144
  - prefill_deepep_ht_trio: '--all2all-backend deepep_high_throughput ...'
`;

const lists = parseYamlLists(yamlFixture);
const profile = { name: 'dsv41flash', llmRsiYaml: 'config/targets/dsv41flash.yaml', isolated: true };

function cand(over = {}) {
  return { id: 'c1', delta: '--max-num-seqs=224', kind: 'single', pod: 'prefill', engramClass: false, expected: 'neutral', rationale: 'test', ...over };
}

test('parseYamlLists extracts the three sections and bundles', () => {
  assert.deepEqual(lists.tunable, ['--max-num-batched-tokens', '--speculative-config', '--max-num-seqs']);
  assert.deepEqual(lists.forbidden, ['--tensor-parallel-size', '--quantization']);
  assert.deepEqual(lists.verifiedBad, [
    '--enable-chunked-prefill',
    '--speculative-config:num_speculative_tokens=3',
    'prefill:--max-num-batched-tokens=16384',
  ]);
  assert.deepEqual(lists.bundles, ['prefill_deepep_ht_trio']);
});

test('verified_bad literal rejected (pod-prefixed delta)', () => {
  const issues = validateCandidate(cand({ delta: 'prefill:--max-num-batched-tokens=16384' }), profile, lists);
  assert.deepEqual(issues.map((i) => i.kind), ['verified_bad']);
});

test('verified_bad rejected via pod prefix matching', () => {
  const issues = validateCandidate(cand({ delta: '--max-num-batched-tokens=16384', pod: 'prefill' }), profile, lists);
  assert.deepEqual(issues.map((i) => i.kind), ['verified_bad']);
});

test('forbidden rejected', () => {
  const issues = validateCandidate(cand({ delta: '--tensor-parallel-size=4' }), profile, lists);
  assert.deepEqual(issues.map((i) => i.kind), ['forbidden']);
});

test('multi-var delta rejected', () => {
  const issues = validateCandidate(cand({ delta: '--a=1 --b=2' }), profile, lists);
  assert.deepEqual(issues.map((i) => i.kind), ['multi_var']);
});

test('unknown bundle rejected', () => {
  const issues = validateCandidate(cand({ kind: 'bundle', delta: 'nonexistent-bundle' }), profile, lists);
  assert.deepEqual(issues.map((i) => i.kind), ['unknown_bundle']);
});

test('registered bundle allowed', () => {
  assert.deepEqual(validateCandidate(cand({ kind: 'bundle', delta: 'prefill_deepep_ht_trio' }), profile, lists), []);
});

test('registered bundle allowed with bundle: prefix', () => {
  assert.deepEqual(validateCandidate(cand({ kind: 'bundle', delta: 'bundle:prefill_deepep_ht_trio' }), profile, lists), []);
});

test('unknown bundle with prefix rejected', () => {
  const issues = validateCandidate(cand({ kind: 'bundle', delta: 'bundle:nonexistent-bundle' }), profile, lists);
  assert.deepEqual(issues.map((i) => i.kind), ['unknown_bundle']);
});

test('subkey delta allowed', () => {
  assert.deepEqual(validateCandidate(cand({ delta: '--speculative-config:num_speculative_tokens=5' }), profile, lists), []);
});

test('not_tunable rejected', () => {
  const issues = validateCandidate(cand({ delta: '--some-unknown-flag=1' }), profile, lists);
  assert.deepEqual(issues.map((i) => i.kind), ['not_tunable']);
});

test('digest covers all three parts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ersi-plan-'));
  const w1 = join(dir, 'w1.json');
  const w2 = join(dir, 'w2.json');
  writeFileSync(w1, '{"workload":"a"}');
  writeFileSync(w2, '{"workload":"b"}');
  const base = { runId: 'r1', target: 'dsv41flash', profile, yamlSha256: 'y1', candidates: [cand()], maxRounds: 3, workloadPath: w1 };
  const p = await buildPlan(base);
  const d1 = planDigest(p);

  const p2 = await buildPlan({ ...base, candidates: [cand({ id: 'c2' })] });
  assert.notEqual(planDigest(p2), d1, 'candidates change alters digest');

  const p3 = await buildPlan({ ...base, yamlSha256: 'y2' });
  assert.notEqual(planDigest(p3), d1, 'yaml hash change alters digest');

  const p4 = await buildPlan({ ...base, workloadPath: w2 });
  assert.notEqual(planDigest(p4), d1, 'workload change alters digest');
});

test('plan freezes runtime profile fields (pods/benchMinutes/applyMinutes/llmRsiYaml)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ersi-plan-'));
  const w = join(dir, 'w.json');
  writeFileSync(w, '{}');
  const prof = { name: 'dsv41flash', llmRsiYaml: 'config/targets/dsv41flash.yaml', isolated: true, pods: { prefill: 'test_p', decode: 'test_d' }, benchMinutes: 40, applyMinutes: 25 };
  const base = { runId: 'r3', target: 'dsv41flash', profile: prof, yamlSha256: 'y1', candidates: [cand()], maxRounds: 1, workloadPath: w };
  const p = await buildPlan(base);
  assert.deepEqual(p.pods, { prefill: 'test_p', decode: 'test_d' });
  assert.equal(p.benchMinutes, 40);
  assert.equal(p.applyMinutes, 25);
  assert.equal(p.llmRsiYaml, 'config/targets/dsv41flash.yaml');
  assert.equal(p.metricsSource, 'terminal');
  const p2 = await buildPlan({ ...base, profile: { ...prof, benchMinutes: 41 } });
  assert.notEqual(planDigest(p2), planDigest(p), 'benchMinutes change alters digest');
  const p3 = await buildPlan({ ...base, profile: { ...prof, metricsSource: 'auto' } });
  assert.notEqual(planDigest(p3), planDigest(p), 'metricsSource change alters digest');
  assert.deepEqual(p.emulatorExtraArgs, []);
  const p4 = await buildPlan({ ...base, profile: { ...prof, emulatorExtraArgs: ['--multiplier', '1.55'] } });
  assert.deepEqual(p4.emulatorExtraArgs, ['--multiplier', '1.55']);
  assert.notEqual(planDigest(p4), planDigest(p), 'emulatorExtraArgs change alters digest');
  assert.equal(p.piModel, undefined);
  const p5 = await buildPlan({ ...base, profile: { ...prof, piModel: 'wizard-local/gpt-6-luna' } });
  assert.equal(p5.piModel, 'wizard-local/gpt-6-luna');
  assert.notEqual(planDigest(p5), planDigest(p), 'piModel change alters digest');
});

test('approvePlan writes plan.json + plan.digest', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ersi-plan-'));
  const w = join(dir, 'w.json');
  writeFileSync(w, '{}');
  const p = await buildPlan({ runId: 'r2', target: 'dsv41flash', profile, yamlSha256: 'y1', candidates: [cand()], maxRounds: 1, workloadPath: w });
  const runDir = join(dir, 'run');
  const { digest } = await approvePlan(runDir, p);
  assert.equal(digest, planDigest(p));
  assert.equal(readFileSync(join(runDir, 'plan.digest'), 'utf8').trim(), digest);
  assert.ok(JSON.parse(readFileSync(join(runDir, 'plan.json'), 'utf8')).candidates.length === 1);
});

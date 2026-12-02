// ops.ts 单元测试：CLI 命令核心提取后的直接调用面。
// 复用 cli.test.mjs 的 fake-llm-rsi 手法：ERSI_LLM_RSI 指向 fakeRoot，profile 来自真实 config/targets。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildPlan, approvePlan } from '../src/plan.ts';
import { sha256File } from '../src/config.ts';
import {
  OpsError,
  experimentsDir,
  runDirOf,
  readPlan,
  latestRunDir,
  opsPlan,
  opsApprove,
  opsStatus,
  opsReport,
  readDraft,
} from '../src/ops.ts';

const repoRoot = resolve(import.meta.dirname, '..');
const fakeRoot = resolve(import.meta.dirname, 'fixtures/fake-llm-rsi');

const savedEnv = { ...process.env };

function withFakeRoot() {
  process.env.ERSI_LLM_RSI = fakeRoot;
}

function restoreEnv() {
  process.env.ERSI_LLM_RSI = savedEnv.ERSI_LLM_RSI;
  delete process.env.ERSI_LLM_RSI;
}

test.afterEach(restoreEnv);

const candidate = { id: 'c1', delta: '--max-num-seqs=224', kind: 'single', pod: 'prefill', engramClass: false, expected: 'x', rationale: 't' };

/** 手工建 run（不经 opsPlan）：plan.json + plan.digest 就位，供 status/report/latest 测试。 */
async function manualRun(runId, { withState = false, state = null } = {}) {
  const runDir = join(fakeRoot, 'experiments', runId);
  mkdirSync(runDir, { recursive: true });
  const workload = join(runDir, 'workload.json');
  writeFileSync(workload, '{}');
  const profile = { name: 'dsv41flash', llmRsiYaml: 'config/targets/dsv41flash.yaml', isolated: true, window: { start: '00:00', end: '24:00' } };
  const plan = await buildPlan({
    runId, target: 'dsv41flash', profile,
    yamlSha256: await sha256File(join(fakeRoot, 'config/targets/dsv41flash.yaml')),
    candidates: [candidate], maxRounds: 1, workloadPath: workload,
  });
  await approvePlan(runDir, plan);
  if (withState) {
    writeFileSync(join(runDir, 'state.json'), JSON.stringify(state ?? { runId, phase: 'completed', round: 1, step: 'baseline', queue: [], winsInARow: {}, pendingConfirm: null, rounds: [], paused: null }));
  }
  return { runId, runDir };
}

test('experimentsDir / runDirOf / readPlan', async () => {
  withFakeRoot();
  assert.equal(experimentsDir(fakeRoot), join(fakeRoot, 'experiments'));
  const { runId } = await manualRun('20261202-010000-ops');
  const dir = runDirOf(fakeRoot, runId);
  assert.equal(dir, join(fakeRoot, 'experiments', runId));
  const plan = readPlan(fakeRoot, runId);
  assert.equal(plan.candidates[0].id, 'c1');
  assert.throws(() => runDirOf(fakeRoot, 'no-such-run'), (e) => e instanceof OpsError && e.code === 2);
});

test('opsPlan writes draft.json/draft.md and returns counts', async () => {
  withFakeRoot();
  const dir = mkdtempSync(join(tmpdir(), 'ersi-ops-plan-'));
  const cf = join(dir, 'candidates.json');
  writeFileSync(cf, JSON.stringify([candidate]));
  const wf = join(dir, 'workload.json');
  writeFileSync(wf, '{}');
  const res = await opsPlan({ target: 'dsv41flash', piMode: false, candidatesFile: cf, workload: wf, maxRounds: 3 });
  assert.ok(res.runId.endsWith('-dsv41flash'));
  assert.equal(res.accepted, 1);
  assert.equal(res.rejected, 0);
  assert.ok(existsSync(res.draftPath), 'draft.json written');
  assert.ok(existsSync(res.mdPath), 'draft.md written');
  const draft = JSON.parse(readFileSync(res.draftPath, 'utf8'));
  assert.equal(draft.candidates[0].id, 'c1');
  assert.equal(draft.workload, wf);
});

test('opsPlan rejects unknown target with OpsError 2', async () => {
  withFakeRoot();
  await assert.rejects(opsPlan({ target: 'nope', piMode: false, candidatesFile: '/tmp/never.json', maxRounds: 3 }), (e) => e instanceof OpsError && e.code === 2);
});

test('readDraft returns draft, md and keptIds', async () => {
  withFakeRoot();
  const dir = mkdtempSync(join(tmpdir(), 'ersi-ops-draft-'));
  const cf = join(dir, 'candidates.json');
  writeFileSync(cf, JSON.stringify([candidate]));
  const wf = join(dir, 'workload.json');
  writeFileSync(wf, '{}');
  const { runId } = await opsPlan({ target: 'dsv41flash', piMode: false, candidatesFile: cf, workload: wf, maxRounds: 3 });
  const d = readDraft(fakeRoot, runId);
  assert.equal(d.draft.target, 'dsv41flash');
  assert.deepEqual(d.keptIds, ['c1']);
  assert.ok(d.md.includes('✅ c1'));
});

test('opsApprove freezes plan with digest, mode and window', async () => {
  withFakeRoot();
  const dir = mkdtempSync(join(tmpdir(), 'ersi-ops-approve-'));
  const cf = join(dir, 'candidates.json');
  writeFileSync(cf, JSON.stringify([candidate]));
  const wf = join(dir, 'workload.json');
  writeFileSync(wf, '{}');
  const { runId } = await opsPlan({ target: 'dsv41flash', piMode: false, candidatesFile: cf, workload: wf, maxRounds: 2 });
  const res = await opsApprove({ runId, workload: wf });
  assert.ok(res.digest && res.digest.length > 0);
  assert.equal(res.mode, 'auto');
  assert.deepEqual(res.window, { start: '00:00', end: '24:00' });
  assert.deepEqual(res.candidates.map((c) => c.id), ['c1']);
  assert.ok(existsSync(join(fakeRoot, 'experiments', runId, 'plan.json')));
  assert.ok(existsSync(join(fakeRoot, 'experiments', runId, 'plan.digest')));
});

test('opsStatus(runId) returns state snapshot; unknown run throws OpsError 2', async () => {
  withFakeRoot();
  const rid = '20261202-020000-ops';
  await manualRun(rid, { withState: true, state: { runId: rid, phase: 'running', round: 2, step: 'apply', queue: ['c1'], winsInARow: {}, pendingConfirm: null, rounds: [], paused: null } });
  const s = await opsStatus(rid);
  assert.equal(s.phase, 'running');
  assert.equal(s.round, 2);
  assert.equal(s.step, 'apply');
  await assert.rejects(opsStatus('no-such-run'), (e) => e instanceof OpsError && e.code === 2);
});

test('opsStatus() without runId returns latest; null when none', async () => {
  withFakeRoot();
  // 独立的临时 fake root，避免 fixtures 历史 run 干扰
  const tmpFake = mkdtempSync(join(tmpdir(), 'ersi-ops-latest-'));
  mkdirSync(join(tmpFake, 'experiments'), { recursive: true });
  process.env.ERSI_LLM_RSI = tmpFake;
  const older = join(tmpFake, 'experiments', '20261130-000000-old');
  const newer = join(tmpFake, 'experiments', '20261130-010000-new');
  const noless = join(tmpFake, 'experiments', '20261130-020000-nostate');
  for (const d of [older, newer, noless]) mkdirSync(d, { recursive: true });
  writeFileSync(join(older, 'plan.json'), '{}');
  writeFileSync(join(newer, 'plan.json'), '{}');
  writeFileSync(join(noless, 'plan.json'), '{}');
  writeFileSync(join(older, 'state.json'), JSON.stringify({ runId: 'old', phase: 'completed' }));
  writeFileSync(join(newer, 'state.json'), JSON.stringify({ runId: 'new', phase: 'completed' }));
  // 控制 mtime：older 更新、newer 更旧 → latestRunDir 应选 older
  const t = new Date();
  utimesSync(older, t, t);
  utimesSync(newer, new Date(t.getTime() - 60_000), new Date(t.getTime() - 60_000));
  utimesSync(noless, new Date(t.getTime() - 120_000), new Date(t.getTime() - 120_000));
  assert.equal(await latestRunDir(tmpFake), older);
  const s = await opsStatus();
  assert.equal(s.runId, '20261130-000000-old');
  assert.equal(s.phase, 'completed');
  // 无 state.json 的根 → null
  const emptyFake = mkdtempSync(join(tmpdir(), 'ersi-ops-empty-'));
  mkdirSync(join(emptyFake, 'experiments'), { recursive: true });
  process.env.ERSI_LLM_RSI = emptyFake;
  assert.equal(await opsStatus(), null);
});

test('opsReport writes SUMMARY.md and pareto.html', async () => {
  withFakeRoot();
  const { runId, runDir } = await manualRun('20261202-030000-ops', { withState: true });
  const res = await opsReport(runId);
  assert.equal(res.summaryPath, join(runDir, 'SUMMARY.md'));
  assert.ok(existsSync(res.summaryPath));
  assert.ok(existsSync(res.paretoPath));
  assert.ok(readFileSync(res.summaryPath, 'utf8').length > 0);
});

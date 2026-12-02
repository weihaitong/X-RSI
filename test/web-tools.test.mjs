// 工具注册表 + draft 行级变换 + jail 读工具（根目录限制）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadProfile } from '../src/config.ts';
import { transformDraftRemove, transformDraftAdd, ersiToolRegistry } from '../src/web/tools.ts';

const repoRoot = resolve(import.meta.dirname, '..');
const fakeRoot = resolve(import.meta.dirname, 'fixtures/fake-llm-rsi');

const candidate = { id: 'c1', delta: '--max-num-seqs=224', kind: 'single', pod: 'prefill', engramClass: false, expected: 'x', rationale: 't' };

function profileAndYaml() {
  process.env.ERSI_LLM_RSI = fakeRoot;
  const profile = loadProfile('dsv41flash');
  const yamlText = readFileSync(join(fakeRoot, 'config/targets/dsv41flash.yaml'), 'utf8');
  return { profile, yamlText };
}

test('transformDraftRemove marks matched lines ❌, reports missing ids', () => {
  const md = '# 候选草稿\n\n- ✅ c1 --a（prefill）— t\n- ✅ c2 --b（prefill）— t\n- ❌ c3 已删除\n';
  const r = transformDraftRemove(md, ['c1', 'nope']);
  assert.ok(r.md.includes('- ❌ c1 --a'));
  assert.ok(r.md.includes('- ✅ c2 --b'), 'unmatched line untouched');
  assert.deepEqual(r.removed, ['c1']);
  assert.deepEqual(r.missing, ['nope']);
});

test('transformDraftAdd appends ✅ line for valid candidate; rejects invalid and duplicate', () => {
  const { profile, yamlText } = profileAndYaml();
  const md = '- ✅ c1 --max-num-seqs=224（prefill）— t\n';
  const ok = transformDraftAdd(md, { ...candidate, id: 'c2', delta: '--max-num-batched-tokens=8192' }, profile, yamlText);
  assert.equal(ok.error, undefined);
  assert.ok(ok.md.includes('- ✅ c2 --max-num-batched-tokens=8192（prefill）— t'));
  const dup = transformDraftAdd(md, candidate, profile, yamlText);
  assert.ok(dup.error && dup.error.includes('already'), 'duplicate id rejected');
  assert.equal(dup.md, md, 'duplicate leaves md unchanged');
  const bad = transformDraftAdd(md, { ...candidate, id: 'c9', delta: '--bogus=1' }, profile, yamlText);
  assert.ok(bad.error, 'invalid candidate rejected');
  assert.equal(bad.md, md);
});

test('ersi_wbterm: hostname precheck — match runs command, mismatch blocks, identity always visible', async () => {
  // 专用 fake wbterm：hostname 输出 FAKE_HOSTNAME，其余命令回显 ok 并记录
  const fake = mkdtempSync(join(tmpdir(), 'ersi-wbterm-'));
  mkdirSync(join(fake, 'bin'), { recursive: true });
  const { chmodSync } = await import('node:fs');
  writeFileSync(
    join(fake, 'bin', 'wbterm'),
    `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, JSON.stringify(args) + '\\n');
if (args[0] === 'exec' && args[1] === 'hostname') { console.log(process.env.FAKE_HOSTNAME ?? ''); process.exit(0); }
console.log(JSON.stringify({ ok: true }));
`,
  );
  chmodSync(join(fake, 'bin', 'wbterm'), 0o755);
  const logFile = join(fake, 'calls.log');
  process.env.ERSI_LLM_RSI = fake;
  process.env.FAKE_LOG = logFile;
  process.env.FAKE_HOSTNAME = 'test-pod-1';
  const stateRoot = mkdtempSync(join(tmpdir(), 'ersi-wbterm-state-'));
  const tools = ersiToolRegistry({ stateRoot });
  const wb = tools.find((t) => t.name === 'ersi_wbterm');
  // 1) 匹配：命令执行、pod 身份可见
  const ok = await wb.execute('t1', { command: 'echo hi', expectPod: 'test-pod-1' }, undefined, undefined, undefined);
  assert.ok(!ok.isError, JSON.stringify(ok.content));
  assert.ok(JSON.stringify(ok.content).includes('test-pod-1'), 'pod identity visible in result');
  // 2) 不匹配：阻断，真实命令不执行
  process.env.FAKE_HOSTNAME = 'prod-pod';
  const bad = await wb.execute('t2', { command: 'apply --danger', expectPod: 'test-pod-1' }, undefined, undefined, undefined);
  assert.equal(bad.isError, true);
  assert.ok(bad.content[0].text.includes('mismatch'));
  // 3) 无 expectPod：仍执行并回显身份
  process.env.FAKE_HOSTNAME = 'whatever-pod';
  const noExpect = await wb.execute('t3', { command: 'echo loose' }, undefined, undefined, undefined);
  assert.ok(!noExpect.isError);
  assert.ok(JSON.stringify(noExpect.content).includes('whatever-pod'), 'identity visible even without expectation');
  const calls = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const hostnameCalls = calls.filter((c) => JSON.stringify(c) === JSON.stringify(['exec', 'hostname']));
  // t1 匹配：工具探针 1 + runCli 层 guard 双保险 1；t2 阻断：探针 1；t3 无预期：探针 1 = 4
  assert.equal(hostnameCalls.length, 4, 'hostname probed before every exec');
  assert.ok(!calls.some((c) => JSON.stringify(c).includes('apply --danger')), 'dangerous command never executed');
});

test('ersiToolRegistry: nine tools with schemas and execute functions', () => {
  const tools = ersiToolRegistry();
  assert.deepEqual(
    tools.map((t) => t.name),
    ['ersi_plan', 'ersi_show_draft', 'ersi_draft_remove', 'ersi_draft_add', 'ersi_status', 'ersi_report', 'ersi_wbterm', 'ersi_workspace_browser', 'ersi_wbterm_auth'],
  );
  for (const t of tools) {
    assert.ok(t.description.length > 0, `${t.name} has description`);
    assert.ok(t.parameters, `${t.name} has parameters schema`);
    assert.equal(typeof t.execute, 'function', `${t.name} has execute`);
  }
});

test('ersi_plan respects the global op lock when stateRoot is provided', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ersi-planlock-'));
  const { acquireOpLock } = await import('../src/web/jobs.ts');
  const lock = await acquireOpLock(root, 'job', 'r1', process.pid); // 活 pid 占锁
  assert.equal(lock.ok, true);
  const tools = ersiToolRegistry({ stateRoot: root });
  const planTool = tools.find((t) => t.name === 'ersi_plan');
  const r = await planTool.execute('t1', { target: 'dsv41flash', maxRounds: 3 }, undefined, undefined, undefined);
  assert.equal(r.isError, true);
  assert.ok(r.content[0].text.includes('lock'), 'plan blocked by global lock');
});

test('ersi_draft_add persists the candidate into candidates.draft.json', async () => {
  const runId = '20261202-060000-tools';
  const runDir = join(fakeRoot, 'experiments', runId);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(
    join(runDir, 'candidates.draft.json'),
    JSON.stringify({ target: 'dsv41flash', maxRounds: 2, workload: join(runDir, 'workload.json'), candidates: [candidate] }),
  );
  writeFileSync(join(runDir, 'candidates.draft.md'), '- ✅ c1 --max-num-seqs=224（prefill）— t\n');
  writeFileSync(join(runDir, 'workload.json'), '{}');
  process.env.ERSI_LLM_RSI = fakeRoot;
  const tools = ersiToolRegistry();
  const add = tools.find((t) => t.name === 'ersi_draft_add');
  const r = await add.execute('t1', { runId, id: 'c2', delta: '--max-num-batched-tokens=8192', pod: 'prefill', rationale: 't' }, undefined, undefined, undefined);
  assert.ok(!r.isError, JSON.stringify(r.content));
  const draft = JSON.parse(readFileSync(join(runDir, 'candidates.draft.json'), 'utf8'));
  assert.deepEqual(draft.candidates.map((c) => c.id), ['c1', 'c2'], 'draft.json contains added candidate');
  const md = readFileSync(join(runDir, 'candidates.draft.md'), 'utf8');
  assert.ok(md.includes('✅ c2'), 'md line added');
});

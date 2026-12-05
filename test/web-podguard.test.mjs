// podguard：wbterm 操作前 hostname 自动核对（铁律自动化），默认关闭不影响现有行为。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli, podIdentityMatches } from '../src/shell.ts';
import { guardEnvFor } from '../src/web/podguard.ts';

const fakeWbterm = `#!/usr/bin/env node
// 测试替身：exec hostname → 输出 FAKE_HOSTNAME；其余命令回显 ok；FAKE_LOG 记录 argv。
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, JSON.stringify(args) + '\\n');
if (args[0] === 'exec' && args[1] === 'hostname') {
  console.log(process.env.FAKE_HOSTNAME ?? '');
  process.exit(0);
}
console.log(JSON.stringify({ ok: true }));
`;

function setupFake() {
  const fake = mkdtempSync(join(tmpdir(), 'ersi-podguard-'));
  mkdirSync(join(fake, 'bin'), { recursive: true });
  const wb = join(fake, 'bin', 'wbterm');
  writeFileSync(wb, fakeWbterm);
  chmodSync(wb, 0o755);
  const runDir = join(fake, 'logs');
  mkdirSync(runDir, { recursive: true });
  const logFile = join(fake, 'calls.log');
  return { fake, runDir, logFile };
}

function envFor(fake, logFile, hostname) {
  return {
    LLM_RSI: fake,
    FAKE_LOG: logFile,
    ...(hostname === undefined ? {} : { FAKE_HOSTNAME: hostname }),
  };
}

test('runCli with matching pod guard: hostname precheck passes, real command runs', async () => {
  const { fake, runDir, logFile } = setupFake();
  const r = await runCli({
    bin: 'wbterm',
    args: ['exec', 'echo hi'],
    runDir,
    env: { ...envFor(fake, logFile, 'pod-x'), ERSI_POD_GUARD: JSON.stringify({ expected: 'pod-x' }) },
  });
  assert.equal(r.exitCode, 0);
  const calls = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(calls[0], ['exec', 'hostname'], 'precheck first');
  assert.deepEqual(calls[1], ['exec', 'echo hi']);
});

test('runCli with mismatched pod guard: aborted before real command, error names both', async () => {
  const { fake, runDir, logFile } = setupFake();
  await assert.rejects(
    runCli({
      bin: 'wbterm',
      args: ['exec', 'apply --danger'],
      runDir,
      env: { ...envFor(fake, logFile, 'prod-pod'), ERSI_POD_GUARD: JSON.stringify({ expected: 'test-pod' }) },
    }),
    /pod identity mismatch: expected test-pod, got prod-pod/,
  );
  const calls = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(calls.length, 1, 'real command never executed');
  assert.deepEqual(calls[0], ['exec', 'hostname']);
});

test('runCli without guard env: no hostname precheck (existing behavior unchanged)', async () => {
  const { fake, runDir, logFile } = setupFake();
  const r = await runCli({ bin: 'wbterm', args: ['exec', 'echo hi'], runDir, env: envFor(fake, logFile, 'whatever') });
  assert.equal(r.exitCode, 0);
  const calls = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(calls, [['exec', 'echo hi']]);
});

test('runCli llmrsi bin with guard env: no precheck', async () => {
  const { fake, runDir, logFile } = setupFake();
  // llmrsi 不存在也没关系：先断言不因 guard 走 wbterm 预检路径 —— 用真实 llmrsi 缺文件即报错
  // 构造假 llmrsi
  const llm = join(fake, 'bin', 'llmrsi');
  writeFileSync(llm, `#!/usr/bin/env node\nimport { appendFileSync } from 'node:fs';\nif (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');\nconsole.log(JSON.stringify({ ok: true }));\n`);
  chmodSync(llm, 0o755);
  const r = await runCli({
    bin: 'llmrsi',
    args: ['snapshot', '--json'],
    runDir,
    env: { ...envFor(fake, logFile, 'prod-pod'), ERSI_POD_GUARD: JSON.stringify({ expected: 'test-pod' }) },
  });
  assert.equal(r.exitCode, 0);
  const calls = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(calls, [['snapshot', '--json']], 'llmrsi unaffected by guard');
});

test('guardEnvFor: registered pods → expected by plan role; unregistered → empty', () => {
  const profileWith = { name: 't', llmRsiYaml: 'x', isolated: true, pods: { prefill: 'prefill-pod-99', decode: 'decode-pod-99' } };
  const plan = { candidates: [{ pod: 'prefill' }] };
  const e1 = guardEnvFor(profileWith, plan);
  assert.deepEqual(JSON.parse(e1.ERSI_POD_GUARD), { expected: 'prefill-pod-99' });
  const profileWithout = { name: 't', llmRsiYaml: 'x', isolated: true };
  const e2 = guardEnvFor(profileWithout, plan);
  assert.deepEqual(e2, {});
});

test('podIdentityMatches: EAS service name matches rebuilt k8s pod name', () => {
  // 服务名（下划线）↔ 重建后 k8s pod 名（连字符 + hash 后缀）
  assert.equal(podIdentityMatches('test_dsv41flash_prefill_99', 'test-dsv41flash-prefill-99-579cf9885d-prgjk'), true);
  assert.equal(podIdentityMatches('test_dsv41flash_decode_99', 'test-dsv41flash-decode-99-84d484bf45-lr8th'), true);
  // 精确匹配 / 下划线连字符等价 仍通过
  assert.equal(podIdentityMatches('pod-x', 'pod-x'), true);
  assert.equal(podIdentityMatches('test_pod', 'test-pod'), true);
  assert.equal(podIdentityMatches('test_pod', 'test-pod-abc123de'), true);
  // 错 pod 一律阻断
  assert.equal(podIdentityMatches('test_pod', 'prod-pod-abc123de'), false);
  assert.equal(podIdentityMatches('test-pod-99', 'test-pod'), false);
  assert.equal(podIdentityMatches('test_pod', ''), false);
  assert.equal(podIdentityMatches('test_pod', 'test-pod-'), false);
});

test('runCli with EAS service-name guard matches rebuilt k8s pod hostname', async () => {
  const { fake, runDir, logFile } = setupFake();
  const r = await runCli({
    bin: 'wbterm',
    args: ['exec', 'echo hi'],
    runDir,
    env: {
      ...envFor(fake, logFile, 'test-dsv41flash-prefill-99-579cf9885d-prgjk'),
      ERSI_POD_GUARD: JSON.stringify({ expected: 'test_dsv41flash_prefill_99' }),
    },
  });
  assert.equal(r.exitCode, 0);
  const calls = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(calls.length, 2, 'hostname precheck + real command');
  assert.deepEqual(calls[0], ['exec', 'hostname']);
  assert.deepEqual(calls[1], ['exec', 'echo hi']);
});

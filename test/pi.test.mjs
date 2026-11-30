import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runPi } from '../src/pi.ts';
import { withEnv } from './helpers.mjs';

const fakeBinDir = resolve(import.meta.dirname, 'fixtures/fake-bin');

function freshRunDir() {
  return mkdtempSync(join(tmpdir(), 'ersi-pi-'));
}

const baseOpts = {
  sessionId: 's1',
  prompt: 'hello world',
  systemPromptFile: '/tmp/ersi-sp.md',
  cwd: freshRunDir(),
  timeoutMs: 5000,
  logDir: join(freshRunDir(), 'pilog'),
};

test('argv pinned: -p --mode json --session-id -t Read', async () => {
  const dir = freshRunDir();
  const log = join(dir, 'pi-calls.log');
  const opts = { ...baseOpts, cwd: dir, logDir: join(dir, 'pilog') };
  await withEnv({ PATH: `${fakeBinDir}:${process.env.PATH}`, FAKE_PI_LOG: log }, () => runPi(opts));
  const argv = JSON.parse(readFileSync(log, 'utf8').trim().split('\n')[0]);
  assert.deepEqual(argv, [
    '-p', '--mode', 'json', '--session-id', 's1', '-t', 'Read',
    '--append-system-prompt', '@/tmp/ersi-sp.md', '--', 'hello world',
  ]);
});

test('json output parsed', async () => {
  const opts = { ...baseOpts };
  const r = await withEnv({ PATH: `${fakeBinDir}:${process.env.PATH}` }, () => runPi(opts));
  assert.equal(r.ok, true);
  assert.equal(r.output.result.x, 1);
  assert.equal(r.sessionId, 's1');
});

test('model passed as --model flag', async () => {
  const dir = freshRunDir();
  const log = join(dir, 'pi-calls.log');
  const opts = { ...baseOpts, cwd: dir, logDir: join(dir, 'pilog'), model: 'wizard-local/gpt-6-luna' };
  await withEnv({ PATH: `${fakeBinDir}:${process.env.PATH}`, FAKE_PI_LOG: log }, () => runPi(opts));
  const argv = JSON.parse(readFileSync(log, 'utf8').trim().split('\n')[0]);
  assert.deepEqual(argv.slice(3, 7), ['--session-id', 's1', '--model', 'wizard-local/gpt-6-luna']);
});

test('markdown-fenced json output parsed', async () => {
  const r = await withEnv({ PATH: `${fakeBinDir}:${process.env.PATH}`, FAKE_PI_CASE: 'markdown' }, () => runPi(baseOpts));
  assert.equal(r.ok, true);
  assert.equal(r.output.candidates.length, 1);
});

test('non-json stdout → ok:false', async () => {
  const r = await withEnv({ PATH: `${fakeBinDir}:${process.env.PATH}`, FAKE_PI_CASE: 'text' }, () => runPi(baseOpts));
  assert.equal(r.ok, false);
  assert.ok(r.error.includes('JSON'));
});

test('timeout → ok:false', async () => {
  const r = await withEnv({ PATH: `${fakeBinDir}:${process.env.PATH}`, FAKE_PI_CASE: 'hang' }, () =>
    runPi({ ...baseOpts, timeoutMs: 300 }),
  );
  assert.equal(r.ok, false);
  assert.ok(r.error.includes('timeout'));
});

test('log written', async () => {
  const r = await withEnv({ PATH: `${fakeBinDir}:${process.env.PATH}` }, () => runPi(baseOpts));
  assert.ok(existsSync(r.logPath), 'log file exists');
  assert.ok(readFileSync(r.logPath, 'utf8').includes('ok'));
});

// Pi 子进程封装：无头调用（-p --mode json），argv 钉死、工具白名单仅 Read。
// Pi 只「想」不「动手」——E-RSI 预取数据落盘，Pi 读文件产出。

import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export type PiResult = {
  ok: boolean;
  output: unknown;
  sessionId: string;
  logPath: string;
  error?: string;
};

export async function runPi(opts: {
  sessionId: string;
  prompt: string;
  systemPromptFile: string;
  cwd: string;
  timeoutMs: number;
  logDir: string;
}): Promise<PiResult> {
  await mkdir(opts.logDir, { recursive: true });
  const logPath = join(opts.logDir, `pi-${opts.sessionId}.log`);
  const args = [
    '-p',
    '--mode',
    'json',
    '--session-id',
    opts.sessionId,
    '-t',
    'Read',
    '--append-system-prompt',
    `@${opts.systemPromptFile}`,
    '--',
    opts.prompt,
  ];

  const child = spawn('pi', args, { cwd: opts.cwd, env: process.env, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d: Buffer) => {
    stdout += d.toString();
  });
  child.stderr.on('data', (d: Buffer) => {
    stderr += d.toString();
  });

  const exitCode = await new Promise<number | 'timeout'>((resolve) => {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, opts.timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(timedOut ? 'timeout' : (code ?? 1));
    });
  });

  await writeFile(logPath, `exit: ${exitCode}\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`);

  if (exitCode === 'timeout') return { ok: false, output: null, sessionId: opts.sessionId, logPath, error: 'timeout' };
  if (exitCode !== 0) return { ok: false, output: null, sessionId: opts.sessionId, logPath, error: `exit ${exitCode}` };
  try {
    return { ok: true, output: JSON.parse(stdout), sessionId: opts.sessionId, logPath };
  } catch {
    return { ok: false, output: null, sessionId: opts.sessionId, logPath, error: 'output is not JSON' };
  }
}

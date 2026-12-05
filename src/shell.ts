// 子进程执行器：调用 llm-rsi 的 bin/llmrsi、bin/wbterm。
// 每条命令落 receipt（命令原文 + env 键名列表 + exitCode + 起止时间），
// 凭据值绝不落盘（只记键名）——Global Constraints。

import { spawn } from 'node:child_process';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite } from './state.ts';

export type CliResult = {
  exitCode: number | 'timeout';
  stdout: string;
  stderr: string;
  truncated: boolean;
  receiptPath: string;
};

/**
 * pod 身份归一化匹配（铁律）：允许 EAS 服务名（profile.pods，如 test_dsv41flash_prefill_99）
 * 与重建后的 k8s pod 名（如 test-dsv41flash-prefill-99-579cf9885d-prgjk）视为同一 pod。
 * 归一化：大小写不敏感 + 下划线/连字符等价；实际 hostname 须等于预期，
 * 或以「预期-」开头且后缀为合法 pod 名字段（[a-z0-9]+ 段，k8s hash/replica 后缀）。
 * 前缀约束保证命令只会打到同一服务的 pod，服务名不同一律阻断。
 */
export function podIdentityMatches(expected: string, got: string): boolean {
  const norm = (s: string) => s.trim().toLowerCase().replace(/_/g, '-');
  const e = norm(expected);
  const g = norm(got);
  if (!e || !g) return false;
  if (g === e) return true;
  if (!g.startsWith(`${e}-`)) return false;
  const suffix = g.slice(e.length + 1);
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(suffix);
}

export async function runCli(opts: {
  bin: 'llmrsi' | 'wbterm';
  args: string[];
  runDir: string;
  env?: Record<string, string>;
  timeoutMs?: number;
}): Promise<CliResult> {
  const llmRsi = opts.env?.LLM_RSI ?? process.env.LLM_RSI;
  if (!llmRsi) throw new Error('LLM_RSI is not set (llm-rsi repo path)');

  // podguard（铁律自动化）：wbterm 操作前先 hostname 核对当前标签页 pod 身份。
  // 仅当生效环境存在 ERSI_POD_GUARD 时启用（web 触发的 job 注入）；纯 CLI 行为不变。
  const effEnv = { ...process.env, ...opts.env };
  if (opts.bin === 'wbterm' && effEnv.ERSI_POD_GUARD) {
    let expected: string;
    try {
      expected = (JSON.parse(effEnv.ERSI_POD_GUARD) as { expected: string }).expected;
    } catch {
      throw new Error('podguard: invalid ERSI_POD_GUARD env');
    }
    const check = await runCli({
      bin: 'wbterm',
      args: ['exec', 'hostname'],
      runDir: opts.runDir,
      env: { ...opts.env, ERSI_POD_GUARD: '' }, // 空值使预检自身不再递归
      timeoutMs: 60_000,
    });
    const got = check.stdout.trim().split('\n')[0].trim();
    if (!podIdentityMatches(expected, got)) {
      throw new Error(`pod identity mismatch: expected ${expected}, got ${got} — aborted`);
    }
  }

  const logsDir = join(opts.runDir, 'logs');
  await mkdir(logsDir, { recursive: true });

  const startedAt = new Date().toISOString();
  const child = spawn(join(llmRsi, 'bin', opts.bin), opts.args, {
    env: { ...process.env, ...opts.env },
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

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
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill('SIGKILL');
        }, opts.timeoutMs)
      : null;
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve(timedOut ? 'timeout' : (code ?? 1));
    });
  });

  let truncated = false;
  try {
    const parsed = JSON.parse(stdout);
    truncated = parsed?.truncated === true;
  } catch {
    // 非 JSON stdout → 无 truncated 信号
  }

  const seq = (await readdir(logsDir)).filter((f) => f.endsWith('.receipt.json')).length;
  await writeFile(join(logsDir, `${seq}-${opts.bin}.out`), stdout);
  await writeFile(join(logsDir, `${seq}-${opts.bin}.err`), stderr);
  const receiptPath = join(logsDir, `${seq}.receipt.json`);
  await atomicWrite(
    receiptPath,
    `${JSON.stringify(
      {
        bin: opts.bin,
        command: `${opts.bin} ${opts.args.join(' ')}`,
        envKeys: Object.keys(opts.env ?? {}).sort(),
        exitCode,
        startedAt,
        endedAt: new Date().toISOString(),
        truncated,
      },
      null,
      2,
    )}\n`,
  );

  return { exitCode, stdout, stderr, truncated, receiptPath };
}

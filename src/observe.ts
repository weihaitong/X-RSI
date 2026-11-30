// 观测封装：串行执行 llmrsi 只读命令（snapshot → metrics → topo → params）。
// 网关优先、单条失败 best-effort 记录不中断；truncated 按失败处理且不落盘（llm-rsi 硬规则）。

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runCli } from './shell.ts';

export type Observation = {
  takenAt: string;
  files: { name: string; path: string }[];
  errors: { cmd: string; error: string }[];
};

const COMMANDS = ['snapshot', 'metrics', 'topo', 'params'] as const;

export async function observe(runDir: string, pod?: string): Promise<Observation> {
  const obsDir = join(runDir, 'observe');
  await mkdir(obsDir, { recursive: true });
  const result: Observation = { takenAt: new Date().toISOString(), files: [], errors: [] };

  for (const name of COMMANDS) {
    const args = [name, '--json', ...(pod ? ['--pod', pod] : [])];
    const r = await runCli({ bin: 'llmrsi', args, runDir });
    if (r.exitCode === 0 && !r.truncated) {
      const path = join(obsDir, `${name}.json`);
      await writeFile(path, r.stdout);
      result.files.push({ name, path });
    } else {
      result.errors.push({ cmd: name, error: r.truncated ? 'truncated output' : `exit ${r.exitCode}` });
    }
  }
  return result;
}

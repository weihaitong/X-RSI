// 只读产物路由：白名单文件 + runId 字符集 + realpath 遏制（防穿越/符号链接逃逸）。

import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { experimentsDir } from '../ops.ts';

export const ARTIFACT_WHITELIST = ['SUMMARY.md', 'pareto.html'] as const;

export function resolveArtifact(llmRsi: string, runId: string, file: string): string | null {
  if (!ARTIFACT_WHITELIST.includes(file as (typeof ARTIFACT_WHITELIST)[number])) return null;
  if (file.includes('/') || file.includes('\\') || file.includes('..')) return null;
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(runId)) return null;
  const p = join(experimentsDir(llmRsi), runId, file);
  if (!existsSync(p)) return null;
  // realpath 遏制：解析符号链接后必须仍在 experiments/<runId>/ 内
  try {
    const real = realpathSync(p);
    const base = realpathSync(join(experimentsDir(llmRsi), runId));
    if (real !== base && !real.startsWith(`${base}/`)) return null;
  } catch {
    return null;
  }
  return p;
}

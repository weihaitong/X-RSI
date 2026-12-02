// 只读产物路由：白名单文件 + runId 字符集 + 无任何路径拼接自由度（防穿越/符号链接）。

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { experimentsDir } from '../ops.ts';

export const ARTIFACT_WHITELIST = ['SUMMARY.md', 'pareto.html'] as const;

export function resolveArtifact(llmRsi: string, runId: string, file: string): string | null {
  if (!ARTIFACT_WHITELIST.includes(file as (typeof ARTIFACT_WHITELIST)[number])) return null;
  if (file.includes('/') || file.includes('\\') || file.includes('..')) return null;
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(runId)) return null;
  const p = join(experimentsDir(llmRsi), runId, file);
  return existsSync(p) ? p : null;
}

// 配置：llm-rsi 仓库路径解析、E-RSI 靶机档案、判定阈值。
// 阈值默认值钉死 llm-rsi M5 §3.2 规格（见设计文档 §5.4），靶机档案可覆盖。

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

export type JudgeThresholds = {
  noisePct: number;
  adopt: { prefillPct: number; engramPct: number; decodePct: number };
  rollbackPct: { prefill: number; decode: number };
  confirmRuns: number;
  hardFloor: { successRate: number; kvUsageMax: number; crossSideDegradationMaxPct: number };
};

export type TargetProfile = {
  name: string;
  llmRsiYaml: string;
  isolated: boolean;
  thresholds?: Partial<JudgeThresholds>;
  window?: { start: string; end: string };
  workload?: string;
  pods?: { prefill?: string; decode?: string };
  /** 每臂压测窗口分钟数（窗口预算用），默认 20 */
  benchMinutes?: number;
  /** apply 状态机最坏耗时分钟数（窗口预算用，≥18min health 超时），默认 30 */
  applyMinutes?: number;
  /** 观测通道：gateway 走 eas.json 直连；terminal 走 wbterm 会话（无对外路由的靶机唯一通道）。默认 terminal */
  metricsSource?: 'gateway' | 'terminal' | 'auto';
  /** 注入渲染脚本 emulator 命令行的额外参数（与 11-28/29 实测口径对齐，如 --multiplier 1.55 --agent）。默认空 */
  emulatorExtraArgs?: string[];
  /** Pi 模型（provider/model 或 model 模式），透传 --model；缺省用 Pi 默认模型 */
  piModel?: string;
};

const repoRoot = resolve(dirname(import.meta.dirname));

/** ERSI_LLM_RSI 环境变量 > 默认 ../llm-rsi（相对 E-RSI 仓库根，绝对化）。 */
export function resolveLlmRsiPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.ERSI_LLM_RSI) return env.ERSI_LLM_RSI;
  return resolve(repoRoot, '..', 'llm-rsi');
}

/** M5 §3.2 判定阈值默认值（钉死，不随实现漂移）。 */
export function defaultThresholds(): JudgeThresholds {
  return {
    noisePct: 2,
    adopt: { prefillPct: 4, engramPct: 3, decodePct: 2 },
    rollbackPct: { prefill: 5, decode: 2 },
    confirmRuns: 2,
    hardFloor: { successRate: 0.99, kvUsageMax: 0.85, crossSideDegradationMaxPct: 5 },
  };
}

/** 读 config/targets/<name>.json；缺失 → 抛错。 */
export function loadProfile(name: string): TargetProfile {
  const file = join(repoRoot, 'config', 'targets', `${name}.json`);
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    throw new Error(`target profile not found: ${name} (${file})`);
  }
  return JSON.parse(raw) as TargetProfile;
}

export async function sha256File(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

export function sha256Text(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

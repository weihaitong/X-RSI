// 计划模块：候选校验（白名单/verified_bad/forbidden/单变量）、计划冻结与 digest。
// digest 绑定 plan 内容 + llm-rsi 靶机 yaml 哈希 + workload 哈希——三要素任一变化即失效。

import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultThresholds, sha256File, sha256Text, type JudgeThresholds, type TargetProfile } from './config.ts';
import { atomicWrite } from './state.ts';

export type Candidate = {
  id: string;
  delta: string;
  kind: 'single' | 'bundle';
  pod: 'prefill' | 'decode';
  engramClass: boolean;
  expected: string;
  rationale: string;
};

export type Plan = {
  runId: string;
  target: string;
  /** 运行时生效的档案字段全部冻结进 Plan（进 digest）：approve 后改档案不改变已批准的执行面 */
  llmRsiYaml: string;
  llmRsiYamlSha256: string;
  pods?: { prefill?: string; decode?: string };
  benchMinutes: number;
  applyMinutes: number;
  metricsSource: 'gateway' | 'terminal' | 'auto';
  emulatorExtraArgs: string[];
  piModel?: string;
  candidates: Candidate[];
  maxRounds: number;
  workloadPath: string;
  workloadSha256: string;
  thresholds: JudgeThresholds;
  window: { start: string; end: string };
  mode: 'auto' | 'per-round';
};

export type ValidationIssue = {
  candidateId: string;
  reason: string;
  kind: 'verified_bad' | 'not_tunable' | 'forbidden' | 'multi_var' | 'unknown_bundle';
};

export type YamlLists = {
  tunable: string[];
  verifiedBad: string[];
  forbidden: string[];
  bundles: string[];
};

/** 只解析 llm-rsi 靶机 yaml 的 tunable:/verified_bad:/forbidden:/verified_good_refs 四个区段。 */
export function parseYamlLists(yamlText: string): YamlLists {
  type Section = 'tunable' | 'verified_bad' | 'forbidden' | 'verified_good_refs' | null;
  const lists: YamlLists = { tunable: [], verifiedBad: [], forbidden: [], bundles: [] };
  let section: Section = null;
  for (const rawLine of yamlText.split('\n')) {
    const line = rawLine.trimEnd();
    if (/^(tunable|verified_bad|forbidden|verified_good_refs):\s*$/.test(line)) {
      section = line.slice(0, line.indexOf(':')) as Section;
      continue;
    }
    if (/^\S/.test(line)) section = null; // 离开列表区段
    if (!section) continue;
    const m = /^\s*-\s+(.+)$/.exec(line);
    if (!m) continue;
    const item = m[1].trim();
    if (section === 'verified_good_refs') {
      const key = item.split(':')[0].replace(/^['"]|['"]$/g, '');
      if (!key.startsWith('--')) lists.bundles.push(key);
      continue;
    }
    // 列表项：去引号包裹与行尾注释
    const bare = item.replace(/^'([^']*)'.*$/, '$1').replace(/^"([^"]*)".*$/, '$1');
    const value = bare.split(/\s+#/)[0].trim();
    lists[section === 'tunable' ? 'tunable' : section === 'forbidden' ? 'forbidden' : 'verifiedBad'].push(value);
  }
  return lists;
}

/** 候选结构校验：不产生远端动作，纯字面量检查（权威校验在 llmrsi apply --dry-run）。 */
export function validateCandidate(c: Candidate, _profile: TargetProfile, lists: YamlLists): ValidationIssue[] {
  const issue = (reason: string, kind: ValidationIssue['kind']): ValidationIssue[] => [{ candidateId: c.id, reason, kind }];

  if (c.kind === 'bundle') {
    // llmrsi apply 的 parseDelta 要求 `bundle:` 前缀；E-RSI 校验时两种写法都接受，执行时统一补前缀
    const name = c.delta.replace(/^bundle:/, '');
    if (!lists.bundles.includes(name)) return issue(`bundle not registered: ${c.delta}`, 'unknown_bundle');
    return [];
  }

  const tokens = c.delta.split(/\s+/).filter(Boolean);
  if (tokens.filter((t) => t.startsWith('--')).length > 1) {
    return issue(`delta changes multiple variables: ${c.delta}`, 'multi_var');
  }

  const flag = tokens[0].split(/[=:]/)[0];
  if (lists.forbidden.includes(flag)) return issue(`flag forbidden: ${flag}`, 'forbidden');

  const bad = lists.verifiedBad;
  if (bad.includes(c.delta) || bad.includes(`${c.pod}:${c.delta}`)) {
    return issue(`delta verified bad: ${c.delta}`, 'verified_bad');
  }
  if (!lists.tunable.includes(flag)) return issue(`flag not in tunable whitelist: ${flag}`, 'not_tunable');
  return [];
}

function mergeThresholds(override?: Partial<JudgeThresholds>): JudgeThresholds {
  const d = defaultThresholds();
  return {
    noisePct: override?.noisePct ?? d.noisePct,
    adopt: { ...d.adopt, ...override?.adopt },
    rollbackPct: { ...d.rollbackPct, ...override?.rollbackPct },
    confirmRuns: override?.confirmRuns ?? d.confirmRuns,
    hardFloor: { ...d.hardFloor, ...override?.hardFloor },
  };
}

export async function buildPlan(input: {
  runId: string;
  target: string;
  profile: TargetProfile;
  yamlSha256: string;
  candidates: Candidate[];
  maxRounds: number;
  workloadPath: string;
}): Promise<Plan> {
  const workloadSha256 = await sha256File(input.workloadPath);
  return {
    runId: input.runId,
    target: input.target,
    llmRsiYaml: input.profile.llmRsiYaml,
    llmRsiYamlSha256: input.yamlSha256,
    pods: input.profile.pods,
    benchMinutes: input.profile.benchMinutes ?? 20,
    applyMinutes: input.profile.applyMinutes ?? 30,
    metricsSource: input.profile.metricsSource ?? 'terminal',
    emulatorExtraArgs: input.profile.emulatorExtraArgs ?? [],
    piModel: input.profile.piModel,
    candidates: input.candidates,
    maxRounds: input.maxRounds,
    workloadPath: input.workloadPath,
    workloadSha256,
    thresholds: mergeThresholds(input.profile.thresholds),
    window: input.profile.window ?? { start: '21:00', end: '24:00' },
    mode: input.profile.isolated ? 'auto' : 'per-round',
  };
}

function canonicalJSON(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJSON).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJSON((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return value === undefined ? 'null' : JSON.stringify(value);
}

/** sha256（plan 内容 + llm-rsi 靶机 yaml 哈希 + workload 哈希）。 */
export function planDigest(plan: Plan): string {
  return sha256Text(`${canonicalJSON(plan)}\n${plan.llmRsiYamlSha256}\n${plan.workloadSha256}`);
}

/** 冻结计划：原子写 plan.json + plan.digest。 */
export async function approvePlan(runDir: string, plan: Plan): Promise<{ digest: string }> {
  await mkdir(runDir, { recursive: true });
  const digest = planDigest(plan);
  await atomicWrite(join(runDir, 'plan.json'), `${canonicalJSON(plan)}\n`);
  await atomicWrite(join(runDir, 'plan.digest'), `${digest}\n`);
  return { digest };
}

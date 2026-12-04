// 操作核心：CLI 命令体的可复用版本（plan/approve/status/report + run 路径解析）。
// cli.ts 与 web 层共用；行为与退出码语义以 CLI 为基准（见 cli.ts 头注）。
// 原 cli.ts 的 fail(msg, code) 在此抛 OpsError(msg, code)，由调用方决定如何呈现。

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { loadProfile, resolveLlmRsiPath, sha256File } from './config.ts';
import { observe } from './observe.ts';
import { runPi } from './pi.ts';
import { approvePlan, buildPlan, parseYamlLists, validateCandidate, type Candidate, type Plan } from './plan.ts';
import { renderParetoHtml, renderSummary } from './report.ts';
import { ensureRunDir, loadState, type Phase, type RoundRecord, type StepName } from './state.ts';

const repoRoot = resolve(dirname(import.meta.dirname));

export class OpsError extends Error {
  readonly code: 1 | 2 | 3;
  constructor(msg: string, code: 1 | 2 | 3) {
    super(msg);
    this.code = code;
  }
}

function timestamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function experimentsDir(llmRsi: string): string {
  return join(llmRsi, 'experiments');
}

export function runDirOf(llmRsi: string, runId: string): string {
  const dir = join(experimentsDir(llmRsi), runId);
  if (!existsSync(join(dir, 'plan.json'))) throw new OpsError(`run not found or not planned: ${runId} (${dir})`, 2);
  return dir;
}

export function readPlan(llmRsi: string, runId: string): Plan {
  return JSON.parse(readFileSync(join(runDirOf(llmRsi, runId), 'plan.json'), 'utf8')) as Plan;
}

export async function latestRunDir(llmRsi: string): Promise<string | null> {
  const root = experimentsDir(llmRsi);
  if (!existsSync(root)) return null;
  let best: { dir: string; mtime: number } | null = null;
  for (const entry of readdirSync(root)) {
    const dir = join(root, entry);
    if (!existsSync(join(dir, 'state.json'))) continue;
    const mtime = statSync(dir).mtimeMs;
    if (!best || mtime > best.mtime) best = { dir, mtime };
  }
  return best?.dir ?? null;
}

// ---------------------------------------------------------------- plan / approve

function stripFences(text: string): string {
  return text
    .replace(/^```(?:json)?\s*\n?/i, '')
    .replace(/\n?```\s*$/, '')
    .trim();
}

function extractCandidates(output: unknown): Candidate[] {
  if (typeof output === 'string') output = JSON.parse(stripFences(output));
  const o = output as { candidates?: Candidate[]; result?: unknown };
  let result = o?.result;
  if (typeof result === 'string') result = JSON.parse(stripFences(result));
  return o?.candidates ?? (result as { candidates?: Candidate[] })?.candidates ?? [];
}

export type OpsPlanResult = {
  runId: string;
  accepted: number;
  rejected: number;
  draftPath: string;
  mdPath: string;
  logs: string[];
};

export async function opsPlan(opts: {
  target: string;
  piMode: boolean;
  candidatesFile?: string;
  workload?: string;
  maxRounds: number;
}): Promise<OpsPlanResult> {
  const { target, piMode, candidatesFile, workload, maxRounds } = opts;
  const llmRsi = resolveLlmRsiPath();
  process.env.LLM_RSI = llmRsi;
  if (candidatesFile && !existsSync(candidatesFile)) throw new OpsError(`candidates file not found: ${candidatesFile}`, 2);
  let profile;
  try {
    profile = loadProfile(target);
  } catch {
    throw new OpsError(`unknown target: ${target}`, 2);
  }

  const logs: string[] = [];
  const runId = `${timestamp()}-${target}`;
  const runDir = await ensureRunDir(experimentsDir(llmRsi), runId);
  logs.push(`[observe] → ${runDir}`);
  const obs = await observe(runDir);
  if (obs.errors.length > 0) logs.push(`[observe] ${obs.errors.length} error(s) recorded (best-effort)`);

  let candidates: Candidate[];
  if (piMode) {
    const piRes = await runPi({
      sessionId: `ersi-plan-${runId}`,
      model: profile.piModel,
      prompt: '读当前目录下的观测快照（observe/*.json），按系统提示输出候选清单 JSON。',
      systemPromptFile: join(repoRoot, 'src', 'prompts', 'plan.md'),
      cwd: runDir,
      timeoutMs: 600_000,
      logDir: join(runDir, 'pilogs'),
    });
    if (!piRes.ok) throw new OpsError(`pi failed: ${piRes.error}`, 1);
    candidates = extractCandidates(piRes.output);
    if (candidates.length === 0) throw new OpsError('pi produced no candidates', 1);
  } else if (candidatesFile) {
    candidates = JSON.parse(readFileSync(candidatesFile, 'utf8')) as Candidate[];
  } else {
    throw new OpsError('plan requires --pi or --candidates <file>', 2);
  }

  const yamlText = readFileSync(join(llmRsi, profile.llmRsiYaml), 'utf8');
  const lists = parseYamlLists(yamlText);
  const draft: { target: string; maxRounds: number; workload?: string; candidates: Candidate[] } = {
    target,
    maxRounds,
    workload,
    candidates: [],
  };
  const mdLines = ['# 候选草稿（人工核实：删掉不要的，再 ersi approve）', ''];
  for (const c of candidates) {
    const issues = validateCandidate(c, profile, lists);
    if (issues.length === 0) {
      draft.candidates.push(c);
      mdLines.push(`- ✅ ${c.id} ${c.delta}（${c.pod}）— ${c.rationale}`);
    } else {
      mdLines.push(`- ❌ ${c.id} ${c.delta} — 自动剔除：${issues[0].reason}`);
    }
  }
  const draftPath = join(runDir, 'candidates.draft.json');
  const mdPath = join(runDir, 'candidates.draft.md');
  writeFileSync(draftPath, `${JSON.stringify(draft, null, 2)}\n`);
  writeFileSync(mdPath, `${mdLines.join('\n')}\n`);
  logs.push(`[plan] ${draft.candidates.length} 个候选通过结构校验（${candidates.length - draft.candidates.length} 个被剔除）`);
  logs.push(`下一步：编辑 candidates.draft.md 后 ersi approve ${runId}`);
  return { runId, accepted: draft.candidates.length, rejected: candidates.length - draft.candidates.length, draftPath, mdPath, logs };
}

export type OpsApproveResult = {
  digest: string;
  candidates: Plan['candidates'];
  mode: 'auto' | 'per-round';
  window: { start: string; end: string };
  logs: string[];
};

export async function opsApprove(opts: { runId: string; workload?: string; maxRounds?: number }): Promise<OpsApproveResult> {
  const { runId, workload, maxRounds } = opts;
  const llmRsi = resolveLlmRsiPath();
  // approve 阶段尚无 plan.json（冻结才产出），不能走 runDirOf
  const runDir = join(experimentsDir(llmRsi), runId);
  const draftFile = join(runDir, 'candidates.draft.json');
  const mdFile = join(runDir, 'candidates.draft.md');
  if (!existsSync(draftFile)) throw new OpsError(`no draft in ${runDir} — run ersi plan first`, 2);
  const draft = JSON.parse(readFileSync(draftFile, 'utf8')) as { target: string; maxRounds: number; workload?: string; candidates: Candidate[] };
  const profile = loadProfile(draft.target);

  // 人工核实结果以 draft.md 的 ✅ 行为准（增删改都发生在 md），approve 重跑结构校验
  const mdText = existsSync(mdFile) ? readFileSync(mdFile, 'utf8') : '';
  const keptIds = new Set([...mdText.matchAll(/^\s*-\s*✅\s+(\S+)/gm)].map((m) => m[1]));
  const selected = draft.candidates.filter((c) => keptIds.has(c.id));
  if (selected.length === 0) throw new OpsError('no candidates selected in candidates.draft.md — nothing to approve', 2);

  // 单计划单 pod 角色（llm-rsi 远端操作绑定当前 wbterm 会话，--pod 只推导角色不选会话）
  const pods = new Set(selected.map((c) => c.pod));
  if (pods.size > 1) throw new OpsError(`mixed pod roles in one plan unsupported: ${[...pods].join(', ')} — split into separate runs`, 2);

  const lists = parseYamlLists(readFileSync(join(llmRsi, profile.llmRsiYaml), 'utf8'));
  const valid: Candidate[] = [];
  for (const c of selected) {
    const issues = validateCandidate(c, profile, lists);
    if (issues.length > 0) throw new OpsError(`candidate ${c.id} failed re-validation: ${issues[0].reason}`, 2);
    valid.push(c);
  }

  const wf = workload ?? draft.workload ?? profile.workload;
  if (!wf || !existsSync(wf)) throw new OpsError('workload file missing — pass --workload <path>', 2);

  const plan = await buildPlan({
    runId,
    target: draft.target,
    profile,
    yamlSha256: await sha256File(join(llmRsi, profile.llmRsiYaml)),
    candidates: valid,
    maxRounds: maxRounds ?? draft.maxRounds,
    workloadPath: wf,
  });
  const { digest } = await approvePlan(runDir, plan);
  const logs: string[] = [
    `plan frozen: ${digest}`,
    '冻结候选清单：',
    ...plan.candidates.map((c) => `  ${c.id} ${c.delta}（${c.pod}）— ${c.rationale}`),
    `授权范围：${plan.candidates.length} 候选 × 上限 ${plan.maxRounds} 轮 · 窗口 ${plan.window.start}–${plan.window.end} · 模式 ${plan.mode === 'auto' ? '--auto 无人值守' : '生产逐轮确认'}`,
    `执行：ersi run --plan ${runId}${plan.mode === 'auto' ? ' --auto' : ''}`,
  ];
  return { digest, candidates: plan.candidates, mode: plan.mode, window: plan.window, logs };
}

export type DraftSnapshot = {
  draft: { target: string; maxRounds: number; workload?: string; candidates: Candidate[] };
  md: string;
  keptIds: string[];
};

export function readDraft(llmRsi: string, runId: string): DraftSnapshot {
  // 草稿阶段在 approve 之前（尚无 plan.json），不能走 runDirOf
  const runDir = join(experimentsDir(llmRsi), runId);
  const draftFile = join(runDir, 'candidates.draft.json');
  const mdFile = join(runDir, 'candidates.draft.md');
  if (!existsSync(draftFile)) throw new OpsError(`no draft in ${runDir} — run ersi plan first`, 2);
  const draft = JSON.parse(readFileSync(draftFile, 'utf8')) as DraftSnapshot['draft'];
  const md = existsSync(mdFile) ? readFileSync(mdFile, 'utf8') : '';
  const keptIds = [...md.matchAll(/^\s*-\s*✅\s+(\S+)/gm)].map((m) => m[1]);
  return { draft, md, keptIds };
}

// ---------------------------------------------------------------- status / report

export type OpsStatusResult = {
  runId: string;
  phase: Phase;
  round: number;
  step: StepName;
  queue: string[];
  rounds: RoundRecord[];
  paused: { reason: 'window' | 'user' } | null;
  steps: number;
  finishedAt?: string;
};

export async function opsStatus(runId?: string): Promise<OpsStatusResult | null> {
  const llmRsi = resolveLlmRsiPath();
  const dir = runId ? runDirOf(llmRsi, runId) : await latestRunDir(llmRsi);
  if (!dir) return null;
  const state = await loadState(dir);
  if (!state) throw new OpsError(`no state.json in ${dir}`, 2);
  return { runId: dir.split('/').pop()!, phase: state.phase, round: state.round, step: state.step, queue: state.queue, rounds: state.rounds, paused: state.paused, steps: state.steps, finishedAt: state.finishedAt };
}

// ---------------------------------------------------------------- pending（web 侧栏恢复入口，只读）

export type PendingRun = {
  runId: string;
  kind: 'draft' | 'frozen' | 'active';
  target: string;
  mode?: string; // frozen/active：plan.mode
  phase?: Phase; // active：state.phase（running|paused）
  candidateIds?: string[]; // draft：md ✅ 行 id
  updatedAt: number; // run 目录 statSync.mtimeMs
};

/** 扫描 experiments/，只列未完结 run（draft/frozen/active）；终态与坏目录跳过。 */
export async function listPendingRuns(llmRsi: string): Promise<PendingRun[]> {
  const root = experimentsDir(llmRsi);
  if (!existsSync(root)) return [];
  const out: PendingRun[] = [];
  for (const entry of readdirSync(root)) {
    const dir = join(root, entry);
    try {
      if (!statSync(dir).isDirectory()) continue;
      const draftFile = join(dir, 'candidates.draft.json');
      const planFile = join(dir, 'plan.json');
      const updatedAt = statSync(dir).mtimeMs;
      if (existsSync(draftFile) && !existsSync(planFile)) {
        const d = readDraft(llmRsi, entry);
        out.push({ runId: entry, kind: 'draft', target: d.draft.target, candidateIds: d.keptIds, updatedAt });
        continue;
      }
      if (!existsSync(planFile)) continue;
      const state = await loadState(dir);
      if (!state || state.phase === 'planned' || state.phase === 'approved') {
        const plan = readPlan(llmRsi, entry);
        out.push({ runId: entry, kind: 'frozen', target: plan.target, mode: plan.mode, updatedAt });
      } else if (state.phase === 'running' || state.phase === 'paused' || state.phase === 'failed') {
        // failed 也列入：侧栏需给「重试」恢复入口（web resume 仍走浏览器 gate）
        const plan = readPlan(llmRsi, entry);
        out.push({ runId: entry, kind: 'active', target: plan.target, mode: plan.mode, phase: state.phase, updatedAt });
      }
      // completed → 不列
    } catch {
      // 坏目录/损坏 JSON → 跳过，不拖垮整个列表
    }
  }
  out.sort((a, b) => b.updatedAt - a.updatedAt);
  return out;
}

export async function opsReport(runId: string): Promise<{ summaryPath: string; paretoPath: string }> {
  const llmRsi = resolveLlmRsiPath();
  const runDir = runDirOf(llmRsi, runId);
  const summary = await renderSummary(runDir);
  const summaryPath = join(runDir, 'SUMMARY.md');
  writeFileSync(summaryPath, summary);
  const { path: paretoPath } = await renderParetoHtml(runDir, llmRsi);
  return { summaryPath, paretoPath };
}

// E-RSI CLI：命令面（plan/approve/run/approve-run/status/watch/resume/report/doctor）。
// 退出码：0 成功（含 window paused）/ 1 运行失败 / 2 输入非法 / 3 闸门拒绝。
// 凭据只读 ~/.local/state/llm-rsi/*.json，doctor 不回显任何值。

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { defaultThresholds, loadProfile, resolveLlmRsiPath, sha256File } from './config.ts';
import { runLoop, LoopError } from './loop.ts';
import { observe } from './observe.ts';
import { runPi } from './pi.ts';
import { approvePlan, buildPlan, parseYamlLists, planDigest, validateCandidate, type Candidate, type Plan } from './plan.ts';
import { renderParetoHtml, renderSummary } from './report.ts';
import { ensureRunDir, loadState, saveState } from './state.ts';

const repoRoot = resolve(dirname(import.meta.dirname));

const HELP = `ersi — E-RSI 推理引擎自优化闭环驱动（Pi 底座 + llm-rsi 工具层）

Usage: ersi <command> [options]

Commands:
  ersi plan --target <name> [--pi | --candidates <file>] [--max-rounds N] [--workload <path>]
      观测快照 + 生成计划草稿（Pi 提参或人工清单），草稿落 experiments/<run-id>/candidates.draft.json
  ersi approve <run-id> [--max-rounds N] [--workload <path>]
      人工核实后冻结：plan.json + plan.digest（含 llm-rsi 靶机 yaml 哈希）
  ersi run --plan <run-id> [--auto]
      执行冻结计划；隔离靶机且 --auto 时无人值守，窗口将闭自动暂停；生产目标强制逐轮确认
  ersi approve-run <run-id> <round> <digest>
      生产目标逐轮人工确认（digest 必须与 plan.digest 一致）
  ersi status [<run-id>]   当前轮次/步骤/判定
  ersi watch [<run-id>] [--interval <ms>]   实时刷新状态，终态自动退出
  ersi resume <run-id>     断点/跨夜续跑
  ersi report <run-id>     SUMMARY.md + pareto.html（单文件离线）
  ersi doctor              自检：llm-rsi 路径 / pi / 凭据就位 / 档案可载入（不回显凭据值）

Exit codes: 0 ok（含 window paused）/ 1 run failure / 2 invalid input / 3 gate refused
`;

function fail(msg: string, code: 1 | 2 | 3): never {
  process.stderr.write(`ersi: ${msg}\n`);
  process.exit(code);
}

function timestamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function experimentsDir(llmRsi: string): string {
  return join(llmRsi, 'experiments');
}

function runDirOf(llmRsi: string, runId: string): string {
  const dir = join(experimentsDir(llmRsi), runId);
  if (!existsSync(join(dir, 'plan.json'))) fail(`run not found or not planned: ${runId} (${dir})`, 2);
  return dir;
}

function readPlan(llmRsi: string, runId: string): Plan {
  return JSON.parse(readFileSync(join(runDirOf(llmRsi, runId), 'plan.json'), 'utf8')) as Plan;
}

async function latestRunDir(llmRsi: string): Promise<string | null> {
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

// ---------------------------------------------------------------- subcommands

async function cmdDoctor(): Promise<number> {
  let ok = true;
  const llmRsi = resolveLlmRsiPath();
  const binPath = join(llmRsi, 'bin', 'llmrsi');
  const binOk = existsSync(binPath);
  process.stdout.write(`llm-rsi path: ${llmRsi} → ${binOk ? 'ok' : 'MISSING'}\n`);
  if (!binOk) ok = false;

  const piRes = spawnSync('pi', ['--version'], { stdio: 'ignore' });
  process.stdout.write(`pi: ${piRes.status === 0 ? 'ok' : 'MISSING'}\n`);
  if (piRes.status !== 0) ok = false;

  // eas.json 只服务网关通道；terminal 模式（默认）不需要 → 只报告状态，不参与退出码
  const eas = join(homedir(), '.local', 'state', 'llm-rsi', 'eas.json');
  if (existsSync(eas)) {
    const mode = statSync(eas).mode & 0o777;
    process.stdout.write(`eas.json: ${mode === 0o600 ? 'ok (0600)' : `present, mode ${mode.toString(8)}`}\n`);
  } else {
    process.stdout.write('eas.json: missing (terminal 模式不需要；网关模式请按 llm-rsi control-plane 文档重建)\n');
  }

  const profilesDir = join(repoRoot, 'config', 'targets');
  const profiles = existsSync(profilesDir) ? readdirSync(profilesDir).filter((f) => f.endsWith('.json')) : [];
  for (const pf of profiles) {
    try {
      loadProfile(pf.replace(/\.json$/, ''));
      process.stdout.write(`target profile ${pf}: ok\n`);
    } catch {
      process.stdout.write(`target profile ${pf}: INVALID\n`);
      ok = false;
    }
  }
  return ok ? 0 : 1;
}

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

async function cmdPlan(target: string, piMode: boolean, candidatesFile: string | undefined, workload: string | undefined, maxRounds: number): Promise<number> {
  const llmRsi = resolveLlmRsiPath();
  process.env.LLM_RSI = llmRsi;
  if (candidatesFile && !existsSync(candidatesFile)) fail(`candidates file not found: ${candidatesFile}`, 2);
  let profile;
  try {
    profile = loadProfile(target);
  } catch {
    fail(`unknown target: ${target}`, 2);
  }

  const runId = `${timestamp()}-${target}`;
  const runDir = await ensureRunDir(experimentsDir(llmRsi), runId);
  process.stdout.write(`[observe] → ${runDir}\n`);
  const obs = await observe(runDir);
  if (obs.errors.length > 0) process.stdout.write(`[observe] ${obs.errors.length} error(s) recorded (best-effort)\n`);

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
    if (!piRes.ok) fail(`pi failed: ${piRes.error}`, 1);
    candidates = extractCandidates(piRes.output);
    if (candidates.length === 0) fail('pi produced no candidates', 1);
  } else if (candidatesFile) {
    candidates = JSON.parse(readFileSync(candidatesFile, 'utf8')) as Candidate[];
  } else {
    fail('plan requires --pi or --candidates <file>', 2);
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
  writeFileSync(join(runDir, 'candidates.draft.json'), `${JSON.stringify(draft, null, 2)}\n`);
  writeFileSync(join(runDir, 'candidates.draft.md'), `${mdLines.join('\n')}\n`);
  process.stdout.write(`[plan] ${draft.candidates.length} 个候选通过结构校验（${candidates.length - draft.candidates.length} 个被剔除）\n`);
  process.stdout.write(`下一步：编辑 candidates.draft.md 后 ersi approve ${runId}\n`);
  return 0;
}

async function cmdApprove(runId: string, workload: string | undefined, maxRounds: number | undefined): Promise<number> {
  const llmRsi = resolveLlmRsiPath();
  const runDir = join(experimentsDir(llmRsi), runId);
  const draftFile = join(runDir, 'candidates.draft.json');
  const mdFile = join(runDir, 'candidates.draft.md');
  if (!existsSync(draftFile)) fail(`no draft in ${runDir} — run ersi plan first`, 2);
  const draft = JSON.parse(readFileSync(draftFile, 'utf8')) as { target: string; maxRounds: number; workload?: string; candidates: Candidate[] };
  const profile = loadProfile(draft.target);

  // 人工核实结果以 draft.md 的 ✅ 行为准（增删改都发生在 md），approve 重跑结构校验
  const mdText = existsSync(mdFile) ? readFileSync(mdFile, 'utf8') : '';
  const keptIds = new Set([...mdText.matchAll(/^\s*-\s*✅\s+(\S+)/gm)].map((m) => m[1]));
  const selected = draft.candidates.filter((c) => keptIds.has(c.id));
  if (selected.length === 0) fail('no candidates selected in candidates.draft.md — nothing to approve', 2);

  // 单计划单 pod 角色（llm-rsi 远端操作绑定当前 wbterm 会话，--pod 只推导角色不选会话）
  const pods = new Set(selected.map((c) => c.pod));
  if (pods.size > 1) fail(`mixed pod roles in one plan unsupported: ${[...pods].join(', ')} — split into separate runs`, 2);

  const lists = parseYamlLists(readFileSync(join(llmRsi, profile.llmRsiYaml), 'utf8'));
  const valid: Candidate[] = [];
  for (const c of selected) {
    const issues = validateCandidate(c, profile, lists);
    if (issues.length > 0) fail(`candidate ${c.id} failed re-validation: ${issues[0].reason}`, 2);
    valid.push(c);
  }

  const wf = workload ?? draft.workload ?? profile.workload;
  if (!wf || !existsSync(wf)) fail(`workload file missing — pass --workload <path>`, 2);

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
  process.stdout.write(`plan frozen: ${digest}\n`);
  process.stdout.write('冻结候选清单：\n');
  for (const c of plan.candidates) {
    process.stdout.write(`  ${c.id} ${c.delta}（${c.pod}）— ${c.rationale}\n`);
  }
  process.stdout.write(
    `授权范围：${plan.candidates.length} 候选 × 上限 ${plan.maxRounds} 轮 · 窗口 ${plan.window.start}–${plan.window.end} · 模式 ${plan.mode === 'auto' ? '--auto 无人值守' : '生产逐轮确认'}\n`,
  );
  process.stdout.write(`执行：ersi run --plan ${runId}${plan.mode === 'auto' ? ' --auto' : ''}\n`);
  return 0;
}

async function cmdRun(runId: string, auto: boolean): Promise<number> {
  const llmRsi = resolveLlmRsiPath();
  process.env.LLM_RSI = llmRsi;
  const runDir = runDirOf(llmRsi, runId);
  const plan = readPlan(llmRsi, runId);
  // I6：--auto 判据重查运行期档案（approve 后把 isolated 改成 false 必须能撤销无人值守）
  const profileNow = loadProfile(plan.target);
  if (auto && (plan.mode !== 'auto' || !profileNow.isolated)) {
    fail('--auto refused: production target requires per-round approval', 3);
  }
  try {
    await runLoop({ runDir, plan, auto, llmRsiPath: llmRsi });
  } catch (err) {
    fail(String(err instanceof Error ? err.message : err), 1);
  }
  const state = await loadState(runDir);
  if (state?.phase === 'paused') process.stdout.write(`paused (${state.paused?.reason}) — window 内 ersi resume ${runId} 续跑\n`);
  return 0;
}

async function cmdApproveRun(runId: string, round: string, digest: string): Promise<number> {
  const llmRsi = resolveLlmRsiPath();
  const runDir = runDirOf(llmRsi, runId);
  const plan = readPlan(llmRsi, runId);
  if (digest !== planDigest(plan)) fail('approve-run digest mismatch — approve what was frozen', 3);
  const roundDir = join(runDir, 'rounds', round);
  mkdirSync(roundDir, { recursive: true });
  writeFileSync(join(roundDir, 'approval.json'), `${JSON.stringify({ digest, approvedAt: new Date().toISOString() }, null, 2)}\n`);
  // 人工批准同时物化 llm-rsi 审批文件（per-round 模式的 apply 执行时 gate 复判需要）
  const approvalDir = join(homedir(), '.local', 'state', 'llm-rsi');
  mkdirSync(approvalDir, { recursive: true });
  writeFileSync(
    join(approvalDir, 'approval.json'),
    `${JSON.stringify({ action: 'apply-params', approvedBy: 'human', expiresAt: new Date(Date.now() + 60 * 60_000).toISOString() }, null, 2)}\n`,
  );
  process.stdout.write(`round ${round} approved\n`);
  return 0;
}

function printStatus(state: NonNullable<Awaited<ReturnType<typeof loadState>>>): void {
  const verdicts = state.rounds.map((r) => `R${r.round}:${r.candidateId}=${r.verdict ?? '?'}`).join(' ');
  process.stdout.write(`phase: ${state.phase} · round: ${state.round} · step: ${state.step} · queue: [${state.queue.join(',')}] · ${verdicts}\n`);
}

async function cmdStatus(runId?: string): Promise<number> {
  const llmRsi = resolveLlmRsiPath();
  const dir = runId ? runDirOf(llmRsi, runId) : await latestRunDir(llmRsi);
  if (!dir) fail('no run with state.json found — pass <run-id>', 2);
  const state = await loadState(dir);
  if (!state) fail(`no state.json in ${dir}`, 2);
  printStatus(state);
  return 0;
}

async function cmdWatch(runId: string | undefined, intervalMs: number): Promise<number> {
  const llmRsi = resolveLlmRsiPath();
  const dir = runId ? runDirOf(llmRsi, runId) : await latestRunDir(llmRsi);
  if (!dir) fail('no run with state.json found — pass <run-id>', 2);
  for (;;) {
    const state = await loadState(dir);
    if (!state) fail(`no state.json in ${dir}`, 2);
    printStatus(state);
    if (state.phase === 'completed' || state.phase === 'failed') return 0;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

async function cmdResume(runId: string): Promise<number> {
  const llmRsi = resolveLlmRsiPath();
  process.env.LLM_RSI = llmRsi;
  const runDir = runDirOf(llmRsi, runId);
  const plan = readPlan(llmRsi, runId);
  try {
    await runLoop({ runDir, plan, auto: plan.mode === 'auto', llmRsiPath: llmRsi });
  } catch (err) {
    fail(String(err instanceof Error ? err.message : err), 1);
  }
  return 0;
}

async function cmdReport(runId: string): Promise<number> {
  const llmRsi = resolveLlmRsiPath();
  const runDir = runDirOf(llmRsi, runId);
  const summary = await renderSummary(runDir);
  writeFileSync(join(runDir, 'SUMMARY.md'), summary);
  const { path } = await renderParetoHtml(runDir, llmRsi);
  process.stdout.write(`→ ${join(runDir, 'SUMMARY.md')}\n→ ${path}\n`);
  return 0;
}

// ---------------------------------------------------------------- entrypoint

async function main(): Promise<number> {
  const { positionals, values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      target: { type: 'string' },
      pi: { type: 'boolean' },
      candidates: { type: 'string' },
      'max-rounds': { type: 'string' },
      workload: { type: 'string' },
      plan: { type: 'string' },
      auto: { type: 'boolean' },
      interval: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true,
  });

  if (values.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (positionals.length === 0) {
    process.stdout.write(HELP);
    return 2;
  }

  const sub = positionals[0];
  const arg = (i: number) => positionals[i + 1];
  if (values['max-rounds'] !== undefined) {
    const n = Number(values['max-rounds']);
    if (!Number.isInteger(n) || n < 1) fail('--max-rounds must be a positive integer', 2);
  }
  switch (sub) {
    case 'doctor':
      return cmdDoctor();
    case 'plan':
      if (!values.target) fail('plan requires --target <name>', 2);
      return cmdPlan(values.target, !!values.pi, values.candidates, values.workload, Number(values['max-rounds'] ?? 3));
    case 'approve':
      if (!arg(0)) fail('approve requires <run-id>', 2);
      return cmdApprove(arg(0), values.workload, values['max-rounds'] ? Number(values['max-rounds']) : undefined);
    case 'run':
      if (!values.plan) fail('run requires --plan <run-id>', 2);
      return cmdRun(values.plan, !!values.auto);
    case 'approve-run':
      if (!arg(0) || !arg(1) || !arg(2)) fail('approve-run requires <run-id> <round> <digest>', 2);
      return cmdApproveRun(arg(0), arg(1), arg(2));
    case 'status':
      return cmdStatus(arg(0));
    case 'watch':
      return cmdWatch(arg(0), Number(values.interval ?? 2000));
    case 'resume':
      if (!arg(0)) fail('resume requires <run-id>', 2);
      return cmdResume(arg(0));
    case 'report':
      if (!arg(0)) fail('report requires <run-id>', 2);
      return cmdReport(arg(0));
    default:
      fail(`unknown command: ${sub}（ersi --help）`, 2);
  }
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    process.stderr.write(`ersi: ${err instanceof Error ? err.message : err}\n`);
    process.exit(1);
  });

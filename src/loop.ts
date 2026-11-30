// 循环驱动：固定流水线（filter → baseline → apply → candidate → judge → converge），
// 窗口预算暂停、轮级 checkpoint 恢复、两种审批模式。
// 远端命令全部经 runCli（可注入）；Pi 只写评判叙述（失败不影响判定）。

import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { classify, JudgeUnavailableError, toFinalVerdict, type ArmMetrics, type Side, type Verdict } from './judge.ts';
import { parseYamlLists, planDigest, validateCandidate, type Candidate, type Plan } from './plan.ts';
import { loadState, saveState, type RunState, type StepName } from './state.ts';
import { runCli, type CliResult } from './shell.ts';
import { runPi } from './pi.ts';
import { loadProfile, sha256Text } from './config.ts';
import { schedule } from './scheduler.ts';

const repoRoot = resolve(dirname(import.meta.dirname));
export const PREFILL_GAUGE = 'vllm:prefill_time_per_1000_uncached_tokens';

export type LoopDeps = {
  run: typeof runCli;
  now: () => Date;
  pi: typeof runPi;
  sleepMs?: number;
  approvalTimeoutMs?: number;
};

export class LoopError extends Error {}

/** 从 prom 文本提取单个 gauge 的值；无匹配 → undefined（不猜指标名）。 */
export function extractGauge(promText: string, family: string): number | undefined {
  const re = new RegExp(`^${family.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\{[^}]*\\})?\\s+([0-9.eE+-]+)\\s*$`, 'm');
  const m = re.exec(promText);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : undefined;
}

function timeToMin(t: string): number {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
}

function buildArm(bench: any, metrics: any, rawProm: string | null, side: Side, crossSideDegradationPct?: number): ArmMetrics {
  const total = bench.success?.total ?? 1;
  const ok = bench.success?.ok ?? total;
  const arm: ArmMetrics = {
    successRate: bench.success_rate ?? (total ? ok / total : 0),
    has5xx: /5\d\d/.test(JSON.stringify(bench.error_breakdown ?? '')),
    kvTransferFailures: metrics.kvTransfer?.failedTransfers ?? 0,
    preemptions: metrics.counters?.preemptions ?? 0,
    // llmrsi 适配器的 kvUsagePct 是百分比（0-100），M5 §3.2 硬底线阈值 0.85 是比率 → 换算同单位
    kvUsagePct: (metrics.cache?.kvUsagePct ?? 0) / 100,
    oom: false,
    missingFamilies: metrics.missingFamilies ?? [],
  };
  if (side === 'prefill' && rawProm != null) {
    const v = extractGauge(rawProm, PREFILL_GAUGE);
    if (v !== undefined) arm.prefillMsPer1k = v;
  }
  if (side === 'decode' && bench.tpot_ms?.p50 != null) arm.tpotMs = bench.tpot_ms.p50;
  if (crossSideDegradationPct !== undefined) arm.nonTargetSideDegradationPct = crossSideDegradationPct;
  return arm;
}

export async function runLoop(opts: {
  runDir: string;
  plan: Plan;
  auto: boolean;
  llmRsiPath: string;
  deps?: Partial<LoopDeps>;
}): Promise<void> {
  const deps: LoopDeps = {
    run: opts.deps?.run ?? runCli,
    now: opts.deps?.now ?? (() => new Date()),
    pi: opts.deps?.pi ?? runPi,
    sleepMs: opts.deps?.sleepMs ?? 10_000,
    approvalTimeoutMs: opts.deps?.approvalTimeoutMs ?? 300_000,
  };
  const env = { LLM_RSI: opts.llmRsiPath };

  const call = async (args: string[]): Promise<CliResult> => {
    const r = await deps.run({ bin: 'llmrsi', args, runDir: opts.runDir, env });
    if (r.truncated) throw new LoopError(`truncated output: llmrsi ${args.join(' ')}`);
    return r;
  };
  const wcall = async (args: string[]): Promise<CliResult> => {
    const r = await deps.run({ bin: 'wbterm', args, runDir: opts.runDir, env });
    if (r.truncated) throw new LoopError(`truncated output: wbterm ${args.join(' ')}`);
    return r;
  };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const exists = async (p: string) => {
    try {
      await stat(p);
      return true;
    } catch {
      return false;
    }
  };

  // 冻结计划以 runDir/plan.json 为准（in-memory 参数仅作入口对照）
  const storedPlanText = await readFile(join(opts.runDir, 'plan.json'), 'utf8');
  const plan: Plan = JSON.parse(storedPlanText);
  if (plan.runId !== opts.plan.runId) throw new LoopError('plan runId mismatch');
  const storedDigest = (await readFile(join(opts.runDir, 'plan.digest'), 'utf8')).trim();
  if (planDigest(plan) !== storedDigest) throw new LoopError('plan digest mismatch — plan.json was altered');
  if (opts.auto && plan.mode !== 'auto') throw new LoopError('--auto refused: target is not isolated');

  const profile = loadProfile(plan.target);
  const benchMinutes = profile.benchMinutes ?? 20;
  const roundBudgetMin = 2 * benchMinutes + 30;

  let state: RunState =
    (await loadState(opts.runDir)) ?? {
      runId: plan.runId,
      phase: 'running',
      round: 1,
      step: 'filter',
      queue: plan.candidates.map((c) => c.id),
      winsInARow: {},
      pendingConfirm: null,
      rounds: [],
      paused: null,
    };
  state.phase = 'running';

  try {
    // [filter] 一次性校验：yaml 哈希 + 候选复验（零远端动作）
    if (state.step === 'filter') {
      const yamlText = await readFile(join(opts.llmRsiPath, profile.llmRsiYaml), 'utf8');
      if (sha256Text(yamlText) !== plan.llmRsiYamlSha256) throw new LoopError('target yaml drift — re-approve the plan');
      const lists = parseYamlLists(yamlText);
      for (const c of plan.candidates) {
        const issues = validateCandidate(c, profile, lists);
        if (issues.length > 0) throw new LoopError(`candidate ${c.id} failed re-validation: ${issues[0].reason}`);
      }
      state.step = 'baseline';
      await saveState(opts.runDir, state);
    }

    while (state.queue.length > 0 && state.round <= plan.maxRounds) {
      // 窗口预算：整轮必须落在 [start, end] 内
      const nowMin = timeToMin(
        `${String(deps.now().getHours()).padStart(2, '0')}:${String(deps.now().getMinutes()).padStart(2, '0')}`,
      );
      const startMin = timeToMin(plan.window.start);
      const endMin = timeToMin(plan.window.end);
      if (nowMin < startMin || nowMin + roundBudgetMin > endMin) {
        state.phase = 'paused';
        state.paused = { reason: 'window' };
        await saveState(opts.runDir, state);
        return;
      }

      const candidateId = state.queue[0];
      const c = plan.candidates.find((x) => x.id === candidateId)!;
      const side: Side = c.pod === 'decode' ? 'decode' : 'prefill';
      const podName = profile.pods?.[c.pod] ?? c.pod;
      const roundDir = join(opts.runDir, 'rounds', String(state.round));
      await mkdir(roundDir, { recursive: true });

      const benchStep = async (arm: 'baseline' | 'candidate') => {
        const armDir = join(roundDir, arm);
        await mkdir(armDir, { recursive: true });
        const planRes = await call(['bench', 'plan', '--manifest', plan.workloadPath, '--script', '--json']);
        const planJson = JSON.parse(planRes.stdout);
        const remoteScript: string = planJson.remoteScript;
        const benchRunId: string = planJson.runId;
        const remoteDir: string = planJson.manifest?.client?.remoteDir ?? '/tmp';

        const gate = await call(['gate', 'loadgen']);
        if (gate.exitCode !== 0) throw new LoopError(`gate loadgen refused (exit ${gate.exitCode})`);

        await wcall(['exec', remoteScript]);
        const deadline = Date.now() + (benchMinutes + 5) * 60_000;
        let remoteResult = '';
        for (;;) {
          const poll = await wcall(['exec', `ls -t ${remoteDir}/${benchRunId}*.jsonl 2>/dev/null | head -1`]);
          remoteResult = poll.stdout.trim().split('\n').pop() ?? '';
          if (remoteResult) break;
          if (Date.now() > deadline) throw new LoopError('bench result did not appear before deadline');
          await sleep(deps.sleepMs!);
        }
        const localResult = join(armDir, 'remote-result.jsonl');
        await wcall(['files', 'download', remoteResult, localResult]);
        await call(['bench', 'record', '--manifest', plan.workloadPath, '--result', localResult, '--out', armDir, '--json']);
        await copyFile(join(armDir, `${benchRunId}.bench.json`), join(roundDir, `${arm}.bench.json`));

        const metricsRes = await call(['metrics', '--json']);
        await writeFile(join(roundDir, `${arm}.metrics.json`), metricsRes.stdout);
        if (side === 'prefill') {
          const rawRes = await wcall([
            'exec',
            `curl -s http://127.0.0.1:8000/metrics | grep -E '^vllm:prefill_time_per_1000_uncached_tokens'`,
          ]);
          await writeFile(join(roundDir, `${arm}.raw.prom`), rawRes.stdout);
        }
        return JSON.parse(await readFile(join(armDir, `${benchRunId}.bench.json`), 'utf8'));
      };

      const waitApproval = async (): Promise<boolean> => {
        if (plan.mode === 'auto') return true;
        const t0 = Date.now();
        for (;;) {
          if (await exists(join(roundDir, 'approval.json'))) return true;
          if (Date.now() - t0 > deps.approvalTimeoutMs!) return false;
          await sleep(deps.sleepMs!);
        }
      };

      const applyStatus = async (): Promise<string> => {
        if (!(await waitApproval())) return 'SKIPPED';
        const base = ['apply', '--target', plan.target, '--pod', podName, `--delta=${c.delta}`];
        const dry = await call([...base, '--dry-run', '--json', '--out', roundDir]);
        const digest: string | undefined = JSON.parse(dry.stdout).requestDigest;
        if (!digest) throw new LoopError('apply dry-run did not produce requestDigest');
        await call([...base, '--confirm-digest', digest, '--out', roundDir]);
        const applyJson = JSON.parse(await readFile(join(roundDir, 'apply.json'), 'utf8'));
        return applyJson.status;
      };

      // 逐步骤（幂等产物存在即跳过）
      if (state.step === 'baseline') {
        if (!(await exists(join(roundDir, 'baseline.bench.json')))) await benchStep('baseline');
        state.step = 'apply';
        await saveState(opts.runDir, state);
      }

      let applyRollback = false;
      let skipped = false;
      if (state.step === 'apply') {
        const st = await applyStatus();
        if (st === 'SKIPPED') skipped = true;
        else if (st === 'ROLLED-BACK' || st === 'FAILED-STOPPED') applyRollback = true;
        else if (st !== 'APPLIED') throw new LoopError(`apply terminal status unexpected: ${st}`);
        state.step = applyRollback || skipped ? 'converge' : 'candidate';
        await saveState(opts.runDir, state);
      }

      if (state.step === 'candidate') {
        if (!(await exists(join(roundDir, 'candidate.bench.json')))) await benchStep('candidate');
        state.step = 'judge';
        await saveState(opts.runDir, state);
      }

      let verdict: Verdict = 'ROLLBACK';
      if (state.step === 'judge') {
        const benchB = JSON.parse(await readFile(join(roundDir, 'baseline.bench.json'), 'utf8'));
        const benchC = JSON.parse(await readFile(join(roundDir, 'candidate.bench.json'), 'utf8'));
        const metricsB = JSON.parse(await readFile(join(roundDir, 'baseline.metrics.json'), 'utf8'));
        const metricsC = JSON.parse(await readFile(join(roundDir, 'candidate.metrics.json'), 'utf8'));
        const rawB = side === 'prefill' ? await readFile(join(roundDir, 'baseline.raw.prom'), 'utf8') : null;
        const rawC = side === 'prefill' ? await readFile(join(roundDir, 'candidate.raw.prom'), 'utf8') : null;

        // 非目标侧核心延迟对比（prefill 改动看 decode TPOT；decode 改动看 TTFT）
        const crossMetric = side === 'prefill' ? 'tpot_ms' : 'ttft_ms';
        let crossSideDegradationPct: number | undefined;
        if (benchB[crossMetric]?.p50 != null && benchC[crossMetric]?.p50 != null) {
          crossSideDegradationPct = ((benchC[crossMetric].p50 - benchB[crossMetric].p50) / benchB[crossMetric].p50) * 100;
        }
        const armB = buildArm(benchB, metricsB, rawB, side);
        const armC = buildArm(benchC, metricsC, rawC, side, crossSideDegradationPct);
        const r = classify(armB, armC, side, plan.thresholds, c.engramClass);
        const wins = state.winsInARow[c.id] ?? 0;
        const adoptPct =
          side === 'prefill'
            ? c.engramClass
              ? plan.thresholds.adopt.engramPct
              : plan.thresholds.adopt.prefillPct
            : plan.thresholds.adopt.decodePct;
        const improvePct = -r.deltas[0].pctChange;
        verdict = toFinalVerdict(r.verdict, wins, plan.thresholds.confirmRuns, improvePct, adoptPct);
        await writeFile(
          join(roundDir, 'judge.json'),
          `${JSON.stringify({ verdict, rule: r.rule, deltas: r.deltas, winsInARow: wins }, null, 2)}\n`,
        );
        // Pi 只写叙述；失败不影响确定性判定
        let narrative = '';
        try {
          const piRes = await deps.pi({
            sessionId: `ersi-judge-${plan.runId}-${state.round}`,
            prompt: `读 ${roundDir} 下的 judge.json 与双臂 bench/metrics 产物，按系统提示写本轮评判叙述。`,
            systemPromptFile: join(repoRoot, 'src', 'prompts', 'judge.md'),
            cwd: roundDir,
            timeoutMs: 300_000,
            logDir: join(roundDir, 'pilogs'),
          });
          if (piRes.ok) narrative = String(piRes.output ?? '');
        } catch {
          // 叙述缺失不失败轮次
        }
        await writeFile(join(roundDir, 'decision.md'), `# Round ${state.round} 判定\n\nverdict: ${verdict}\nrule: ${r.rule}\n\n${narrative}\n`);
        state.step = 'converge';
        await saveState(opts.runDir, state);
      }

      if (state.step === 'converge') {
        let restored = false;
        let finalVerdict = verdict;
        if (skipped) {
          finalVerdict = 'SKIPPED' as Verdict;
        } else if (applyRollback) {
          finalVerdict = 'ROLLBACK';
        } else if (verdict !== 'ACCEPT' && verdict !== 'STRONG_ACCEPT') {
          // 恢复基线：apply 备份原件经 wbterm 重启 + 健康门
          const beforeScript = await readFile(join(roundDir, 'script.before.sh'), 'utf8');
          await wcall(['exec', beforeScript]);
          const health = await call(['health']);
          if (health.exitCode !== 0) throw new LoopError('health check failed after restore');
          restored = true;
        }
        state.rounds.push({ round: state.round, candidateId: candidateId, verdict: finalVerdict, restored });
        if (skipped) {
          state.queue = state.queue.filter((id) => id !== candidateId);
        } else {
          const next = schedule(
            { queue: state.queue, winsInARow: state.winsInARow, pendingConfirm: state.pendingConfirm },
            candidateId,
            finalVerdict,
          );
          state.queue = next.queue;
          state.winsInARow = next.winsInARow;
          state.pendingConfirm = next.pendingConfirm;
        }
        state.round += 1;
        state.step = 'baseline';
        await saveState(opts.runDir, state);
      }
    }

    state.phase = 'completed';
    state.paused = null;
    await saveState(opts.runDir, state);
  } catch (err) {
    state.phase = 'failed';
    await saveState(opts.runDir, state).catch(() => {});
    throw err;
  }
}

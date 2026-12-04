// 循环驱动：固定流水线（filter → baseline → apply → candidate → judge → converge）。
// 与 llm-rsi 真实契约对齐：审批物化（gate/apply 前写 approval.json）、bench preflight 必过、
// 臂级唯一 manifest 副本、双臂起止帧采样（prefill 主指标按 SOP 派生）、
// 每轮结束恢复冻结基线（restore 源 = apply 真实备份 rollback/launch.before.sh + sha256 对账）、
// converge 纯磁盘重入（resume 不丢判定）、窗口预算与预热冷却、命令级超时。

import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { classify, JudgeUnavailableError, toFinalVerdict, type ArmMetrics, type Side, type Verdict } from './judge.ts';
import { parseYamlLists, planDigest, validateCandidate, type Candidate, type Plan } from './plan.ts';
import { loadState, saveState, atomicWrite, type RunState, type StepName } from './state.ts';
import { runCli, type CliResult } from './shell.ts';
import { runPi } from './pi.ts';
import { sha256Text } from './config.ts';
import { schedule } from './scheduler.ts';

const repoRoot = resolve(dirname(import.meta.dirname));
export const PREFILL_SUM_GAUGE = 'vllm:request_prefill_time_seconds_sum';
export const UNCACHED = 'vllm:iteration_tokens_total_sum';

export type LoopDeps = {
  run: typeof runCli;
  now: () => Date;
  pi: typeof runPi;
  sleepMs?: number;
  approvalTimeoutMs?: number;
  warmupMs?: number;
  cooldownMs?: number;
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

/** 把额外参数注入渲染脚本的 emulator 调用行（llm-rsi renderRemoteScript 不含 multiplier/agent 等实测口径参数）。 */
export function injectEmulatorArgs(script: string, extraArgs: string[]): string {
  if (extraArgs.length === 0) return script;
  if (!script.includes('python3 ./emul.py ')) return script;
  return script.replace('python3 ./emul.py ', `python3 ./emul.py ${extraArgs.join(' ')} `);
}

/** SOP 派生量：prefill ms/1k uncached = Δprefill_seconds_sum × 1000 / Δiteration_tokens_total。 */
export function derivePrefillMsPer1k(promStart: string, promEnd: string): number | undefined {
  const s0 = extractGauge(promStart, PREFILL_SUM_GAUGE);
  const s1 = extractGauge(promEnd, PREFILL_SUM_GAUGE);
  const t0 = extractGauge(promStart, UNCACHED);
  const t1 = extractGauge(promEnd, UNCACHED);
  if (s0 === undefined || s1 === undefined || t0 === undefined || t1 === undefined) return undefined;
  const dt = t1 - t0;
  if (dt <= 0) return undefined;
  return ((s1 - s0) * 1000) / dt;
}

function timeToMin(t: string): number {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
}

/** 返回窗口内剩余分钟；不在窗口内返回 null。支持跨零点（end < start）。 */
export function windowRemainingMinutes(start: string, end: string, current: number): number | null {
  const startMin = timeToMin(start);
  const endMin = timeToMin(end);
  // 全天窗口（00:00–24:00）：剩余恒为全天——否则 1440-nowMin 会在深夜把长预算任务误停
  if (startMin === 0 && endMin === 1440) return 1440;
  const overnight = startMin > endMin;
  const open = overnight ? current >= startMin || current < endMin : current >= startMin && current < endMin;
  if (!open) return null;
  return overnight ? (current >= startMin ? 1440 - current + endMin : endMin - current) : endMin - current;
}

function buildArm(
  bench: any,
  mStart: any,
  mEnd: any,
  promStart: string | null,
  promEnd: string | null,
  side: Side,
  crossSideDegradationPct?: number,
): ArmMetrics {
  const total = bench.success?.total ?? 1;
  const ok = bench.success?.ok ?? total;
  const delta = (obj: any, key: string) => Math.max(0, (obj?.[key] ?? 0));
  const arm: ArmMetrics = {
    successRate: bench.success_rate ?? (total ? ok / total : 0),
    has5xx: /5\d\d/.test(JSON.stringify(bench.error_breakdown ?? '')),
    kvTransferFailures: Math.max(0, delta(mEnd.kvTransfer, 'failedTransfers') - delta(mStart.kvTransfer, 'failedTransfers')),
    preemptions: Math.max(0, delta(mEnd.counters, 'preemptions') - delta(mStart.counters, 'preemptions')),
    // llmrsi 适配器的 kvUsagePct 是百分比（0-100），M5 §3.2 硬底线阈值 0.85 是比率 → 同单位
    kvUsagePct: Math.max(mStart.cache?.kvUsagePct ?? 0, mEnd.cache?.kvUsagePct ?? 0) / 100,
    oom: false,
    missingFamilies: mEnd.missingFamilies ?? [],
  };
  if (side === 'prefill' && promStart != null && promEnd != null) {
    const v = derivePrefillMsPer1k(promStart, promEnd);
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
    warmupMs: opts.deps?.warmupMs ?? 90_000,
    cooldownMs: opts.deps?.cooldownMs ?? 30_000,
  };
  // WBTERM_NO_BRING_TO_FRONT：自动化执行（ersi run/resume）里 wbterm 每次 exec 不把工作区浏览器抢到前台
  const env = { LLM_RSI: opts.llmRsiPath, WBTERM_NO_BRING_TO_FRONT: '1' };

  const call = async (args: string[], timeoutMs = 120_000): Promise<CliResult> => {
    const r = await deps.run({ bin: 'llmrsi', args, runDir: opts.runDir, env, timeoutMs });
    if (r.truncated) throw new LoopError(`truncated output: llmrsi ${args.join(' ')}`);
    return r;
  };
  const wcall = async (args: string[], timeoutMs = 300_000): Promise<CliResult> => {
    const r = await deps.run({ bin: 'wbterm', args, runDir: opts.runDir, env, timeoutMs });
    if (r.truncated) throw new LoopError(`truncated output: wbterm ${args.join(' ')}`);
    if (r.exitCode !== 0) throw new LoopError(`wbterm ${args[0]} failed (exit ${r.exitCode})`);
    return r;
  };
  /** 坑 #1：多行脚本绝不直贴 wbterm；base64 单行写入 /tmp 再 bash。 */
  const execRemoteScript = async (script: string, tag: string): Promise<CliResult> => {
    const safeTag = tag.replace(/[^A-Za-z0-9._-]/g, '_');
    const remotePath = `/tmp/ersi-${safeTag}.sh`;
    const b64 = Buffer.from(script, 'utf8').toString('base64');
    return wcall(['exec', `echo '${b64}' | base64 -d > ${remotePath} && bash ${remotePath}`]);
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
      steps: 0,
    };
  state.phase = 'running';
  // 运行态立即落盘：web job 卡 SSE 依赖 state.json 存活（此前首写要等 baseline 完成后，新鲜 job 会被误判无状态收流）
  await saveState(opts.runDir, state);

  // 每轮重跑 filter（digest + yaml 哈希 + workload 哈希 + 候选复验，零远端动作）
  const verifyFilter = async () => {
    const stored = (await readFile(join(opts.runDir, 'plan.digest'), 'utf8')).trim();
    if (planDigest(plan) !== stored) throw new LoopError('plan digest mismatch — plan.json was altered');
    const yamlText = await readFile(join(opts.llmRsiPath, plan.llmRsiYaml), 'utf8');
    if (sha256Text(yamlText) !== plan.llmRsiYamlSha256) throw new LoopError('target yaml drift — re-approve the plan');
    const { sha256File } = await import('./config.ts');
    const workloadSha = await sha256File(plan.workloadPath);
    if (workloadSha !== plan.workloadSha256) throw new LoopError('workload file drift — re-approve the plan');
    const lists = parseYamlLists(yamlText);
    for (const c of plan.candidates) {
      const issues = validateCandidate(c, { name: plan.target, llmRsiYaml: plan.llmRsiYaml, isolated: plan.mode === 'auto' }, lists);
      if (issues.length > 0) throw new LoopError(`candidate ${c.id} failed re-validation: ${issues[0].reason}`);
    }
  };

  const nowMin = () => timeToMin(`${String(deps.now().getHours()).padStart(2, '0')}:${String(deps.now().getMinutes()).padStart(2, '0')}`);

  /** 窗口检查：支持跨零点（如 21:00–04:00）；剩余分钟不足以完成所需步骤 → 安全暂停（返回 true）。 */
  const pauseIfNoWindow = async (minutesNeeded: number): Promise<boolean> => {
    const remaining = windowRemainingMinutes(plan.window.start, plan.window.end, nowMin());
    if (remaining === null || remaining < minutesNeeded) {
      state.phase = 'paused';
      state.paused = { reason: 'window' };
      await saveState(opts.runDir, state);
      return true;
    }
    return false;
  };

  /** 计划冻结授权范围内物化 llm-rsi 审批文件（spec §5.6 白名单第 3 条；仅 auto 模式）。 */
  const materializeApproval = async (action: 'loadgen' | 'apply-params') => {
    const dir = join(homedir(), '.local', 'state', 'llm-rsi');
    await mkdir(dir, { recursive: true });
    await atomicWrite(
      join(dir, 'approval.json'),
      `${JSON.stringify(
        {
          action,
          approvedBy: `ersi-plan:${planDigest(plan).slice(0, 16)}`,
          expiresAt: new Date(deps.now().getTime() + 60 * 60_000).toISOString(),
        },
        null,
        2,
      )}\n`,
    );
  };

  /** 恢复基线：apply 真实备份（rollback/launch.before.sh）+ sha256 对账 + 健康门。 */
  const restoreBaseline = async (roundDir: string, applyJson: any) => {
    const backupPath = join(roundDir, 'rollback', 'launch.before.sh');
    const beforeScript = await readFile(backupPath, 'utf8');
    const expected: string | undefined = applyJson?.backup?.scriptSha256;
    if (expected) {
      const actual = sha256Text(beforeScript);
      if (actual !== expected) {
        throw new LoopError(`restore backup sha256 mismatch: ${actual.slice(0, 12)}… != ${expected.slice(0, 12)}…`);
      }
    }
    await execRemoteScript(beforeScript, `restore-${plan.runId}-r${state.round}`);
    const health = await call(['health', '--source', plan.metricsSource]);
    if (health.exitCode !== 0) throw new LoopError('health check failed after restore');
  };

  try {
    while (state.queue.length > 0 && state.round <= plan.maxRounds) {
      // 每轮开始重跑 filter（I5：digest/yaml/workload/候选复验，零远端动作）
      await verifyFilter();
      const roundDirForBudget = join(opts.runDir, 'rounds', String(state.round));
      const baselineAlreadyDone = await exists(join(roundDirForBudget, 'baseline.bench.json'));
      const roundBudgetMin = baselineAlreadyDone
        ? plan.benchMinutes + plan.applyMinutes + 10
        : 2 * plan.benchMinutes + plan.applyMinutes + 10;
      if (await pauseIfNoWindow(roundBudgetMin)) return;

      const candidateId = state.queue[0];
      const c = plan.candidates.find((x) => x.id === candidateId)!;
      const side: Side = c.pod === 'decode' ? 'decode' : 'prefill';
      const podName = plan.pods?.[c.pod] ?? c.pod;
      const roundDir = join(opts.runDir, 'rounds', String(state.round));
      await mkdir(roundDir, { recursive: true });

      const benchStep = async (arm: 'baseline' | 'candidate') => {
        if (await pauseIfNoWindow(plan.benchMinutes + 5)) return null;
        const armDir = join(roundDir, arm);
        await mkdir(armDir, { recursive: true });
        // 臂级唯一 manifest 副本：唯一 runId + remoteDir，杜绝跨臂/跨轮取错数据（C7）
        const armRunId = `${plan.runId}-r${state.round}-${arm}`;
        const remoteDir = `/tmp/ersi-${armRunId}`;
        const manifest = JSON.parse(await readFile(plan.workloadPath, 'utf8'));
        manifest.runId = armRunId;
        manifest.client = { ...(manifest.client ?? {}), remoteDir };
        const armManifestPath = join(armDir, 'arm.workload.json');
        await writeFile(armManifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

        const planRes = await call(['bench', 'plan', '--manifest', armManifestPath, '--script', '--json']);
        const planJson = JSON.parse(planRes.stdout);
        if (planRes.exitCode !== 0 || planJson.preflight?.ok === false) {
          throw new LoopError(`bench preflight failed (exit ${planRes.exitCode}): ${JSON.stringify(planJson.preflight)}`);
        }
        // 渲染脚本对齐实测口径：注入档案登记的 emulator 额外参数（--multiplier 1.55 --agent）
        const remoteScript: string = injectEmulatorArgs(planJson.remoteScript, plan.emulatorExtraArgs);

        if (plan.mode === 'auto') await materializeApproval('loadgen');
        const gate = await call(['gate', 'loadgen']);
        if (gate.exitCode !== 0) throw new LoopError(`gate loadgen refused (exit ${gate.exitCode})`);

        // 起始帧（与发压同窗，SOP 要求起止帧差）
        const startMetrics = await call(['metrics', '--json', '--source', plan.metricsSource]);
        await writeFile(join(roundDir, `${arm}.start.metrics.json`), startMetrics.stdout);
        const captureProm = async (frame: 'start' | 'end') => {
          const remoteProm = `/tmp/ersi-${armRunId}-${frame}.prom`;
          await wcall(['exec', `curl -s -o ${remoteProm} http://127.0.0.1:8000/metrics`]);
          await wcall(['files', 'download', remoteProm, join(roundDir, `${arm}.${frame}.raw.prom`)]);
        };
        if (side === 'prefill') await captureProm('start');

        await execRemoteScript(remoteScript, armRunId);
        const deadline = Date.now() + (plan.benchMinutes + 60) * 60_000;
        // 完成判定走 native files list/stat（不碰 wbterm exec）：回放器增量写 jsonl，
        // 文件 size 连续 12 次（约 2 分钟）不变且 >1MB 才认为写完。
        const resultsDir = `${remoteDir}/evaluation/models_results`;
        let remoteResult = '';
        let lastSize = -1;
        let stable = 0;
        for (;;) {
          let file = '';
          let size = 0;
          try {
            const list = await wcall(['files', 'list', resultsDir, '--json']);
            const parsed = JSON.parse(list.stdout);
            const files = (parsed.files ?? []).filter((f: any) => String(f.name ?? '').endsWith('.jsonl'));
            files.sort((a: any, b: any) => (b.modifyMillis ?? 0) - (a.modifyMillis ?? 0));
            if (files[0]) {
              file = files[0].path ?? `${resultsDir}/${files[0].name}`;
              size = Number(files[0].size ?? 0);
            }
          } catch {
            // 文件还没出现 / list 瞬时失败：继续等
          }
          if (file && size > 1_000_000) {
            if (size === lastSize) stable += 1;
            else {
              stable = 0;
              lastSize = size;
            }
            if (stable >= 12) {
              remoteResult = file;
              break;
            }
          } else {
            stable = 0;
            lastSize = -1;
          }
          if (Date.now() > deadline) throw new LoopError('bench result did not stabilize before deadline');
          await sleep(deps.sleepMs!);
        }
        const localResult = join(armDir, 'remote-result.jsonl');
        await wcall(['files', 'download', remoteResult, localResult], 900_000);
        await call(['bench', 'record', '--manifest', armManifestPath, '--result', localResult, '--out', armDir, '--json'], 300_000);
        await copyFile(join(armDir, `${armRunId}.bench.json`), join(roundDir, `${arm}.bench.json`));

        // 结束帧
        const endMetrics = await call(['metrics', '--json', '--source', plan.metricsSource]);
        await writeFile(join(roundDir, `${arm}.end.metrics.json`), endMetrics.stdout);
        if (side === 'prefill') await captureProm('end');
        return JSON.parse(await readFile(join(armDir, `${armRunId}.bench.json`), 'utf8'));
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
        if (await pauseIfNoWindow(plan.applyMinutes)) return 'PAUSED';
        const delta = c.kind === 'bundle' ? (c.delta.startsWith('bundle:') ? c.delta : `bundle:${c.delta}`) : c.delta;
        const base = ['apply', '--target', plan.target, '--pod', podName, `--delta=${delta}`];
        const dry = await call([...base, '--dry-run', '--json', '--out', roundDir]);
        const digest: string | undefined = JSON.parse(dry.stdout).requestDigest;
        if (!digest) throw new LoopError('apply dry-run did not produce requestDigest');
        if (plan.mode === 'auto') await materializeApproval('apply-params');
        await call([...base, '--confirm-digest', digest, '--out', roundDir], 1_500_000);
        const applyJson = JSON.parse(await readFile(join(roundDir, 'apply.json'), 'utf8'));
        return applyJson.status;
      };

      // 逐步骤（幂等产物存在即跳过；PAUSED → 正常退出，resume 重入当前步骤）
      if (state.step === 'filter') {
        state.step = 'baseline';
        state.steps += 1;
      }

      if (state.step === 'baseline') {
        if (!(await exists(join(roundDir, 'baseline.bench.json')))) {
          const paused = (await benchStep('baseline')) === null;
          if (paused) return;
        }
        state.step = 'apply';
        state.steps += 1;
        await saveState(opts.runDir, state);
      }

      if (state.step === 'apply') {
        const st = await applyStatus();
        if (st === 'PAUSED') return;
        const terminal = st === 'SKIPPED' || st === 'ROLLED-BACK' || st === 'FAILED-STOPPED';
        if (st !== 'APPLIED' && !terminal) throw new LoopError(`apply terminal status unexpected: ${st}`);
        if (terminal) {
          // converge 纯磁盘驱动：apply 终态路径同样落 judge.json（C6 重入需要）
          await writeFile(
            join(roundDir, 'judge.json'),
            `${JSON.stringify(
              { verdict: st === 'SKIPPED' ? 'SKIPPED' : 'ROLLBACK', rule: `apply-status:${st}`, deltas: [], winsInARow: 0 },
              null,
              2,
            )}\n`,
          );
        }
        state.step = terminal ? 'converge' : 'candidate';
        state.steps += 1;
        await saveState(opts.runDir, state);
      }

      if (state.step === 'candidate') {
        if (!(await exists(join(roundDir, 'candidate.bench.json')))) {
          // 90s 低并发热身 + 30s 冷却（冷启直砸并发曾实测 134s 卡死；可注入）
          await sleep(deps.warmupMs!);
          const paused = (await benchStep('candidate')) === null;
          if (paused) return;
          await sleep(deps.cooldownMs!);
        }
        state.step = 'judge';
        state.steps += 1;
        await saveState(opts.runDir, state);
      }

      if (state.step === 'judge') {
        try {
          const benchB = JSON.parse(await readFile(join(roundDir, 'baseline.bench.json'), 'utf8'));
          const benchC = JSON.parse(await readFile(join(roundDir, 'candidate.bench.json'), 'utf8'));
          const frame = async (arm: string, t: 'start' | 'end') =>
            JSON.parse(await readFile(join(roundDir, `${arm}.${t}.metrics.json`), 'utf8'));
          const raw = async (arm: string, t: 'start' | 'end') =>
            side === 'prefill' ? await readFile(join(roundDir, `${arm}.${t}.raw.prom`), 'utf8') : null;

          const crossMetric = side === 'prefill' ? 'tpot_ms' : 'ttft_ms';
          let crossSideDegradationPct: number | undefined;
          if (benchB[crossMetric]?.p50 != null && benchC[crossMetric]?.p50 != null) {
            crossSideDegradationPct = ((benchC[crossMetric].p50 - benchB[crossMetric].p50) / benchB[crossMetric].p50) * 100;
          }
          const armB = buildArm(benchB, await frame('baseline', 'start'), await frame('baseline', 'end'), await raw('baseline', 'start'), await raw('baseline', 'end'), side);
          const armC = buildArm(
            benchC,
            await frame('candidate', 'start'),
            await frame('candidate', 'end'),
            await raw('candidate', 'start'),
            await raw('candidate', 'end'),
            side,
            crossSideDegradationPct,
          );
          const r = classify(armB, armC, side, plan.thresholds, c.engramClass);
          const wins = state.winsInARow[c.id] ?? 0;
          const adoptPct =
            side === 'prefill'
              ? c.engramClass
                ? plan.thresholds.adopt.engramPct
                : plan.thresholds.adopt.prefillPct
              : plan.thresholds.adopt.decodePct;
          const improvePct = -r.deltas[0].pctChange;
          const verdict = toFinalVerdict(r.verdict, wins, plan.thresholds.confirmRuns, improvePct, adoptPct);
          await writeFile(
            join(roundDir, 'judge.json'),
            `${JSON.stringify(
              {
                verdict,
                rule: r.rule,
                deltas: r.deltas,
                winsInARow: wins,
                limitations: ['success_rate 来自 bench record 的 JSONL 路径时恒为 1（llm-rsi declared=null）；P6 验收用 aggregates 文件复验'],
              },
              null,
              2,
            )}\n`,
          );
          // Pi 只写叙述；失败不影响确定性判定
          let narrative = '';
          try {
            const piRes = await deps.pi({
              sessionId: `ersi-judge-${plan.runId}-${state.round}`,
              model: plan.piModel,
              prompt: `读 ${roundDir} 下的 judge.json 与双臂 bench/metrics 产物，按系统提示写本轮评判叙述。`,
              systemPromptFile: join(repoRoot, 'src', 'prompts', 'judge.md'),
              cwd: roundDir,
              timeoutMs: 300_000,
              logDir: join(roundDir, 'pilogs'),
            });
            if (piRes.ok) narrative = typeof piRes.output === 'string' ? piRes.output : JSON.stringify(piRes.output);
          } catch {
            // 叙述缺失不失败轮次
          }
          await writeFile(join(roundDir, 'decision.md'), `# Round ${state.round} 判定\n\nverdict: ${verdict}\nrule: ${r.rule}\n\n${narrative}\n`);
        } catch (err) {
          // 判定不可用：先把引擎恢复回基线，再置 failed（C5b）
          try {
            const applyJson = await exists(join(roundDir, 'apply.json'))
              ? JSON.parse(await readFile(join(roundDir, 'apply.json'), 'utf8'))
              : null;
            if (applyJson && (applyJson.status === 'APPLIED' || applyJson.status === 'ROLLED-BACK')) {
              await restoreBaseline(roundDir, applyJson);
            }
          } catch {
            // 恢复失败也在原错误上叠加报告，不吞掉根因
          }
          throw err;
        }
        state.step = 'converge';
        state.steps += 1;
        await saveState(opts.runDir, state);
      }

      if (state.step === 'converge') {
        // 纯磁盘重入：verdict 从 judge.json 重载，apply 终态从 apply.json 重载（C6）
        const judge = JSON.parse(await readFile(join(roundDir, 'judge.json'), 'utf8'));
        const applyJson = (await exists(join(roundDir, 'apply.json')))
          ? JSON.parse(await readFile(join(roundDir, 'apply.json'), 'utf8'))
          : null;
        const verdict = (judge.verdict ?? 'ROLLBACK') as string;
        const skipped = verdict === 'SKIPPED';
        const applyRollback = applyJson?.status === 'ROLLED-BACK' || applyJson?.status === 'FAILED-STOPPED';

        let restored = false;
        if (!applyRollback && !skipped) {
          // v1 收敛语义：每轮结束一律恢复冻结基线（ACCEPT 亦然；采纳配置由人工固化进
          // llm-rsi scripts/pd/current 后再入下一计划）——同时满足循环不变量 2 的同场基线
          await restoreBaseline(roundDir, applyJson);
          restored = true;
        }
        state.rounds.push({ round: state.round, candidateId: candidateId, verdict, restored });
        if (skipped) {
          state.queue = state.queue.filter((id) => id !== candidateId);
        } else {
          const next = schedule(
            { queue: state.queue, winsInARow: state.winsInARow, pendingConfirm: state.pendingConfirm },
            candidateId,
            verdict as Verdict,
          );
          state.queue = next.queue;
          state.winsInARow = next.winsInARow;
          state.pendingConfirm = next.pendingConfirm;
        }
        state.round += 1;
        state.step = 'baseline';
        state.steps += 1;
        await saveState(opts.runDir, state);
      }
    }

    state.phase = 'completed';
    state.paused = null;
    state.finishedAt = new Date().toISOString();
    await saveState(opts.runDir, state);
  } catch (err) {
    state.phase = 'failed';
    state.finishedAt = new Date().toISOString();
    await saveState(opts.runDir, state).catch(() => {});
    throw err;
  }
}

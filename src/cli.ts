// E-RSI CLI：命令面（plan/approve/run/approve-run/status/watch/resume/report/doctor）。
// 退出码：0 成功（含 window paused）/ 1 运行失败 / 2 输入非法 / 3 闸门拒绝。
// 凭据只读 ~/.local/state/llm-rsi/*.json，doctor 不回显任何值。
// plan/approve/status/report 的命令体在 src/ops.ts（web 层共用），此处只做参数组装与呈现。

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadProfile, resolveLlmRsiPath } from './config.ts';
import { runLoop, LoopError } from './loop.ts';
import { planDigest } from './plan.ts';
import { loadState } from './state.ts';
import { OpsError, latestRunDir, opsApprove, opsPlan, opsReport, opsStatus, readPlan, runDirOf, type OpsStatusResult } from './ops.ts';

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
  ersi web [--host 127.0.0.1] [--port 8376] [--token <t>] [--state-root <dir>]
      chat 式 Web 操作台（提计划/改草稿/批准/执行/报告）；非 loopback 绑定必须配置 token

Exit codes: 0 ok（含 window paused）/ 1 run failure / 2 invalid input / 3 gate refused
`;

function fail(msg: string, code: 1 | 2 | 3): never {
  process.stderr.write(`ersi: ${msg}\n`);
  process.exit(code);
}

/** OpsError 转 CLI 退出码；其余异常原样抛出。 */
function opWrap(fn: () => Promise<unknown>): Promise<unknown> {
  return fn().catch((e: unknown) => {
    if (e instanceof OpsError) fail(e.message, e.code);
    throw e;
  });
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

async function cmdPlan(target: string, piMode: boolean, candidatesFile: string | undefined, workload: string | undefined, maxRounds: number): Promise<number> {
  await opWrap(async () => {
    const res = await opsPlan({ target, piMode, candidatesFile, workload, maxRounds });
    for (const line of res.logs) process.stdout.write(`${line}\n`);
  });
  return 0;
}

async function cmdApprove(runId: string, workload: string | undefined, maxRounds: number | undefined): Promise<number> {
  await opWrap(async () => {
    const res = await opsApprove({ runId, workload, maxRounds });
    for (const line of res.logs) process.stdout.write(`${line}\n`);
  });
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

function printStatus(state: OpsStatusResult): void {
  const verdicts = state.rounds.map((r) => `R${r.round}:${r.candidateId}=${r.verdict ?? '?'}`).join(' ');
  process.stdout.write(`phase: ${state.phase} · round: ${state.round} · step: ${state.step} · queue: [${state.queue.join(',')}] · ${verdicts}\n`);
}

async function cmdStatus(runId: string | undefined): Promise<number> {
  const state = (await opWrap(() => opsStatus(runId))) as OpsStatusResult | null;
  if (!state) fail('no run with state.json found — pass <run-id>', 2);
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
    printStatus({ ...state, runId: dir.split('/').pop()! });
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
  await opWrap(async () => {
    const { summaryPath, paretoPath } = await opsReport(runId);
    process.stdout.write(`→ ${summaryPath}\n→ ${paretoPath}\n`);
  });
  return 0;
}

async function cmdWeb(host: string | undefined, port: string | undefined, token: string | undefined, stateRoot: string | undefined): Promise<number> {
  const { launchWeb } = await import('./web/launch.ts');
  let res;
  try {
    res = await launchWeb({
      host,
      port: port === undefined ? undefined : Number(port),
      token,
      stateRoot,
    });
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e), 2);
  }
  process.stdout.write(`web console: ${res.url}\n`);
  if (!res.openMode) process.stdout.write(`boot token: ${res.bootToken}\n`);
  process.stdout.write(`state root: ${res.stateRoot}\n`);
  const shutdown = () => {
    // 活跃连接（含长连 SSE）立即断开；2s 兜底强退；job 为 detached 不受影响
    res.server.closeAllConnections?.();
    const force = setTimeout(() => process.exit(0), 2000);
    force.unref?.();
    res.server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  await new Promise(() => {}); // 常驻：信号触发优雅停机（job 为 detached 不受影响）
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
      host: { type: 'string' },
      port: { type: 'string' },
      token: { type: 'string' },
      'state-root': { type: 'string' },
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
    case 'web':
      return cmdWeb(values.host, values.port, values.token, values['state-root']);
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

// web ops 端点逻辑：draft/gate/approve/run/resume/status。
// 核心不变式：一切使计划冻结、执行启动的操作必须经 HMAC gate（浏览器签发）；
// approve 还带内容绑定（draft 哈希重算，渲染后被改 → 409 强制重新确认）；
// run/resume 的 gate 绑定 plan.json 原文哈希（冻结计划即授权范围的物化）。

import type { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveLlmRsiPath, sha256Text } from '../config.ts';
import { OpsError, experimentsDir, listPendingRuns, opsApprove, opsStatus, readDraft, readPlan } from '../ops.ts';
import type { BootSecrets } from './auth.ts';
import { issueGate, verifyGate, type GateOp } from './gate.ts';
import { pidAlive, startJob } from './jobs.ts';
import { loadWebIndex } from './webstate.ts';

export const GATE_TTL_MS = 10 * 60_000;

export function validateRunId(runId: string): boolean {
  if (runId === '.' || runId === '..') return false;
  return /^[A-Za-z0-9._-]{1,100}$/.test(runId);
}

export type WebOpsCtx = {
  stateRoot: string;
  secrets: BootSecrets;
  now: () => number;
  spawnImpl?: typeof spawn;
};

export type OpResult = { status: number; json?: unknown };

export function mapOpsError(e: unknown): OpResult {
  if (e instanceof OpsError) {
    return { status: e.code === 2 ? 400 : e.code === 3 ? 403 : 500, json: { error: e.message } };
  }
  return { status: 500, json: { error: e instanceof Error ? e.message : String(e) } };
}

export async function opDraft(runId: string): Promise<OpResult> {
  if (!validateRunId(runId)) return { status: 400, json: { error: 'invalid run-id' } };
  try {
    const d = readDraft(resolveLlmRsiPath(), runId);
    return { status: 200, json: { runId, md: d.md, keptIds: d.keptIds, payloadHash: sha256Text(d.md), draft: d.draft } };
  } catch (e) {
    return mapOpsError(e);
  }
}

export function opGate(ctx: WebOpsCtx, body: { op?: string; runId?: string; payloadHash?: string }): OpResult {
  const op = body.op as GateOp;
  if (!['approve', 'run', 'resume'].includes(op)) return { status: 400, json: { error: 'invalid op' } };
  if (!body.runId || !validateRunId(body.runId)) return { status: 400, json: { error: 'invalid run-id' } };
  if (typeof body.payloadHash !== 'string' || body.payloadHash.length === 0) return { status: 400, json: { error: 'payloadHash required' } };
  const gate = issueGate({ op, runId: body.runId, payloadHash: body.payloadHash, secret: ctx.secrets.gateKey, ttlMs: GATE_TTL_MS, now: ctx.now() });
  return { status: 200, json: { gate } };
}

function verifyGateFor(ctx: WebOpsCtx, op: GateOp, runId: string, payloadHash: string, gate: string | undefined): OpResult | null {
  if (typeof gate !== 'string' || gate.length === 0) return { status: 403, json: { error: 'gate required' } };
  const v = verifyGate(gate, { op, runId, payloadHash, secret: ctx.secrets.gateKey, ttlMs: GATE_TTL_MS, now: ctx.now() });
  if (!v.ok) {
    // 内容绑定失效（渲染后草稿/计划被改）→ 409 强制重新确认；签名/过期 → 403
    if (v.reason === 'mismatch') return { status: 409, json: { error: 'gate payload changed — re-confirm what you see now' } };
    return { status: 403, json: { error: `gate rejected: ${v.reason}` } };
  }
  return null;
}

export async function opApprove(ctx: WebOpsCtx, body: { runId?: string; gate?: string }): Promise<OpResult> {
  if (!body.runId || !validateRunId(body.runId)) return { status: 400, json: { error: 'invalid run-id' } };
  let d;
  try {
    d = readDraft(resolveLlmRsiPath(), body.runId);
  } catch (e) {
    return mapOpsError(e);
  }
  const gateCheck = verifyGateFor(ctx, 'approve', body.runId, sha256Text(d.md), body.gate);
  if (gateCheck) return gateCheck;
  try {
    const res = await opsApprove({ runId: body.runId });
    return { status: 200, json: { digest: res.digest, candidates: res.candidates, mode: res.mode, window: res.window } };
  } catch (e) {
    return mapOpsError(e);
  }
}

/** 冻结计划摘要 + plan.json 原文哈希（浏览器 mint run/resume gate 所需）。 */
export async function opPlan(runId: string): Promise<OpResult> {
  if (!validateRunId(runId)) return { status: 400, json: { error: 'invalid run-id' } };
  try {
    const llmRsi = resolveLlmRsiPath();
    const plan = readPlan(llmRsi, runId);
    const planText = readFileSync(join(experimentsDir(llmRsi), runId, 'plan.json'), 'utf8');
    return {
      status: 200,
      json: {
        runId,
        mode: plan.mode,
        payloadHash: sha256Text(planText),
        candidates: plan.candidates.map((c) => ({ id: c.id, delta: c.delta, pod: c.pod })),
        window: plan.window,
      },
    };
  } catch (e) {
    return mapOpsError(e);
  }
}

/** run/resume 的 gate 绑定 plan.json 原文哈希。 */
function planPayloadHash(runId: string): { hash: string } | OpResult {
  try {
    const llmRsi = resolveLlmRsiPath();
    readPlan(llmRsi, runId); // 存在性校验
    const planText = readFileSync(join(experimentsDir(llmRsi), runId, 'plan.json'), 'utf8');
    return { hash: sha256Text(planText) };
  } catch (e) {
    return mapOpsError(e);
  }
}

export async function opRun(ctx: WebOpsCtx, body: { runId?: string; gate?: string }): Promise<OpResult> {
  return startJobEndpoint(ctx, 'run', body);
}

export async function opResume(ctx: WebOpsCtx, body: { runId?: string; gate?: string }): Promise<OpResult> {
  return startJobEndpoint(ctx, 'resume', body);
}

async function startJobEndpoint(ctx: WebOpsCtx, kind: 'run' | 'resume', body: { runId?: string; gate?: string }): Promise<OpResult> {
  if (!body.runId || !validateRunId(body.runId)) return { status: 400, json: { error: 'invalid run-id' } };
  const ph = planPayloadHash(body.runId);
  if ('status' in ph) return ph;
  const gateCheck = verifyGateFor(ctx, kind, body.runId, ph.hash, body.gate);
  if (gateCheck) return gateCheck;
  try {
    const plan = readPlan(resolveLlmRsiPath(), body.runId);
    if (plan.mode !== 'auto') {
      return { status: 400, json: { error: 'per-round (production) mode is not supported in web v1 — isolated auto targets only' } };
    }
    const { pid } = await startJob(ctx.stateRoot, { runId: body.runId, kind, auto: true, spawnImpl: ctx.spawnImpl });
    return { status: 200, json: { runId: body.runId, pid } };
  } catch (e) {
    if (e instanceof Error && e.message.includes('global lock')) {
      return { status: 409, json: { error: e.message } };
    }
    return mapOpsError(e);
  }
}

export async function opStatus(runId: string | undefined): Promise<OpResult> {
  if (runId !== undefined && !validateRunId(runId)) return { status: 400, json: { error: 'invalid run-id' } };
  try {
    const s = await opsStatus(runId);
    if (s === null) return { status: 404, json: { error: 'no run with state.json found' } };
    return { status: 200, json: s };
  } catch (e) {
    return mapOpsError(e);
  }
}

export async function opPending(stateRoot: string): Promise<OpResult> {
  try {
    const runs = await listPendingRuns(resolveLlmRsiPath());
    // 存活 job 覆盖：fresh run 的 state.json 在子进程启动后才落盘，此窗口内按 job 存活判定为 active
    const index = await loadWebIndex(stateRoot);
    const live = new Set(index.jobs.filter((j) => !j.endedAt && pidAlive(j.pid)).map((j) => j.runId));
    for (const r of runs) {
      if (r.kind === 'frozen' && live.has(r.runId)) {
        r.kind = 'active';
        r.phase = 'running';
      }
    }
    return { status: 200, json: { runs } };
  } catch (e) {
    return mapOpsError(e);
  }
}

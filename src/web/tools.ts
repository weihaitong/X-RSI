// 工具层：ersi_* 闭环工具注册表 + draft 行级变换 + jail 读工具。
// jail 读工具：SDK 内置 read/grep/find/ls 的包装，路径限制在 allowedRoots() 之内，
// 防聊天模型读到 ~/.pi/agent 凭据或其他无关文件。Pi 会话无任何写类内置工具。

import {
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  defineTool,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Type } from 'typebox';
import { loadProfile, resolveLlmRsiPath } from '../config.ts';
import { experimentsDir, opsPlan, opsReport, opsStatus, readDraft } from '../ops.ts';
import { parseYamlLists, validateCandidate, type Candidate } from '../plan.ts';
import { atomicWrite } from '../state.ts';
import { join } from 'node:path';

// tools.ts 位于 src/web/（import.meta.dirname = .../src/web），仓库根需上溯一级
const repoRoot = resolve(dirname(import.meta.dirname), '..');

// ---------------------------------------------------------------- draft 变换

/** 把 md 中对应 id 的 ✅ 行改为 ❌（行级固定变换，只动匹配行）。 */
export function transformDraftRemove(md: string, ids: string[]): { md: string; removed: string[]; missing: string[] } {
  const wanted = new Set(ids);
  const removed = new Set<string>();
  const lines = md.split('\n').map((line) => {
    const m = /^(\s*-\s*✅\s+)(\S+)/.exec(line);
    if (m && wanted.has(m[2])) {
      removed.add(m[2]);
      return `${m[1].replace('✅', '❌')}${m[2]}${line.slice(m[0].length)}`;
    }
    return line;
  });
  const missing = ids.filter((id) => !removed.has(id));
  return { md: lines.join('\n'), removed: [...removed], missing };
}

/** 校验后把候选追加为 ✅ 行；非法或重复 id 返回 error 且 md 不变。 */
export function transformDraftAdd(
  md: string,
  candidate: Candidate,
  profile: ReturnType<typeof loadProfile>,
  yamlText: string,
): { md: string; error?: string } {
  const dup = new RegExp(`^\\s*-\\s*[✅❌]\\s+${candidate.id}\\s`, 'm');
  if (dup.test(md)) return { md, error: `candidate ${candidate.id} already in draft` };
  const issues = validateCandidate(candidate, profile, parseYamlLists(yamlText));
  if (issues.length > 0) return { md, error: issues[0].reason };
  const line = `- ✅ ${candidate.id} ${candidate.delta}（${candidate.pod}）— ${candidate.rationale}`;
  return { md: md.endsWith('\n') ? `${md}${line}\n` : `${md}\n${line}\n` };
}

export async function writeDraftMd(runDir: string, md: string): Promise<void> {
  await atomicWrite(join(runDir, 'candidates.draft.md'), md);
}

// ---------------------------------------------------------------- jail 读工具

export function allowedRoots(): string[] {
  const llmRsi = resolveLlmRsiPath();
  return [repoRoot, llmRsi, experimentsDir(llmRsi)];
}

/** resolve 后必须落在某根目录内；`~` 前缀与根外路径一律拒绝。 */
export function isPathAllowed(p: string, roots: string[], cwd: string = process.cwd()): boolean {
  if (p.startsWith('~')) return false;
  const abs = resolve(cwd, p);
  return roots.some((r) => {
    const root = resolve(r);
    return abs === root || abs.startsWith(`${root}/`);
  });
}

type AnyToolDef = ToolDefinition<any, any, any>;
type ExecuteArgs = Parameters<AnyToolDef['execute']>;

function jailTool(base: AnyToolDef, name: string, roots: string[]): AnyToolDef {
  return defineTool({
    ...base,
    name,
    execute: async (...args: ExecuteArgs) => {
      const params = args[1] as { path?: string };
      if (params?.path !== undefined && !isPathAllowed(params.path, roots, repoRoot)) {
        return { content: [{ type: 'text', text: `path not allowed: ${params.path}` }], details: undefined, isError: true };
      }
      return base.execute(...args);
    },
  } as AnyToolDef);
}

/** 四个 jail 读工具（ersi_read/ersi_grep/ersi_find/ersi_ls），cwd 钉在 E-RSI 仓库根。 */
export function jailedReadTools(roots: string[]): ToolDefinition[] {
  return [
    jailTool(createReadToolDefinition(repoRoot), 'ersi_read', roots),
    jailTool(createGrepToolDefinition(repoRoot), 'ersi_grep', roots),
    jailTool(createFindToolDefinition(repoRoot), 'ersi_find', roots),
    jailTool(createLsToolDefinition(repoRoot), 'ersi_ls', roots),
  ];
}

// ---------------------------------------------------------------- ersi 工具注册表

function errResult(prefix: string, e: unknown) {
  return {
    content: [{ type: 'text' as const, text: `${prefix}: ${e instanceof Error ? e.message : String(e)}` }],
    details: undefined,
    isError: true,
  };
}

function okResult(text: string) {
  return { content: [{ type: 'text' as const, text }], details: undefined };
}

function draftRunDir(runId: string): string {
  // 草稿阶段在 approve 之前（尚无 plan.json）
  return join(experimentsDir(resolveLlmRsiPath()), runId);
}

/** 六个闭环工具；写文件只经 draft 变换，任何工具都不能碰 plan.json/approval.json。 */
export function ersiToolRegistry(opts: { stateRoot?: string } = {}): ToolDefinition[] {
  const { stateRoot } = opts;
  return [
    defineTool({
      name: 'ersi_plan',
      label: '提计划',
      description:
        '对指定靶机执行观测并生成候选计划草稿（复用 E-RSI plan 流程，Pi 提议）。草稿落 experiments/<run-id>/candidates.draft.md，冻结前需人工在浏览器批准。执行期间持有全局操作锁（与 job 互斥）。',
      promptSnippet: 'Propose a parameter-optimization plan draft for a target',
      parameters: Type.Object({
        target: Type.String(),
        workload: Type.Optional(Type.String()),
        maxRounds: Type.Optional(Type.Number()),
      }),
      execute: async (_id, params) => {
        let lockToken: string | null = null;
        try {
          if (stateRoot) {
            const { acquireOpLock, releaseOpLock } = await import('./jobs.ts');
            const lock = await acquireOpLock(stateRoot, 'plan', '-', process.pid);
            if (!lock.ok) return { content: [{ type: 'text' as const, text: `ersi_plan blocked: another operation holds the global lock (${lock.holder})` }], details: undefined, isError: true };
            lockToken = lock.token;
          }
          const res = await opsPlan({ target: params.target, piMode: true, workload: params.workload, maxRounds: params.maxRounds ?? 3 });
          return okResult([`计划草稿已生成（runId=${res.runId}）`, ...res.logs].join('\n'));
        } catch (e) {
          return errResult('ersi_plan failed', e);
        } finally {
          if (stateRoot && lockToken) {
            const { releaseOpLock } = await import('./jobs.ts');
            await releaseOpLock(stateRoot, lockToken);
          }
        }
      },
    }),
    defineTool({
      name: 'ersi_show_draft',
      label: '看草稿',
      description: '读取指定 run 的候选草稿（candidates.draft.md）原文。',
      promptSnippet: 'Show the current plan draft for a run',
      parameters: Type.Object({ runId: Type.String() }),
      execute: async (_id, params) => {
        try {
          const d = readDraft(resolveLlmRsiPath(), params.runId);
          return okResult(d.md || '(empty draft)');
        } catch (e) {
          return errResult('ersi_show_draft failed', e);
        }
      },
    }),
    defineTool({
      name: 'ersi_draft_remove',
      label: '删候选',
      description: '把草稿中指定 id 的 ✅ 候选行改为 ❌（剔除）。冻结前可任意改，改了不产生冻结。',
      promptSnippet: 'Remove candidates from the plan draft',
      parameters: Type.Object({ runId: Type.String(), ids: Type.Array(Type.String()) }),
      execute: async (_id, params) => {
        try {
          const llmRsi = resolveLlmRsiPath();
          const d = readDraft(llmRsi, params.runId);
          const r = transformDraftRemove(d.md, params.ids);
          await writeDraftMd(draftRunDir(params.runId), r.md);
          return okResult(`removed: [${r.removed.join(', ')}]${r.missing.length ? ` · not found: [${r.missing.join(', ')}]` : ''}`);
        } catch (e) {
          return errResult('ersi_draft_remove failed', e);
        }
      },
    }),
    defineTool({
      name: 'ersi_draft_add',
      label: '加候选',
      description: '把一个人工候选追加为草稿 ✅ 行（结构校验不过或 id 重复则拒绝）。冻结前可任意改。',
      promptSnippet: 'Add a candidate to the plan draft',
      parameters: Type.Object({
        runId: Type.String(),
        id: Type.String(),
        delta: Type.String(),
        pod: Type.Union([Type.Literal('prefill'), Type.Literal('decode')]),
        rationale: Type.String(),
      }),
      execute: async (_id, params) => {
        try {
          const llmRsi = resolveLlmRsiPath();
          const d = readDraft(llmRsi, params.runId);
          const profile = loadProfile(d.draft.target);
          const yamlText = readFileSync(join(llmRsi, profile.llmRsiYaml), 'utf8');
          const candidate: Candidate = {
            id: params.id,
            delta: params.delta,
            kind: 'single',
            pod: params.pod,
            engramClass: false,
            expected: '',
            rationale: params.rationale,
          };
          const r = transformDraftAdd(d.md, candidate, profile, yamlText);
          if (r.error) return { content: [{ type: 'text' as const, text: `ersi_draft_add rejected: ${r.error}` }], details: undefined, isError: true };
          const runDir = draftRunDir(params.runId);
          await writeDraftMd(runDir, r.md);
          // 同步持久化到 draft.json：approve 以 draft.json 候选集为准，否则新增候选永远进不了冻结计划
          const next = { ...d.draft, candidates: [...d.draft.candidates, candidate] };
          await atomicWrite(join(runDir, 'candidates.draft.json'), `${JSON.stringify(next, null, 2)}\n`);
          return okResult(`added: ${candidate.id} ${candidate.delta}（${candidate.pod}）`);
        } catch (e) {
          return errResult('ersi_draft_add failed', e);
        }
      },
    }),
    defineTool({
      name: 'ersi_status',
      label: '状态',
      description: '读取指定 run（缺省最近 run）的当前相位/轮次/步骤/判定快照。',
      promptSnippet: 'Show run status',
      parameters: Type.Object({ runId: Type.Optional(Type.String()) }),
      execute: async (_id, params) => {
        try {
          const s = await opsStatus(params.runId);
          return okResult(s === null ? 'no run found' : JSON.stringify(s, null, 2));
        } catch (e) {
          return errResult('ersi_status failed', e);
        }
      },
    }),
    defineTool({
      name: 'ersi_report',
      label: '报告',
      description: '为指定 run 生成 SUMMARY.md 与 pareto.html 并返回产物路径。',
      promptSnippet: 'Generate the run report',
      parameters: Type.Object({ runId: Type.String() }),
      execute: async (_id, params) => {
        try {
          const r = await opsReport(params.runId);
          return okResult(JSON.stringify(r, null, 2));
        } catch (e) {
          return errResult('ersi_report failed', e);
        }
      },
    }),
  ];
}

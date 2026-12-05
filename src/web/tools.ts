// 工具层：ersi_* 闭环工具注册表 + draft 行级变换。
// DreamGrad 为全能力 Agent：内置工具（read/bash/edit/write/grep/find/ls）全开，
// 本模块只提供 E-RSI 专属工具：闭环操作 + wbterm 安全包装（铁律自动化延伸到聊天侧）。
// 安全底线不变：计划冻结/执行/续跑仍必须浏览器 HMAC 人工门，模型无法自行触发。

import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { mkdir } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Type } from 'typebox';
import { loadProfile, resolveLlmRsiPath } from '../config.ts';
import { experimentsDir, opsPlan, opsReport, opsStatus, readDraft } from '../ops.ts';
import { parseYamlLists, validateCandidate, type Candidate } from '../plan.ts';
import { atomicWrite } from '../state.ts';
import { runCli } from '../shell.ts';
import { openUrlInWorkspaceBrowser, wbtermEnvFor, workspaceBrowserStatus } from './workspace-browser.ts';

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

export type ToolDeps = {
  fetchImpl?: typeof fetch;
  spawnImpl?: typeof import('node:child_process')['spawn'];
  chromeBin?: string;
  stateFile?: string;
};

/** 闭环 + 工作区浏览器 + 凭证同步工具；写文件只经 draft 变换，任何工具都不能碰 plan.json/approval.json。 */
export function ersiToolRegistry(opts: { stateRoot?: string; deps?: ToolDeps } = {}): ToolDefinition[] {
  const { stateRoot, deps } = opts;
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
          // 首行 runId= 供前端意图卡定位操作对象（原会话内即可弹出执行/批准卡）
          return okResult(s === null ? 'no run found' : `runId=${s.runId}\n${JSON.stringify(s, null, 2)}`);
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
    defineTool({
      name: 'ersi_wbterm',
      label: '远端命令（安全）',
      description:
        '通过 wbterm 在远端靶机执行单条命令。每次执行前自动 hostname 核对当前标签页 pod 身份（铁律自动化）；给定 expectPod 时身份不符将阻断执行。需要操作远端靶机时优先使用本工具而不是裸 bash 调 wbterm。',
      promptSnippet: 'Run a remote command via wbterm with pod identity check',
      parameters: Type.Object({
        command: Type.String(),
        expectPod: Type.Optional(Type.String()),
        timeoutMs: Type.Optional(Type.Number()),
      }),
      execute: async (_id, params) => {
        try {
          const llmRsi = resolveLlmRsiPath();
          const runDir = stateRoot ? join(stateRoot, 'web', 'chat-exec') : join('/tmp', 'ersi-chat-exec');
          await mkdir(runDir, { recursive: true });
          const baseEnv: Record<string, string> = { LLM_RSI: llmRsi, ...wbtermEnvFor(deps?.stateFile) };
          // 1) 身份探针：hostname 结果原样可见
          const probe = await runCli({ bin: 'wbterm', args: ['exec', 'hostname'], runDir, env: baseEnv, timeoutMs: 60_000 });
          const pod = probe.stdout.trim().split('\n')[0].trim();
          if (params.expectPod && pod !== params.expectPod) {
            return { content: [{ type: 'text' as const, text: `pod identity mismatch: expected ${params.expectPod}, got ${pod} — aborted（铁律）` }], details: undefined, isError: true };
          }
          // 2) 真实执行；有 expectPod 时叠加 env 级 guard 双保险（runCli 内再次核对）
          const env: Record<string, string> = { ...baseEnv };
          if (params.expectPod) env.ERSI_POD_GUARD = JSON.stringify({ expected: params.expectPod });
          const r = await runCli({ bin: 'wbterm', args: ['exec', params.command], runDir, env, timeoutMs: params.timeoutMs ?? 120_000 });
          const out = r.exitCode === 0 ? r.stdout : `exit ${r.exitCode}\n${r.stderr}`;
          return okResult(`pod: ${pod}\n---\n${out}`);
        } catch (e) {
          return errResult('ersi_wbterm failed', e);
        }
      },
    }),
    defineTool({
      name: 'ersi_workspace_browser',
      label: '工作区浏览器',
      description:
        '打开/查看「工作区浏览器」（CDP Chrome，wbterm 凭证同步的目标浏览器）。action=open 打开指定网址（浏览器未运行则拉起，专用 profile + CDP 端口）；action=status 查看运行状态与标签页列表。',
      promptSnippet: 'Open a URL in the workspace browser (for wbterm credential sync)',
      promptGuidelines: [
        '人在环登录流：先用本工具打开登录页 → 请用户在该可见浏览器窗口完成登录（含 RAM 企业账号/MFA）→ 用户确认后调用 ersi_wbterm_auth sync 校验并同步 → ersi_wbterm_auth login <service> 签发 Workbench 会话。',
        '绝不代填密码/令牌、绝不读取凭据字段、绝不回显 cookie 值、绝不 reload 已活的 Workbench 标签页（ticket 会轮换）。',
      ],
      parameters: Type.Object({
        action: Type.Union([Type.Literal('open'), Type.Literal('status')]),
        url: Type.Optional(Type.String()),
        port: Type.Optional(Type.Number()),
      }),
      execute: async (_id, params) => {
        try {
          if (params.action === 'status') {
            const st = await workspaceBrowserStatus({ port: params.port, ...(deps ?? {}) });
            if (!st.running) return okResult(`工作区浏览器未运行（探测 ${st.cdpUrl} 失败）`);
            const tabs = st.tabs.map((t) => `- ${t.title ?? '(untitled)'} ${t.url ?? ''}`).join('\n');
            return okResult(`运行中 · ${st.cdpUrl}\n标签页：\n${tabs || '(无)'}`);
          }
          if (!params.url) return { content: [{ type: 'text' as const, text: 'ersi_workspace_browser open: url required' }], details: undefined, isError: true };
          const res = await openUrlInWorkspaceBrowser({ url: params.url, port: params.port, ...(deps ?? {}) });
          if (res.reused) {
            return okResult(
              `工作区浏览器已打开过 ${params.url}（登录态保留），直接复用该标签页，不重复打开。\n` +
                `cdp: ${res.cdpUrl}\n请在该窗口确认登录状态；确认后回复我，我将执行 ersi_wbterm_auth sync 同步凭证。`,
            );
          }
          return okResult(
            `已在工作区浏览器打开：${params.url}\ncdp: ${res.cdpUrl}${res.launched ? '\n（浏览器未运行，已拉起可见窗口）' : ''}\n` +
              `请在弹出的浏览器窗口完成登录（RAM 企业账号/MFA），完成后调用 ersi_wbterm_auth sync。`,
          );
        } catch (e) {
          return errResult('ersi_workspace_browser failed', e);
        }
      },
    }),
    defineTool({
      name: 'ersi_wbterm_auth',
      label: 'wbterm 凭证同步',
      description:
        'wbterm 浏览器侧凭证操作。action=sync 校验并同步工作区浏览器登录态（--json verdict：ok / console-without-workbench-ticket / no-console-cookies）；action=status 只读确认；action=login 为服务签发 Workbench 会话（需 service，可带 name/pod）。',
      promptSnippet: 'Sync workspace-browser login state into wbterm',
      promptGuidelines: [
        '登录完成后 sync；verdict 为 no-console-cookies 说明浏览器尚未登录 → 请用户在浏览器窗口完成登录后再 sync。',
        'sync 只校验/attach，不打印 cookie 值；login 必须在持有 accountSessionTicket 的同一浏览器上进行。',
      ],
      parameters: Type.Object({
        action: Type.Union([Type.Literal('sync'), Type.Literal('status'), Type.Literal('login')]),
        from: Type.Optional(Type.String()),
        service: Type.Optional(Type.String()),
        name: Type.Optional(Type.String()),
        pod: Type.Optional(Type.String()),
      }),
      execute: async (_id, params) => {
        try {
          const runDir = stateRoot ? join(stateRoot, 'web', 'chat-exec') : join('/tmp', 'ersi-chat-exec');
          await mkdir(runDir, { recursive: true });
          const env: Record<string, string> = { ...wbtermEnvFor(deps?.stateFile) };
          if (params.from) env.LOOP_BROWSER_CDP_ENDPOINT = params.from;
          let args: string[];
          if (params.action === 'sync') args = ['auth', 'sync', '--json', ...(params.from ? ['--from', params.from] : [])];
          else if (params.action === 'status') args = ['auth', 'status', '--json'];
          else if (params.action === 'login') {
            if (!params.service) return { content: [{ type: 'text' as const, text: 'ersi_wbterm_auth login: service required' }], details: undefined, isError: true };
            args = ['login', params.service, ...(params.name ? ['--name', params.name] : []), ...(params.pod ? ['--pod', params.pod] : [])];
          } else {
            return { content: [{ type: 'text' as const, text: 'ersi_wbterm_auth: invalid action' }], details: undefined, isError: true };
          }
          const r = await runCli({ bin: 'wbterm', args, runDir, env, timeoutMs: 180_000 });
          const out = r.stdout || r.stderr;
          if (r.exitCode === 0) return okResult(out);
          if (r.exitCode === 1) return okResult(`exit 1（通常为尚未登录 no-console-cookies 或需重试）：\n${out}`);
          return { content: [{ type: 'text' as const, text: `ersi_wbterm_auth failed (exit ${r.exitCode}):\n${out}` }], details: undefined, isError: true };
        } catch (e) {
          return errResult('ersi_wbterm_auth failed', e);
        }
      },
    }),
  ];
}

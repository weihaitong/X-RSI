// HTTP 服务：路由、SSE、鉴权中间件、请求体解析。
// 全部 /api/*（除 login）需要签名会话 cookie；变更端点加 Origin + CSRF 校验；
// SSE 统一信封 {v:1, kind, payload}（前端忽略未知 kind）。

import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createReadStream } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { resolveLlmRsiPath } from '../config.ts';
import { checkOrigin, requireCsrf, issueSessionCookie, verifyBootToken, verifySessionCookie, type BootSecrets } from './auth.ts';
import { resolveArtifact } from './artifacts.ts';
import { appendChatEvent, deleteChat, listChats, readChatEvents, renameChat, touchChat } from './history.ts';
import { liveJobFor, markJobEnded, tailJobLog } from './jobs.ts';
import { opApprove, opDraft, opGate, opPending, opPlan, opRun, opResume, opStatus, validateRunId, type WebOpsCtx } from './ops.ts';
import type { PiHub } from './pi-hub.ts';
import { listRepoFiles } from './fslist.ts';
import { loadWebIndex } from './webstate.ts';

const repoRoot = resolve(dirname(import.meta.dirname), '..');
const COOKIE_NAME = 'ersi_session';
const SESSION_TTL_MS = 12 * 60 * 60_000; // 12h
const MAX_BODY_BYTES = 64 * 1024;
const JOB_POLL_MS = 2000;

export type WebServerDeps = {
  hub: PiHub;
  spawnImpl?: WebOpsCtx['spawnImpl'];
  now?: () => number;
};

export type WebServerOpts = {
  stateRoot: string;
  secrets: BootSecrets;
  host: string;
  port: number;
  deps: WebServerDeps;
  /** 免登录模式：loopback + 未配置 token 时由 launch 层开启；CSRF/Origin 校验仍然生效。 */
  openMode?: boolean;
};

type Json = Record<string, unknown>;

function sendJson(res: ServerResponse, status: number, json: unknown): void {
  const body = JSON.stringify(json);
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(body);
}

function readBody(req: IncomingMessage): Promise<Json | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (size > MAX_BODY_BYTES) return;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Json);
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}

function parseCookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return out;
}

function sseWrite(res: ServerResponse, kind: string, payload: unknown): void {
  res.write(`data: ${JSON.stringify({ v: 1, kind, payload })}\n\n`);
}

export async function createWebServer(opts: WebServerOpts): Promise<{ server: ReturnType<typeof createServer>; url: string }> {
  const { stateRoot, secrets, host, deps, openMode } = opts;
  const now = deps.now ?? (() => Date.now());
  const opsCtx: WebOpsCtx = { stateRoot, secrets, now, spawnImpl: deps.spawnImpl };

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      const path = url.pathname;
      const segments = path.split('/').filter(Boolean).map((s) => {
        try {
          return decodeURIComponent(s);
        } catch {
          return s;
        }
      });

      // open 模式（loopback 无 token）：身份固定 admin，免登录；CSRF/Origin 校验照常
      const sessionUser = (): string | null => (openMode ? 'admin' : verifySessionCookie(secrets.cookieKey, parseCookies(req)[COOKIE_NAME], now()));
      const requireAuth = (): string | null => {
        const user = sessionUser();
        if (user === null) {
          sendJson(res, 401, { error: 'unauthorized' });
          return null;
        }
        return user;
      };
      const requireMutationGuard = (exemptCsrf = false): string | null => {
        const user = requireAuth();
        if (user === null) return null;
        if (!checkOrigin(req)) {
          sendJson(res, 403, { error: 'origin/host check failed' });
          return null;
        }
        if (!exemptCsrf && !requireCsrf(req)) {
          sendJson(res, 403, { error: 'csrf header required' });
          return null;
        }
        return user;
      };

      // ---- auth ----
      if (req.method === 'POST' && path === '/api/auth/login') {
        const body = await readBody(req);
        if (!body || typeof body.token !== 'string' || !verifyBootToken(secrets, body.token)) {
          sendJson(res, 401, { error: 'invalid token' });
          return;
        }
        const { value, expiresAt } = issueSessionCookie(secrets.cookieKey, 'admin', SESSION_TTL_MS);
        res.writeHead(200, {
          'content-type': 'application/json',
          'set-cookie': `${COOKIE_NAME}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
        });
        res.end(JSON.stringify({ user: 'admin', expiresAt }));
        return;
      }
      if (req.method === 'POST' && path === '/api/auth/logout') {
        if (requireMutationGuard()) {
          res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0` });
          res.end('{}');
        }
        return;
      }

      // ---- chat ----
      if (req.method === 'GET' && path === '/api/chat/sessions') {
        const user = requireAuth();
        if (user === null) return;
        const chats = await listChats(stateRoot, user);
        // 忙状态合并（前端会话行「进行中」徽标与停止入口数据源）
        for (const c of chats) {
          const st = deps.hub.chatStatus(c.chatId);
          c.busy = st.busy;
          c.steps = st.steps;
          c.startedAtMs = st.startedAtMs;
        }
        sendJson(res, 200, chats);
        return;
      }
      if (req.method === 'POST' && path === '/api/chat/events') {
        // 客户端本地动作（如打开网址）的持久化：不触发模型，只进聊天历史；
        // card 事件（job/操作卡落盘）同样只进历史，重放时前端按实时状态渲染
        const user = requireMutationGuard();
        if (user === null) return;
        const body = await readBody(req);
        if (!body || !['user', 'system', 'card'].includes(String(body.kind)) || typeof body.payload !== 'object' || body.payload === null) {
          sendJson(res, 400, { error: 'kind must be user|system|card with payload object' });
          return;
        }
        // card 事件只会出现在既有会话中（runId 由会话内工具产生）：chatId 必填 + runId/cardKind 校验
        if (body.kind === 'card') {
          if (typeof body.chatId !== 'string' || !body.chatId) {
            sendJson(res, 400, { error: 'card events require chatId' });
            return;
          }
          const payload = body.payload as { runId?: string; cardKind?: string };
          if (payload.cardKind !== 'job' && payload.cardKind !== 'ops') {
            sendJson(res, 400, { error: 'cardKind must be job|ops' });
            return;
          }
          if (typeof payload.runId !== 'string' || !validateRunId(payload.runId)) {
            sendJson(res, 400, { error: 'card events require a valid runId' });
            return;
          }
        }
        const chatId = typeof body.chatId === 'string' && body.chatId ? body.chatId : randomUUID();
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(chatId)) {
          sendJson(res, 400, { error: 'invalid chat-id' });
          return;
        }
        const payload = body.payload as { text?: string };
        await touchChat(stateRoot, user, chatId, typeof body.chatId === 'string' ? {} : { title: (payload.text ?? '链接').slice(0, 40) });
        const seq = await appendChatEvent(stateRoot, chatId, user, { kind: body.kind as 'user' | 'system' | 'card', payload });
        sendJson(res, 200, { chatId, seq });
        return;
      }
      if (req.method === 'POST' && path === '/api/chat/messages') {
        const user = requireMutationGuard();
        if (user === null) return;
        const body = await readBody(req);
        if (!body || typeof body.message !== 'string' || body.message.length === 0) {
          sendJson(res, 400, { error: 'message required' });
          return;
        }
        const chatId = typeof body.chatId === 'string' && body.chatId ? body.chatId : randomUUID();
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(chatId)) {
          sendJson(res, 400, { error: 'invalid chat-id' });
          return;
        }
        await touchChat(stateRoot, user, chatId, typeof body.chatId === 'string' ? {} : { title: body.message.slice(0, 40) });
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' });
        sseWrite(res, 'system', { chatId }); // 首帧回传 chatId：新会话的后续消息才能落到同一会话
        try {
          for await (const ev of deps.hub.prompt(chatId, body.message)) {
            // 用户事件不回传：客户端在发送时已渲染，回传会造成双条
            if (ev.kind === 'user') continue;
            sseWrite(res, ev.kind, ev.payload);
          }
        } catch (e) {
          sseWrite(res, 'system', { error: e instanceof Error ? e.message : String(e) });
        }
        res.end();
        return;
      }
      if (req.method === 'POST' && path === '/api/chat/pause') {
        const user = requireMutationGuard();
        if (user === null) return;
        const body = await readBody(req);
        const chatId = typeof body?.chatId === 'string' ? body.chatId : '';
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(chatId)) {
          sendJson(res, 400, { error: 'invalid chat-id' });
          return;
        }
        // 幂等：忙态暂停返回 true；空闲/未知会话返回 false，不报错
        const paused = await deps.hub.pauseChat(chatId);
        sendJson(res, 200, { paused });
        return;
      }
      if (req.method === 'POST' && path === '/api/chat/stop') {
        const user = requireMutationGuard();
        if (user === null) return;
        const body = await readBody(req);
        const chatId = typeof body?.chatId === 'string' ? body.chatId : '';
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(chatId)) {
          sendJson(res, 400, { error: 'invalid chat-id' });
          return;
        }
        // 只作用于该 chatId（hub.stopChat 内部严格隔离）；空闲/未知幂等 false
        const stopped = await deps.hub.stopChat(chatId);
        sendJson(res, 200, { stopped });
        return;
      }
      if (req.method === 'GET' && segments.length === 5 && segments[0] === 'api' && segments[1] === 'chat' && segments[2] === 'sessions' && segments[4] === 'messages') {
        const user = requireAuth();
        if (user === null) return;
        const chatId = segments[3];
        const limitRaw = Number(url.searchParams.get('limit') ?? 50);
        const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw), 1), 200) : 50;
        const beforeIdRaw = url.searchParams.get('beforeId');
        const beforeId = beforeIdRaw === null ? undefined : Number(beforeIdRaw);
        const minTurnsRaw = Number(url.searchParams.get('minTurns') ?? 0);
        const minTurns = Number.isFinite(minTurnsRaw) ? Math.min(Math.max(Math.trunc(minTurnsRaw), 0), 50) : 0;
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(chatId)) {
          sendJson(res, 400, { error: 'invalid chat-id' });
          return;
        }
        const page = await readChatEvents(stateRoot, user, chatId, { limit, beforeId, minTurns });
        sendJson(res, 200, { messages: page.events, hasMore: page.hasMore, nextCursor: page.nextCursor });
        return;
      }
      if (req.method === 'POST' && segments.length === 5 && segments[0] === 'api' && segments[1] === 'chat' && segments[2] === 'sessions' && segments[4] === 'rename') {
        const user = requireMutationGuard();
        if (user === null) return;
        const chatId = segments[3];
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(chatId)) {
          sendJson(res, 400, { error: 'invalid chat-id' });
          return;
        }
        const body = await readBody(req);
        const title = typeof body?.title === 'string' ? body.title.trim() : '';
        if (!title || title.length > 40) {
          sendJson(res, 400, { error: 'title must be non-empty and <= 40 chars' });
          return;
        }
        if (!(await renameChat(stateRoot, user, chatId, title))) {
          sendJson(res, 404, { error: 'chat not found' });
          return;
        }
        sendJson(res, 200, {});
        return;
      }
      if (req.method === 'DELETE' && segments.length === 4 && segments[0] === 'api' && segments[1] === 'chat' && segments[2] === 'sessions') {
        const user = requireMutationGuard();
        if (user === null) return;
        const chatId = segments[3];
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(chatId)) {
          sendJson(res, 400, { error: 'invalid chat-id' });
          return;
        }
        if (!(await deleteChat(stateRoot, user, chatId))) {
          sendJson(res, 404, { error: 'chat not found' });
          return;
        }
        sendJson(res, 200, {});
        return;
      }

      // ---- draft / gate / ops ----
      if (req.method === 'GET' && segments.length === 3 && segments[0] === 'api' && segments[1] === 'plan') {
        if (requireAuth() === null) return;
        const r = await opPlan(segments[2]);
        sendJson(res, r.status, r.json);
        return;
      }
      if (req.method === 'GET' && segments.length === 3 && segments[0] === 'api' && segments[1] === 'draft') {
        if (requireAuth() === null) return;
        const r = await opDraft(segments[2]);
        sendJson(res, r.status, r.json);
        return;
      }
      if (req.method === 'POST' && path === '/api/ops/gate') {
        if (requireMutationGuard() === null) return;
        const body = await readBody(req);
        if (body === null) {
          sendJson(res, 400, { error: 'invalid body' });
          return;
        }
        const r = opGate(opsCtx, body as { op?: string; runId?: string; payloadHash?: string });
        sendJson(res, r.status, r.json);
        return;
      }
      if (req.method === 'POST' && path === '/api/ops/approve') {
        if (requireMutationGuard() === null) return;
        const body = await readBody(req);
        if (body === null) {
          sendJson(res, 400, { error: 'invalid body' });
          return;
        }
        const r = await opApprove(opsCtx, body as { runId?: string; gate?: string });
        sendJson(res, r.status, r.json);
        return;
      }
      if (req.method === 'POST' && (path === '/api/ops/run' || path === '/api/ops/resume')) {
        if (requireMutationGuard() === null) return;
        const body = await readBody(req);
        if (body === null) {
          sendJson(res, 400, { error: 'invalid body' });
          return;
        }
        const kind = path.endsWith('resume') ? 'resume' : 'run';
        const r = await (kind === 'run' ? opRun : opResume)(opsCtx, body as { runId?: string; gate?: string });
        sendJson(res, r.status, r.json);
        return;
      }
      if (req.method === 'GET' && path === '/api/ops/status') {
        if (requireAuth() === null) return;
        const r = await opStatus(undefined);
        sendJson(res, r.status, r.json);
        return;
      }
      if (req.method === 'GET' && segments.length === 4 && segments[0] === 'api' && segments[1] === 'ops' && segments[2] === 'status') {
        if (requireAuth() === null) return;
        const r = await opStatus(segments[3]);
        sendJson(res, r.status, r.json);
        return;
      }
      if (req.method === 'GET' && path === '/api/ops/pending') {
        if (requireAuth() === null) return;
        const r = await opPending(stateRoot);
        sendJson(res, r.status, r.json);
        return;
      }
      if (req.method === 'GET' && path === '/api/fs') {
        if (requireAuth() === null) return;
        const q = (url.searchParams.get('q') ?? '').slice(0, 200);
        const files = await listRepoFiles(q, [
          { repo: 'ersi', root: repoRoot },
          { repo: 'llm-rsi', root: resolveLlmRsiPath() },
        ]);
        sendJson(res, 200, { files });
        return;
      }
      if (req.method === 'GET' && segments.length === 5 && segments[0] === 'api' && segments[1] === 'ops' && segments[2] === 'jobs' && segments[4] === 'events') {
        if (requireAuth() === null) return;
        const runId = segments[3];
        if (!validateRunId(runId)) {
          sendJson(res, 400, { error: 'invalid run-id' });
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' });
        let since = 0;
        let closed = false;
        let nullStrikes = 0;
        req.on('close', () => {
          closed = true;
        });
        res.on('close', () => {
          closed = true;
        });
        for (;;) {
          if (closed) break;
          const st = await opStatus(runId);
          const snapshot = st.status === 200 ? (st.json as Record<string, unknown>) : null;
          if (snapshot === null) nullStrikes += 1;
          else nullStrikes = 0;
          const tail = await tailJobLog(stateRoot, runId, since);
          since = tail.size;
          const phase = snapshot?.phase ?? null;
          sseWrite(res, 'job', { runId, phase, round: snapshot?.round ?? null, step: snapshot?.step ?? null, logTail: tail.delta, size: tail.size });
          // 收流判定：终态即收；paused/持续无快照仅在无存活 job 时收——
          // 新鲜 job 的 state.json 启动期才落盘（running 立即写，见 loop.ts），resume 翻转期亦如此，不能误断
          const alive = await liveJobFor(stateRoot, runId);
          if (phase === 'completed' || phase === 'failed') {
            // 终态总计帧：总步骤/轮次/起止时间（前端「共 N 轮 · M 步 · 用时 X」数据源）；
            // endedAt 以 state.json finishedAt 为准并回写 index job meta。
            // 重试/续跑翻转期防线：state.json 仍是上一次尝试的终态（新进程启动期才翻 running）——
            // finishedAt 早于新 job 的 startedAt（或 finishedAt 缺失但 job 存活）→ 陈旧快照：
            // 不发射总计、不回写 endedAt，继续轮询等新尝试的进度/终态。
            const meta = (await loadWebIndex(stateRoot)).jobs.find((j) => j.runId === runId && !j.endedAt);
            const finishedAt = typeof snapshot?.finishedAt === 'string' ? snapshot.finishedAt : undefined;
            const finishedMs = finishedAt ? Date.parse(finishedAt) : null;
            const startedMs = meta ? Date.parse(meta.startedAt) : null;
            const stale = meta && finishedMs !== null && startedMs !== null && finishedMs < startedMs;
            const restarting = meta && finishedMs === null && alive;
            if (!stale && !restarting) {
              const endedAt = finishedAt ?? new Date().toISOString();
              sseWrite(res, 'job', {
                runId,
                phase,
                round: snapshot?.round ?? null,
                step: snapshot?.step ?? null,
                logTail: '',
                size: since,
                steps: typeof snapshot?.steps === 'number' ? snapshot.steps : null,
                rounds: Array.isArray(snapshot?.rounds) ? snapshot.rounds.length : null,
                startedAt: meta?.startedAt ?? null,
                endedAt,
              });
              if (meta) await markJobEnded(stateRoot, runId, endedAt);
              break;
            }
          }
          if (phase === 'paused' && !alive) break;
          if (nullStrikes >= 3 && !alive) break;
          await new Promise((r2) => setTimeout(r2, JOB_POLL_MS));
        }
        res.end();
        return;
      }

      // ---- artifacts ----
      if (req.method === 'GET' && segments.length === 4 && segments[0] === 'api' && segments[1] === 'artifacts') {
        if (requireAuth() === null) return;
        const [, , runId, file] = segments;
        const p = resolveArtifact(resolveLlmRsiPath(), runId, file);
        if (p === null) {
          sendJson(res, 404, { error: 'not found' });
          return;
        }
        const type = extname(p) === '.html' ? 'text/html; charset=utf-8' : 'text/markdown; charset=utf-8';
        const stream = createReadStream(p);
        stream.on('error', () => {
          if (!res.headersSent) sendJson(res, 404, { error: 'not found' });
          else res.end();
        });
        res.writeHead(200, { 'content-type': type });
        stream.pipe(res);
        return;
      }

      // ---- static（精确白名单映射，无用户输入进入路径拼接） ----
      const STATIC_FILES: Record<string, string> = {
        '/': 'index.html',
        '/chat.js': 'chat.js',
        '/chat.css': 'chat.css',
        '/fmt.js': 'fmt.js',
        '/input-menu.js': 'input-menu.js',
        '/card-state.js': 'card-state.js',
        '/logo.png': 'logo.png',
        '/vendor/marked.min.js': join('vendor', 'marked.min.js'),
        '/vendor/dompurify.min.js': join('vendor', 'dompurify.min.js'),
      };
      if (req.method === 'GET' && path in STATIC_FILES) {
        const staticDir = join(import.meta.dirname, 'static'); // server.ts 在 src/web/
        const abs = join(staticDir, STATIC_FILES[path]);
        const type =
          extname(abs) === '.html' ? 'text/html; charset=utf-8'
          : extname(abs) === '.css' ? 'text/css; charset=utf-8'
          : extname(abs) === '.png' ? 'image/png'
          : 'text/javascript; charset=utf-8';
        const stream = createReadStream(abs);
        stream.on('error', () => {
          if (!res.headersSent) sendJson(res, 404, { error: 'not found' });
          else res.end();
        });
        res.writeHead(200, { 'content-type': type });
        stream.pipe(res);
        return;
      }

      sendJson(res, 404, { error: 'not found' });
    } catch (e) {
      if (!res.headersSent) sendJson(res, 500, { error: e instanceof Error ? e.message : String(e) });
      else res.end();
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(opts.port, host, () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr !== null ? addr.port : opts.port;
  return { server, url: `http://${host}:${port}` };
}

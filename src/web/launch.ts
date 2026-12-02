// ersi web 启动层：配置解析、boot token、非 loopback 强制 token、重挂 job、常驻服务。
// A（本机 loopback）与 C（远端 0.0.0.0 + 反代 TLS）同一套代码，仅配置不同。

import { randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import { resolveStateRoot } from './webstate.ts';
import { newBootSecrets, type BootSecrets } from './auth.ts';
import { createPiHub, defaultPiHubBindings } from './pi-hub.ts';
import { reattachJobs } from './jobs.ts';
import { createWebServer } from './server.ts';

export type LaunchWebOpts = {
  host?: string;
  port?: number;
  token?: string;
  stateRoot?: string;
};

export type LaunchWebResult = {
  server: Server;
  url: string;
  port: number;
  bootToken: string;
  stateRoot: string;
  secrets: BootSecrets;
  /** 免登录模式：loopback + 未配置 token（远端/带 token 仍需登录）。 */
  openMode: boolean;
};

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export const DEFAULT_WEB_PORT = 8376;

export async function launchWeb(opts: LaunchWebOpts): Promise<LaunchWebResult> {
  const host = opts.host ?? '127.0.0.1';
  const stateRoot = opts.stateRoot ?? resolveStateRoot();
  const configured = opts.token ?? process.env.ERSI_WEB_TOKEN;
  if (!configured && !LOOPBACK_HOSTS.has(host)) {
    throw new Error(`non-loopback bind (${host}) requires a token: --token <t> or ERSI_WEB_TOKEN`);
  }
  // loopback 且未配置 token → 免登录（直接进聊天页）；其余组合照旧需登录
  const openMode = !configured && LOOPBACK_HOSTS.has(host);
  const boot = newBootSecrets();
  const secrets: BootSecrets = configured ? { ...boot, token: configured } : boot;

  const model = process.env.ERSI_WEB_MODEL; // 模型覆盖：如 gemini 通道被封时 ERSI_WEB_MODEL="wizard-local/gpt-6-luna"
  const hub = createPiHub({ stateRoot, user: 'admin', bindings: defaultPiHubBindings(), ...(model ? { model } : {}) });
  const srv = await createWebServer({ stateRoot, secrets, host, port: opts.port ?? DEFAULT_WEB_PORT, deps: { hub }, openMode });
  await reattachJobs(stateRoot);

  const addr = srv.server.address();
  const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
  return { server: srv.server, url: srv.url, port, bootToken: secrets.token, stateRoot, secrets, openMode };
}

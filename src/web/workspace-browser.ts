// 工作区浏览器（CDP Chrome）：探测/拉起/新标签页/状态 + wbterm 凭证同步环境注入。
// 机制（对齐 llm-rsi wbterm docs/control-plane 与参考工作台的浏览器流）：
// Chrome 以专用 profile（~/.local/state/wbterm/chrome-profile）+ --remote-debugging-port 运行；
// wbterm 经 LOOP_BROWSER_CDP_ENDPOINT env 自动发现并 attach 同一浏览器（人在环登录：
// agent 打开 → 人在可见窗口完成 RAM/MFA 登录 → wbterm auth sync 校验并 attach）。
// 铁律：agent 不代填凭据、不回显 cookie 值、不 reload 已活的 Workbench 标签页。

import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveLlmRsiPath } from '../config.ts';

export const DEFAULT_CDP_PORT = 9486;
export const DEFAULT_WBTERM_STATE_FILE = join(homedir(), '.local', 'state', 'wbterm', 'state.json');
const DEFAULT_PROFILE = join(homedir(), '.local', 'state', 'wbterm', 'chrome-profile');

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
];

function findChrome(chromeBin?: string): string | null {
  // 显式指定的 chromeBin 直接信任（测试注入/自建路径）；否则探测常见安装位置
  if (chromeBin) return chromeBin;
  return CHROME_CANDIDATES.find((p) => existsSync(p)) ?? null;
}

export function readWbtermState(stateFile: string = DEFAULT_WBTERM_STATE_FILE): { mode?: string; cdpUrl?: string; port?: number | null } {
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8')) as { mode?: string; cdpUrl?: string; port?: number | null };
  } catch {
    return {};
  }
}

/** wbterm 子进程 env：注入 CDP 端点使其自动发现工作区浏览器（auth sync/login 用）；
 *  E-RSI 是自动化调用方，一律禁掉 bringToFront——每次 exec（hostname 核对 + 真实命令）
 *  不再把工作区浏览器窗口拉到前台。 */
export function wbtermEnvFor(stateFile: string = DEFAULT_WBTERM_STATE_FILE): Record<string, string> {
  const env: Record<string, string> = { LLM_RSI: resolveLlmRsiPath(), WBTERM_NO_BRING_TO_FRONT: '1' };
  const st = readWbtermState(stateFile);
  const cdpUrl = st.cdpUrl ?? (st.port ? `http://127.0.0.1:${st.port}` : undefined);
  if (cdpUrl) env.LOOP_BROWSER_CDP_ENDPOINT = cdpUrl;
  return env;
}

async function probeCdp(cdpUrl: string, fetchImpl: typeof fetch): Promise<boolean> {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 1500);
    const res = await fetchImpl(`${cdpUrl}/json/version`, { signal: ctrl.signal });
    clearTimeout(t);
    return res.ok;
  } catch {
    return false;
  }
}

function launchChrome(opts: { bin: string; port: number; url: string; spawnImpl: typeof spawn }): void {
  const child = opts.spawnImpl(
    opts.bin,
    [
      `--remote-debugging-port=${opts.port}`,
      `--user-data-dir=${DEFAULT_PROFILE}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1500,950',
      opts.url,
    ],
    { detached: true, stdio: 'ignore' },
  );
  child.unref?.();
}

/** 打开网址：CDP 不在 → 拉起工作区浏览器（detached 可见窗口）；随后新标签页打开（不覆盖用户当前标签页）。 */
export async function openUrlInWorkspaceBrowser(opts: {
  url: string;
  port?: number;
  fetchImpl?: typeof fetch;
  spawnImpl?: typeof spawn;
  chromeBin?: string;
  stateFile?: string;
}): Promise<{ cdpUrl: string; launched: boolean; newTab: boolean; reused: boolean }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const spawnImpl = opts.spawnImpl ?? spawn;
  const port = opts.port ?? DEFAULT_CDP_PORT;
  const cdpUrl = `http://127.0.0.1:${port}`;
  let running = await probeCdp(cdpUrl, fetchImpl);
  let launched = false;
  if (!running) {
    const bin = findChrome(opts.chromeBin);
    if (!bin) throw new Error('Chrome not found — install Chrome or pass chromeBin');
    launchChrome({ bin, port, url: opts.url, spawnImpl });
    launched = true;
    for (let i = 0; i < 80 && !running; i += 1) {
      await new Promise((r) => setTimeout(r, 250));
      running = await probeCdp(cdpUrl, fetchImpl);
    }
    if (!running) throw new Error(`workspace browser did not come up on ${cdpUrl} within 20s`);
  }
  // 复用检查：已有同 URL 的标签页（登录态保留）→ 不重复打开
  try {
    const tabsRes = await fetchImpl(`${cdpUrl}/json/list`);
    if (tabsRes.ok) {
      const tabs = (await tabsRes.json()) as { type?: string; url?: string }[];
      const hit = tabs.find((t) => t.type === 'page' && typeof t.url === 'string' && t.url.startsWith(opts.url));
      if (hit) return { cdpUrl, launched, newTab: false, reused: true };
    }
  } catch {
    // 列表读取失败 → 走新开路径
  }
  // 新标签页（Chrome 111+ 需 PUT；URL 百分号编码）
  const res = await fetchImpl(`${cdpUrl}/json/new?${encodeURIComponent(opts.url)}`, { method: 'PUT' });
  return { cdpUrl, launched, newTab: res.ok, reused: false };
}

export async function workspaceBrowserStatus(opts: {
  port?: number;
  fetchImpl?: typeof fetch;
  stateFile?: string;
}): Promise<{ running: boolean; cdpUrl: string; tabs: { title?: string; url?: string }[] }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const port = opts.port ?? DEFAULT_CDP_PORT;
  const cdpUrl = `http://127.0.0.1:${port}`;
  const running = await probeCdp(cdpUrl, fetchImpl);
  let tabs: { title?: string; url?: string }[] = [];
  if (running) {
    try {
      const res = await fetchImpl(`${cdpUrl}/json/list`);
      if (res.ok) {
        tabs = ((await res.json()) as { type?: string; title?: string; url?: string }[])
          .filter((t) => t.type === 'page')
          .map(({ title, url }) => ({ title, url }));
      }
    } catch {
      // 标签页读取失败不致命
    }
  }
  return { running, cdpUrl, tabs };
}

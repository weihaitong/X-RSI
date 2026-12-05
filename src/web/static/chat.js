// E-RSI Web 操作台前端：chat 时间线 + 工具卡 + 批准流（内容绑定）+ job 进度卡。
// 无框架无构建：原生 ES module；markdown 用 vendored marked + DOMPurify（XSS 消毒）。
import { formatDuration, formatTokens } from './fmt.js';
import { menuKeyAction, statusSummary, resumeCommandText, fileRefFor } from './input-menu.js';
import { resolveOpsCardState, describeJobSnapshot, composeAnswer } from './card-state.js';
/* global marked, DOMPurify */

const $ = (sel) => document.querySelector(sel);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

const CSRF = 'ersi-web';

async function api(path, { method = 'GET', body, signal } = {}) {
  const headers = {};
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    headers['x-requested-with'] = CSRF;
  }
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal });
  if (res.status === 401 && !path.includes('/auth/')) {
    showLogin();
    throw new Error('unauthorized');
  }
  let json = null;
  try {
    json = await res.json();
  } catch {
    // 非 JSON
  }
  return { status: res.status, json };
}

function md(text) {
  return DOMPurify.sanitize(marked.parse(text ?? ''));
}

// ---------------------------------------------------------------- 状态

const state = {
  chatId: null, // null = 新对话
  runId: '',
  draft: null, // {runId, payloadHash}
  plan: null, // {runId, payloadHash, mode}
  modalMode: 'draft', // 弹窗语义：草稿批准 / 冻结计划执行
  shownOpsCards: new Set(), // 本会话已弹过的 runId 操作卡（状态查询重复触发去重）
  streaming: false,
  streamingChatId: null, // 流式中的会话（换会话浏览时 ≠ chatId）
  busy: false,
};

/** 输入候选面板：@ 引用仓库文件（只插路径，Agent 自行读取）；/ 快捷命令。 */
const inputMenu = { open: false, mode: 'file', q: '', items: [], active: 0 };
const FS_DEBOUNCE_MS = 150;
let fsDebounce = null;
let fsAbort = null;
const INPUT_TRIGGER_RE = /(?:^|\s)([@/])(\S*)$/;
const COMMANDS = [
  { cmd: '/status', desc: '运行状态概览' },
  { cmd: '/new', desc: '新建对话' },
  { cmd: '/resume', desc: '续跑指定 run（走浏览器批准）' },
  { cmd: '/help', desc: '快捷命令说明' },
];

/** 发送按钮可用性：流式中恒可点（作为暂停按钮）；空闲时需输入非空（空输入时釉色很淡、不可点）。 */
function updateSendState() {
  $('#send').disabled = state.streaming ? false : $('#input').value.trim() === '';
}

/** 发送/暂停按钮形态：流式中显示 ⏸（点击暂停本轮），空闲恢复发送图标。 */
const sendSvg = $('#send').innerHTML;
function renderSendButton() {
  $('#send').classList.toggle('pause', state.streaming);
  $('#send').title = state.streaming ? '暂停' : '发送';
  $('#send').innerHTML = state.streaming ? '⏸' : sendSvg;
}

/** 运行中状态：锁输入框、行内「正在思考…」、工具组「进行中」标记随 streaming 联动。 */
function setStreaming(on) {
  state.streaming = on;
  if (!on) state.streamingChatId = null;
  $('#input').disabled = on;
  renderSendButton();
  updateSendState();
  if (!on) removeThinkingInline();
  updateEmptyState();
  if (!on) finishTurn();
}

// ---------------------------------------------------------------- 侧栏宽度与显隐
// 拖动分隔条改宽（160–480px 夹紧）；« 隐藏 / ☰ 恢复（恢复上次宽度）；
// 宽度与隐藏态记 localStorage，刷新保持。

const SIDEBAR_MIN = 160;
const SIDEBAR_MAX = 480;

function setSidebarHidden(on) {
  $('#sidebar').classList.toggle('hidden', on);
  $('#show-sidebar').classList.toggle('hidden', !on);
  localStorage.setItem('ersi.sidebarHidden', on ? '1' : '0');
}

function loadSidebarPrefs() {
  const w = Number(localStorage.getItem('ersi.sidebarWidth'));
  if (Number.isFinite(w) && w > 0) {
    $('#sidebar').style.width = `${Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, w))}px`;
  }
  if (localStorage.getItem('ersi.sidebarHidden') === '1') setSidebarHidden(true);
}

$('#toggle-sidebar').addEventListener('click', () => setSidebarHidden(true));
$('#show-sidebar').addEventListener('click', () => setSidebarHidden(false));

let draggingSidebar = false;
$('#sidebar-resizer').addEventListener('pointerdown', () => {
  draggingSidebar = true;
  document.body.classList.add('dragging');
  $('#sidebar-resizer').classList.add('dragging');
});
document.addEventListener('pointermove', (e) => {
  if (!draggingSidebar) return;
  const w = Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, e.clientX));
  $('#sidebar').style.width = `${w}px`;
  localStorage.setItem('ersi.sidebarWidth', String(w));
});
document.addEventListener('pointerup', () => {
  if (!draggingSidebar) return;
  draggingSidebar = false;
  document.body.classList.remove('dragging');
  $('#sidebar-resizer').classList.remove('dragging');
});

// ---------------------------------------------------------------- 登录

function showLogin() {
  $('#login').classList.remove('hidden');
  $('#app').classList.add('hidden');
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const token = $('#token').value;
  const res = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  if (res.status !== 200) {
    $('#login-error').textContent = 'token 无效';
    $('#login-error').classList.remove('hidden');
    return;
  }
  $('#login-error').classList.add('hidden');
  $('#login').classList.add('hidden');
  $('#app').classList.remove('hidden');
  await loadSessions();
});

// ---------------------------------------------------------------- 会话列表

let fullSessionList = []; // 最近一次拉取的全量列表（展开/收起切换用，无需重复请求）
let sessionListExpanded = false; // 展开态：全量；收起态：最近 10 条

async function loadSessions() {
  const { status, json } = await api('/api/chat/sessions');
  if (status !== 200) return;
  fullSessionList = json;
  renderSessionList(sessionListExpanded ? json : json.slice(0, 10));
  updateShowMore();
  syncBusyPolling();
}

// ---------------------------------------------------------------- 忙会话轮询
// 有任一 busy 会话时每 5s 重拉会话列表（徽标步数/耗时实时推进）；全空闲停止轮询。

let busyPollTimer = null;

function syncBusyPolling() {
  const anyBusy = fullSessionList.some((c) => c.busy);
  if (anyBusy) {
    if (busyPollTimer) return; // 已在轮询
    busyPollTimer = setTimeout(async () => {
      busyPollTimer = null;
      await loadSessions();
    }, 5000);
  } else if (busyPollTimer) {
    clearTimeout(busyPollTimer);
    busyPollTimer = null;
  }
}

/** 展开/收起切换按钮：全量 ↔ 最近 10 条，同一按钮双向切换。 */
function updateShowMore() {
  const more = $('#show-more');
  if (fullSessionList.length <= 10) {
    more.classList.add('hidden');
    return;
  }
  more.classList.remove('hidden');
  more.textContent = sessionListExpanded ? '收起' : `展开其余 ${fullSessionList.length - 10} 个会话`;
}

$('#show-more').addEventListener('click', () => {
  sessionListExpanded = !sessionListExpanded;
  renderSessionList(sessionListExpanded ? fullSessionList : fullSessionList.slice(0, 10));
  updateShowMore();
});

/** 距今相对时间：刚刚 / N分钟 / N小时 / N天 / N个月 / N年（照外部工作台会话行）。 */
function formatRelativeSessionTime(value, now = Date.now()) {
  const t = new Date(value).getTime();
  if (!Number.isFinite(t)) return '';
  const minutes = Math.floor(Math.max(0, now - t) / 60000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes}分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}小时`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}天`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}个月`;
  return `${Math.floor(months / 12)}年`;
}

/** 完整时间（悬浮 title 展示）。 */
function formatExactSessionTime(value) {
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) return '时间未知';
  return d.toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

let lastSessionList = []; // 最近一次渲染的列表：相对时间 60s 定时刷新用

/** 渲染会话列表（loadSessions 前 10 与展开更多共用）；每行 = 标题 + 相对时间 + ⋯ 菜单按钮。 */
function renderSessionList(list) {
  lastSessionList = list;
  const ul = $('#session-list');
  ul.textContent = '';
  for (const c of list) {
    const li = el('li', 'session');
    li.dataset.chatId = c.chatId;
    li.dataset.createdAt = c.createdAt;
    if (c.chatId === state.chatId) li.classList.add('active');
    li.appendChild(el('span', 'session-title', c.title));
    const time = el('time', 'session-time', formatRelativeSessionTime(c.updatedAt));
    time.dateTime = c.updatedAt;
    time.title = formatExactSessionTime(c.updatedAt);
    li.appendChild(time);
    // 忙会话：进行中徽标（步数+耗时）+ ⏹ 停止按钮（刷新后依然有入口）
    if (c.busy) {
      const badge = el('span', 'session-badge');
      const secs = Number.isFinite(c.startedAtMs) ? Math.max(1, Math.round((Date.now() - c.startedAtMs) / 1000)) : 0;
      badge.textContent = `进行中 · ${c.steps ?? 0} 步 · ${formatDuration(secs)}`;
      li.appendChild(badge);
      const stop = el('button', 'session-stop', '⏹');
      stop.type = 'button';
      stop.title = '停止本会话';
      stop.addEventListener('click', (e) => {
        e.stopPropagation();
        void stopSession(c.chatId);
      });
      li.appendChild(stop);
    }
    const more = el('button', 'session-more', '⋯');
    more.type = 'button';
    more.title = '更多操作';
    more.addEventListener('click', (e) => {
      e.stopPropagation();
      // 同一行的菜单再点一次 → 收起
      if (sessionMenu.chat && sessionMenu.chat.chatId === c.chatId && !$('#session-menu').classList.contains('hidden')) {
        closeSessionMenu();
        return;
      }
      openSessionMenu(c, more);
    });
    li.appendChild(more);
    li.addEventListener('click', () => {
      closeSessionHover();
      openChat(c.chatId, c.createdAt);
    });
    li.addEventListener('pointerenter', () => openSessionHover(c, li));
    li.addEventListener('pointerleave', () => {
      clearTimeout(hoverLeaveTimer);
      hoverLeaveTimer = setTimeout(closeSessionHover, 120); // 留 120ms 给指针进入卡片
    });
    ul.appendChild(li);
  }
}

/** 高亮当前会话：切会话/新建/首帧拿到 chatId 时同步行高亮（不重拉列表）。 */
function syncSessionActive() {
  for (const row of $('#session-list').querySelectorAll('.session')) {
    row.classList.toggle('active', row.dataset.chatId === state.chatId);
  }
}

// 相对时间定时刷新（刚刚 → N分钟 的推移）
setInterval(() => {
  for (const timeEl of $('#session-list').querySelectorAll('.session-time')) {
    const chatId = timeEl.closest('.session')?.dataset.chatId;
    const c = lastSessionList.find((x) => x.chatId === chatId);
    if (c) timeEl.textContent = formatRelativeSessionTime(c.updatedAt);
  }
}, 60000);

// ---------------------------------------------------------------- 会话行悬浮预览
// 悬浮行右侧弹出小卡：第一条命令（两行截断）+ 时间；移入卡片保持、移出/外点/滚动/Escape 关闭。

let hoverLeaveTimer = null;

function openSessionHover(c, anchor) {
  clearTimeout(hoverLeaveTimer);
  const card = $('#session-hover');
  card.textContent = '';
  card.appendChild(el('div', 'session-hover-text', c.firstMessage || c.title));
  card.appendChild(el('div', 'session-hover-time', `${formatRelativeSessionTime(c.updatedAt)} · ${formatExactSessionTime(c.updatedAt)}`));
  card.classList.remove('hidden');
  const rect = anchor.getBoundingClientRect();
  card.style.top = `${Math.max(8, Math.min(rect.top, window.innerHeight - 96))}px`;
  card.style.left = `${Math.min(rect.right + 8, window.innerWidth - 300)}px`;
}

function closeSessionHover() {
  clearTimeout(hoverLeaveTimer);
  $('#session-hover').classList.add('hidden');
}

$('#session-hover').addEventListener('pointerenter', () => clearTimeout(hoverLeaveTimer));
$('#session-hover').addEventListener('pointerleave', closeSessionHover);

// ---------------------------------------------------------------- 会话行菜单
// 共享 popover：⋯ 按钮定位（getBoundingClientRect + 视口夹紧）；
// 外点/Escape/滚动关闭；编辑标题 prompt 改名；删除在菜单内二次确认；
// 当前流式中的会话删除项禁用；删的是当前打开的会话 → 重置为新对话。

let sessionMenu = { chat: null, confirming: false };

function openSessionMenu(c, anchor) {
  sessionMenu = { chat: c, confirming: false };
  const menu = $('#session-menu');
  renderSessionMenu();
  menu.classList.remove('hidden');
  const rect = anchor.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(rect.right - 176, window.innerWidth - 184))}px`;
  menu.style.top = `${Math.min(rect.bottom + 5, window.innerHeight - 128)}px`;
}

function closeSessionMenu() {
  sessionMenu = { chat: null, confirming: false };
  $('#session-menu').classList.add('hidden');
}

function renderSessionMenu() {
  const menu = $('#session-menu');
  menu.textContent = '';
  const c = sessionMenu.chat;
  if (!c) return;
  if (sessionMenu.confirming) {
    menu.appendChild(el('div', 'session-menu-confirm-text', '确定删除这个会话？'));
    const actions = el('div', 'session-menu-confirm-actions');
    const del = el('button', 'is-danger', '删除');
    del.addEventListener('click', () => void confirmDeleteChat(c));
    const cancel = el('button', '', '取消');
    cancel.addEventListener('click', closeSessionMenu);
    actions.appendChild(del);
    actions.appendChild(cancel);
    menu.appendChild(actions);
    return;
  }
  const rename = el('button', '', '编辑标题');
  rename.addEventListener('click', async () => {
    const title = window.prompt('会话名称', c.title || '');
    closeSessionMenu();
    if (title !== null && title.trim() && title.trim() !== c.title) {
      if (title.trim().length > 40) {
        addBubble('system', { error: '标题不能超过 40 字' });
        return;
      }
      const { status } = await api(`/api/chat/sessions/${c.chatId}/rename`, { method: 'POST', body: { title: title.trim() } });
      if (status !== 200) {
        addBubble('system', { error: `重命名失败 ${status}` });
        return;
      }
      await loadSessions();
    }
  });
  const del = el('button', 'is-danger', '删除会话');
  // 流式中的会话不可删：JSONL 删掉后事件续写会产生孤儿文件；
  // 跟的是流式中的会话（streamingChatId），换会话浏览时防线不失效
  del.disabled = state.streaming && state.streamingChatId === c.chatId;
  del.title = del.disabled ? '对话进行中，无法删除' : '';
  del.addEventListener('click', () => {
    sessionMenu.confirming = true;
    renderSessionMenu();
  });
  menu.appendChild(rename);
  menu.appendChild(del);
}

async function confirmDeleteChat(c) {
  closeSessionMenu(); // 先关菜单：401 时 showLogin 接管，菜单不悬空
  let status = 0;
  try {
    ({ status } = await api(`/api/chat/sessions/${c.chatId}`, { method: 'DELETE', body: {} }));
  } catch {
    return; // 401：api() 已切登录页
  }
  if (status !== 200) {
    addBubble('system', { error: `删除失败 ${status}` });
    await loadSessions();
    return;
  }
  if (state.chatId === c.chatId) resetToNewChat();
  await loadSessions();
}

document.addEventListener('mousedown', (e) => {
  // 跳过 ⋯ 按钮自身：其 click 处理器负责开合切换（mousedown 先于 click 会先关再开）
  if (e.target.closest('.session-more')) return;
  if (sessionMenu.chat && !$('#session-menu').contains(e.target)) closeSessionMenu();
  if (!$('#session-hover').contains(e.target)) closeSessionHover();
  if (inputMenu.open && e.target !== $('#input') && !$('#input-menu').contains(e.target)) closeInputMenu();
});
window.addEventListener('scroll', () => {
  if (sessionMenu.chat) closeSessionMenu();
  closeSessionHover();
  if (inputMenu.open) closeInputMenu();
}, true);
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeSessionMenu();
    closeSessionHover();
    if (inputMenu.open) closeInputMenu();
  }
});

function resetToNewChat() {
  state.chatId = null;
  state.cursor = null;
  localStorage.removeItem('ersi.lastChatId'); // 新对话：不再恢复旧会话
  state.shownOpsCards = new Set(); // 卡去重按会话隔离：新对话不受上一会话影响
  persistedCards.clear();
  abortJobCards(); // 新对话：中止上一会话遗留的 job 卡 SSE
  $('#timeline').textContent = '';
  $('#load-earlier').classList.add('hidden');
  syncSessionActive();
  updateEmptyState(); // 时间线已清空 → 显示品牌空态（图标 + 愿景）
}

/** 停止会话（只作用于该 chatId）：POST /api/chat/stop，成功后刷新会话列表清徽标。 */
async function stopSession(chatId) {
  const { status } = await api('/api/chat/stop', { method: 'POST', body: { chatId } });
  if (status !== 200) {
    addBubble('system', { error: `停止失败 ${status}` });
    return;
  }
  await loadSessions();
}

function nowHHMM(iso) {
  const d = iso ? new Date(iso) : new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** 展示区时间行（新会话开头 / 打开会话开头）。 */
function printTimeLine(text, prepend = false) {
  const line = el('div', 'time-line', text);
  if (prepend) timeline.insertBefore(line, timeline.firstChild);
  else timeline.appendChild(line);
  updateEmptyState();
}

$('#new-chat').addEventListener('click', resetToNewChat);

// ---------------------------------------------------------------- 时间线渲染

const timeline = $('#timeline');

/** 空会话展示大 logo + 愿景；有内容后隐藏。 */
function updateEmptyState() {
  const hasContent = timeline.children.length > 0 || state.streaming;
  $('#empty-state').classList.toggle('hidden', hasContent);
}

// 工具过程（参照工作台形态）：turn 内思考与命令步骤收进「执行了命令」折叠组，
// 运行中自动展开（当前命令持续可见）；turn 完成后收拢为一行「本轮结束 · 用时 X」（只表示这一轮结束，不代表任务完成），
// 点击 > 箭头再展开看过程。每步摘要 = 图标 + 动作标签 + 人话描述；思考为独立 💭 条目
let toolGroup = null;
const toolInFlight = new Map(); // toolCallId → step
let currentInFlight = null; // 最近一个未完成的 step
let pendingThinking = ''; // 首个工具开始前的思考缓冲
let anyToolStarted = false; // 本轮是否已有工具开始（结束后的文本视为最终答复）
let turnStartedAt = 0;
let turnDone = false;

// 工具名 → 动作标签；图标只保留两个：运行命令 ⌨（bash）、思考 💭（思考条目）
const TOOL_META = {
  bash: { label: '运行命令', icon: '⌨' },
  read: { label: '阅读文件' },
  edit: { label: '编辑文件' },
  write: { label: '写入文件' },
  grep: { label: '查找内容' },
  find: { label: '查找文件' },
  ls: { label: '浏览目录' },
  ersi_wbterm: { label: '远端命令' },
  ersi_workspace_browser: { label: '工作区浏览器' },
  ersi_wbterm_auth: { label: '凭证同步' },
  ersi_plan: { label: '生成优化计划' },
  ersi_show_draft: { label: '查看草稿' },
  ersi_draft_remove: { label: '修改草稿' },
  ersi_draft_add: { label: '修改草稿' },
  ersi_status: { label: '查询状态' },
  ersi_report: { label: '生成报告' },
};

function metaFor(name) {
  return TOOL_META[name ?? ''] ?? { label: name ?? '工具' };
}

/** 命令 → 人话描述（模板分析；未识别则截断原命令）。 */
function describeCommand(cmd) {
  const c = (cmd ?? '').trim();
  if (!c) return '';
  const bin = (c.split(/\s+/)[0] ?? '').split('/').pop() ?? '';
  const rest = c.slice(c.split(/\s+/)[0]?.length ?? 0).trim();
  switch (bin) {
    case 'ls': return `列出 ${rest ? rest.split(' ')[0] : '目录'} 内容`;
    case 'grep': return `查找 ${rest.slice(0, 60)}`;
    case 'cat': return `阅读 ${rest.split(' ')[0] ?? ''}`;
    case 'node': return `运行 ${rest.split(' ')[0] ?? ''}`;
    case 'which': return `检查 ${rest}`;
    case 'curl': return `请求 ${rest.slice(0, 60)}`;
    case 'mkdir': return `创建目录 ${rest}`;
    case 'rm': return `删除 ${rest.slice(0, 60)}`;
    default: return c.slice(0, 80);
  }
}

/** 每步的人话描述：命令模板分析 / 专属工具参数。 */
function stepDescription(payload, name) {
  const args = payload.args ?? payload.input ?? {};
  if (name === 'bash') return describeCommand(args.command);
  if (name === 'ersi_wbterm') return describeCommand(args.command);
  if (name === 'ersi_wbterm_auth') return args.action === 'login' ? `login ${args.service ?? ''}` : (args.action ?? '');
  if (name === 'ersi_workspace_browser') return args.url ?? args.action ?? '';
  if (name === 'ersi_plan') return args.target ?? '';
  if (name === 'ersi_status' || name === 'ersi_report' || name === 'ersi_show_draft') return args.runId ?? '';
  if (name === 'ersi_draft_remove' || name === 'ersi_draft_add') return (args.ids ?? [args.id]).join(', ');
  return args.command ?? args.path ?? args.pattern ?? args.url ?? args.target ?? args.id ?? args.action ?? '';
}

function stepSection(body, title, text) {
  const sec = el('div', 'step-section');
  sec.appendChild(el('div', 'step-section-title', title));
  const pre = el('pre', 'step-section-content');
  pre.textContent = text;
  sec.appendChild(pre);
  body.appendChild(sec);
  return pre;
}

function createStep(name, payload) {
  const meta = metaFor(name);
  const details = el('details', 'tool-step');
  const summary = el('summary');
  const head = el('span', 'step-head');
  if (meta.icon) head.appendChild(el('span', 'step-icon', meta.icon));
  head.appendChild(el('span', 'step-label', meta.label));
  const desc = stepDescription(payload, name);
  if (desc) head.appendChild(el('span', 'step-desc', desc));
  const status = el('span', 'tool-status running', '进行中…');
  head.appendChild(status);
  summary.appendChild(head);
  details.appendChild(summary);
  const body = el('div', 'step-body');
  details.appendChild(body);
  return { details, body, status, startedAt: Date.now() };
}

/** 思考独立条目：💭 + 预览（默认折叠，展开全文）；在途时插到当前步骤之前。 */
function addThinkingEntry(delta, target = timeline) {
  const group = ensureToolGroup(target);
  let entry = group.lastThink;
  if (!entry || entry.closed) {
    const details = el('details', 'tool-think');
    const summary = el('summary');
    const head = el('span', 'think-head');
    head.appendChild(el('span', 'step-icon', '💭'));
    head.appendChild(el('span', 'think-preview'));
    summary.appendChild(head);
    details.appendChild(summary);
    const pre = el('div', 'think-content');
    details.appendChild(pre);
    entry = { details, pre, text: '', closed: false };
    group.lastThink = entry;
    if (currentInFlight) group.list.insertBefore(details, currentInFlight.details);
    else group.list.appendChild(details);
  }
  entry.text += delta;
  entry.pre.textContent = entry.text;
  entry.details.querySelector('.think-preview').textContent = entry.text.slice(0, 60);
  updateEmptyState();
  scrollBottom();
}

function ensureToolGroup(target = timeline) {
  if (!toolGroup || toolGroup.target !== target) {
    const details = el('details', 'tool-group');
    const summary = el('summary');
    const head = el('span', 'tool-group-head');
    const label = el('span', 'tool-group-label', '执行了命令');
    head.appendChild(label);
    const expand = el('span', 'link expand-all', '展开全部');
    expand.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const open = expand.textContent === '展开全部';
      details.querySelectorAll('.tool-step, .tool-think').forEach((d) => {
        d.open = open;
      });
      expand.textContent = open ? '收起全部' : '展开全部';
    });
    head.appendChild(expand);
    summary.appendChild(head);
    const list = el('div', 'tool-list');
    details.appendChild(list);
    target.appendChild(details);
    toolGroup = { target, details, list, lastThink: null, label };
  }
  return toolGroup;
}

function resetToolGroup(atMs) {
  toolGroup = null;
  toolInFlight.clear();
  currentInFlight = null;
  pendingThinking = '';
  anyToolStarted = false;
  turnStartedAt = Number.isFinite(atMs) ? atMs : Date.now();
  turnDone = false;
}

/** turn 结束收尾：完成后收拢过程为一行「本轮结束 · 用时 X」（暂停则为「已暂停 · 用时 X」，
    点击 > 展开）；有 token 用量时在末尾追加用量行；无工具轮次保留普通收尾行。 */
function finishTurn(payload = {}, target = timeline, at) {
  if (turnDone) return;
  turnDone = true;
  const endMs = at ? Date.parse(at) : Date.now();
  const secs = Math.max(1, Math.round(((Number.isFinite(endMs) ? endMs : Date.now()) - turnStartedAt) / 1000));
  const steps = typeof payload.steps === 'number' && payload.steps > 0 ? ` · 共 ${payload.steps} 步` : ''; // 0 步轮次保持现状单行
  const label = payload.paused ? `已暂停 · 用时 ${formatDuration(secs)}` : `本轮结束${steps} · 用时 ${formatDuration(secs)}`;
  if (anyToolStarted && toolGroup && toolGroup.target === target) {
    toolGroup.details.open = false; // 收拢隐藏思考与行动过程
    toolGroup.label.textContent = label;
  } else {
    target.appendChild(el('div', 'turn-footer', label));
  }
  if (payload.tokens) target.appendChild(usageLine(payload.tokens, at));
  updateEmptyState();
  scrollBottom();
}

/** 用量行：本轮 token 总量 + 完成时间（最终结论最下方）。 */
function usageLine(tokens, at) {
  return el('div', 'usage-line', `用量 ${formatTokens(tokens)} tok · ${nowHHMM(at)}`);
}

function addToolItem(payload, target = timeline) {
  const group = ensureToolGroup(target);
  const name = payload.name ?? '';
  if (payload.phase === 'start') {
    // 首个工具前的思考缓冲 → 独立条目（插到该步骤之前）
    if (pendingThinking) {
      addThinkingEntry(pendingThinking, target);
      pendingThinking = '';
    }
    const argsText = JSON.stringify(payload.args ?? {}, null, 2);
    const step = createStep(name, payload);
    stepSection(step.body, '入参', argsText.length > 4096 ? `${argsText.slice(0, 4096)}\n…(截断)` : argsText);
    if (!anyToolStarted) group.details.open = true; // 运行中自动展开：当前命令持续可见
    group.list.appendChild(step.details);
    group.lastThink = null; // 思考与下一步骤交替
    const id = payload.toolCallId ?? `t-${Date.now()}`;
    toolInFlight.set(id, step);
    currentInFlight = step;
    anyToolStarted = true;
  } else {
    const inflightStep = payload.toolCallId ? toolInFlight.get(payload.toolCallId) : undefined;
    const step = inflightStep ?? createStep(name, payload);
    const text = payload.text ?? '';
    const capped = text.length > 8000 ? `${text.slice(0, 8000)}\n…(截断)` : text;
    if (capped) stepSection(step.body, '结果', capped);
    const dur = payload.durationMs != null
      ? Math.max(1, Math.round(payload.durationMs / 1000))
      : (inflightStep ? Math.max(1, Math.round((Date.now() - inflightStep.startedAt) / 1000)) : null);
    const failed = payload.isError === true || /failed|aborted|mismatch|rejected|exit [1-9]/i.test(text);
    step.status.textContent = `${failed ? '失败' : '完成'}${dur ? ` · ${dur}s` : ''}`;
    step.status.className = `tool-status ${failed ? 'fail' : 'ok'}`;
    if (payload.toolCallId) {
      toolInFlight.delete(payload.toolCallId);
      if (currentInFlight === step) currentInFlight = null;
    }
    if (!step.details.parentElement) group.list.appendChild(step.details);
  }
  updateEmptyState();
  scrollBottom();
}

function addBubble(kind, payload, target = timeline, at, live = true) {
  if (kind === 'tool') {
    addToolItem(payload, target);
    return null;
  }
  // card 事件：job/操作卡重放（按实时状态渲染）；runId 回填防重集合
  if (kind === 'card') {
    const runId = payload.runId;
    const cardKind = payload.cardKind;
    if (runId) {
      state.shownOpsCards.add(runId); // 历史重放防重复弹卡
      persistedCards.add(`${cardKind}:${runId}`); // 历史重放防重复落盘
    }
    if (cardKind === 'job') jobCard(runId, target, at);
    else if (cardKind === 'ops' && runId) void renderOpsCard(runId, target);
    return null;
  }
  // done 事件：不渲染气泡，只做回合收尾（收拢过程 + 用量行）；历史页会重放它
  if (kind === 'assistant' && payload.done) {
    finishTurn(payload, target, at);
    return null;
  }
  const div = el('div', `msg ${kind}`);
  if (kind === 'assistant' && payload.delta && !payload.done) {
    const last = target.lastElementChild;
    if (last && last.classList.contains('assistant') && last.dataset.open === '1') {
      // 流式安全：按原始 markdown 累积后整段重渲染——分片单独解析会切断表格/代码块；
      // 重渲染会重建选项卡 → 先捕获选择状态再恢复（自定义输入不清空）
      const bodyEl = last.querySelector('.body');
      const raw = (last._raw ?? '') + payload.delta;
      last._raw = raw;
      const prev = captureChoicesState(bodyEl);
      bodyEl.innerHTML = md(raw);
      renderChoices(bodyEl, prev);
      scrollBottom();
      return;
    }
  }
  const body = el('div', 'body');
  if (kind === 'user') {
    resetToolGroup(at ? Date.parse(at) : undefined); // 每轮独立过程组（历史页同样生效）
    div.appendChild(el('div', 'msg-meta', `${nowHHMM(at)}（你）`));
    body.textContent = payload.text;
  } else if (kind === 'assistant') {
    div._raw = payload.delta ?? '';
    body.innerHTML = md(div._raw);
    renderChoices(body);
    div.dataset.open = payload.done ? '0' : '1';
  } else if (kind === 'system') {
    if (payload.error) {
      body.innerHTML = md(`**⚠ ${payload.error}**`);
      div.classList.add('alert');
      // 模型空轮/服务异常：附「重试」按钮，原样重发上一条消息
      if (payload.retryable && target === timeline) {
        const actions = el('div', 'card-actions');
        const btn = el('button', 'secondary', '重试');
        btn.addEventListener('click', () => {
          if (state.lastUserText) {
            $('#input').value = state.lastUserText;
            void send();
          }
        });
        actions.appendChild(btn);
        div.appendChild(actions);
      }
    } else {
      body.innerHTML = md(payload.note ?? '');
      div.classList.add('note');
      // 排队提示：附「停止本会话」（中止当前轮 + 取消排队消息）——只随直播流渲染，历史重放不带动作
      if (payload.queued && live) {
        const actions = el('div', 'card-actions');
        const btn = el('button', 'secondary', '停止本会话');
        btn.addEventListener('click', () => {
          const chatId = state.streamingChatId ?? state.chatId;
          if (chatId) void stopSession(chatId);
        });
        actions.appendChild(btn);
        div.appendChild(actions);
      }
    }
    div.dataset.open = '0';
  }
  div.appendChild(body);
  target.appendChild(div);
  updateEmptyState();
  scrollBottom();
  return div;
}

// ---------------------------------------------------------------- 选项卡（choices 围栏）
// 模型在最终答复末尾用 ```choices 围栏输出 JSON 提问 → 渲染为可点击选项卡：
// 推荐项带「推荐」徽标、可选自定义回答、提交/跳过；提交内容以用户消息身份走正常发送流。
// 解析失败/结构不对 → 保持普通代码块展示（优雅回退）。所有文本经 textContent 上屏，无 XSS 面。

/** 流式重渲染前捕获当前卡片状态（选择/自定义文本/已提交/已跳过），渲染后恢复。 */
function captureChoicesState(bodyEl) {
  if (bodyEl.dataset.choicesSkipped === '1') return { skipped: true };
  const card = bodyEl.querySelector('.choice-card');
  if (!card) return null;
  return {
    selected: [...card.querySelectorAll('.choice-option.selected')].map((o) => o.dataset.opt),
    custom: card.querySelector('.choice-custom input')?.value ?? '',
    skipped: false,
    status: card.querySelector('.choice-status')?.textContent ?? '',
  };
}

/** 将 body 中的 ```choices JSON 代码块替换为可交互选项卡；prev 为流式恢复状态。 */
function renderChoices(bodyEl, prev = null) {
  if (prev?.skipped) {
    bodyEl.querySelectorAll('pre code.language-choices').forEach((c) => c.closest('pre')?.remove());
    return;
  }
  for (const codeEl of [...bodyEl.querySelectorAll('pre code.language-choices')]) {
    const pre = codeEl.closest('pre');
    if (!pre) continue;
    let spec;
    try {
      spec = JSON.parse(codeEl.textContent ?? '');
    } catch {
      continue; // 非法 JSON → 保持代码块
    }
    if (!spec || typeof spec !== 'object' || !Array.isArray(spec.options)) continue;
    pre.replaceWith(buildChoiceCard(spec, prev));
  }
}

/** choices 答案放入输入框：替换现有内容、聚焦、光标置尾——预填不发送，由用户确认后回车/点发送。 */
function putIntoComposer(text) {
  const input = $('#input');
  input.value = text;
  updateSendState();
  input.focus();
  const caret = text.length;
  input.setSelectionRange(caret, caret);
}

function buildChoiceCard(spec, prev) {
  const card = el('div', 'choice-card');
  card.appendChild(el('div', 'choice-question', spec.question ?? ''));
  const multi = spec.multiSelect === true;
  const allowCustom = spec.allowCustom === true;
  let selected = new Set(Array.isArray(prev?.selected) ? prev.selected : []);
  const custom = el('input');
  custom.placeholder = '输入自定义回答…';
  if (prev?.custom) custom.value = prev.custom;

  const statusEl = el('div', 'choice-status muted');
  if (prev?.status) statusEl.textContent = prev.status;

  const optsWrap = el('div', 'choice-opts');
  const sync = () => {
    for (const row of optsWrap.querySelectorAll('.choice-option')) {
      row.classList.toggle('selected', selected.has(row.dataset.opt));
    }
  };
  for (const o of spec.options) {
    if (!o || typeof o.label !== 'string') continue;
    const id = String(o.id ?? o.label);
    const row = el('div', 'choice-option');
    row.dataset.opt = id;
    row.appendChild(el('span', 'choice-dot'));
    row.appendChild(el('span', 'choice-label', o.label));
    if (o.recommended) row.appendChild(el('span', 'choice-badge', '推荐'));
    row.addEventListener('click', () => {
      custom.value = '';
      if (multi) {
        if (selected.has(id)) selected.delete(id);
        else selected.add(id);
      } else {
        selected = new Set([id]);
      }
      sync();
      if (!multi) {
        // 单选：点击选项即预填输入框（可再点其他选项覆盖改选），不自动发送
        const answer = composeAnswer(spec.options, [id], '');
        if (!answer) return; // 空 label 选项：不动作，不清空已输入草稿
        putIntoComposer(answer);
        statusEl.textContent = '已放入输入框 · 可继续改选';
        return;
      }
      submit.focus();
      statusEl.textContent = `已选 ${selected.size} 项 · 点「提交」放入输入框`;
    });
    optsWrap.appendChild(row);
  }
  sync();
  const customRow = el('div', 'choice-custom');
  customRow.appendChild(custom);
  custom.addEventListener('input', () => {
    if (custom.value.trim() !== '') {
      selected.clear();
      sync();
      statusEl.textContent = '将放入输入框 · 点「提交」';
    } else {
      statusEl.textContent = '';
    }
  });

  const actions = el('div', 'choice-actions');
  const submit = el('button', '', '提交');
  const skip = el('button', 'secondary', '跳过');
  submit.addEventListener('click', () => {
    const answer = composeAnswer(spec.options, [...selected], custom.value);
    if (!answer) return;
    // 选择预填进输入框（可继续改选覆盖），由用户确认后发送
    putIntoComposer(answer);
    statusEl.textContent = '已放入输入框 · 可继续改选';
  });
  skip.addEventListener('click', () => {
    bodyElOf(card).dataset.choicesSkipped = '1';
    card.remove();
  });

  card.appendChild(optsWrap);
  if (allowCustom) card.appendChild(customRow);
  card.appendChild(statusEl);
  card.appendChild(actions);
  return card;
}

/** 卡片所在消息体（跳过状态挂在 body 上，流式重渲染可恢复）。 */
function bodyElOf(node) {
  return node.closest('.body') ?? timeline;
}

function addCard(cls, title, bodyNode, target = timeline) {
  const card = el('div', `card ${cls}`);
  card.appendChild(el('div', 'card-head', title));
  card.appendChild(bodyNode);
  target.appendChild(card);
  updateEmptyState();
  scrollBottom();
  return card;
}

/** 运行结论：SUMMARY.md 内联渲染进当前窗口卡片（同窗口原则，不主动弹新标签）。 */
async function appendConclusion(container, runId, phase) {
  const details = el('details', 'conclusion');
  details.open = true;
  details.appendChild(el('summary', '', '运行结论'));
  const body = el('div', 'conclusion-body');
  let ok = false;
  try {
    const res = await fetch(`/api/artifacts/${runId}/SUMMARY.md`);
    if (res.status === 200) {
      body.innerHTML = md(await res.text());
      ok = true;
    }
  } catch {
    // 拉取失败 → 按无报告兜底
  }
  if (!ok) {
    body.appendChild(el('p', '', `phase: ${phase}`));
    body.appendChild(el('p', 'muted', '无 SUMMARY 报告'));
  } else {
    const link = el('a', 'muted', '新标签页打开');
    link.href = `/api/artifacts/${runId}/SUMMARY.md`;
    link.target = '_blank';
    link.rel = 'noopener';
    body.appendChild(link);
  }
  details.appendChild(body);
  container.appendChild(details);
}

/** job 进度卡：快照渲染（历史重放/刷新）+ SSE 续显 + 终态总计与失败重试。
 *  target 线程化：历史分页页签容器内同样正确渲染。
 *  SSE 连接按卡中止：换会话/新对话时 abort，不积累长连接。 */
const jobCardAborts = new Set();

function jobCard(runId, target = timeline, startedAt) {
  const body = el('div', 'card-body');
  const card = addCard('job', `执行进度 · ${runId}`, body, target);
  body.innerHTML = '<div class="job-line">phase: …</div><pre class="job-log"></pre>';
  const logEl = body.querySelector('.job-log');
  const lineEl = body.querySelector('.job-line');
  const ctrl = new AbortController();
  jobCardAborts.add(ctrl);
  void (async () => {
    // 历史重放：先取状态快照，终态直接渲染总计与结论（不再挂 SSE 长连接）
    let terminal = false;
    try {
      const { status, json } = await api(`/api/ops/status/${runId}`);
      if (status === 200 && json && (json.phase === 'completed' || json.phase === 'failed')) {
        terminal = true;
        body.dataset.conclusionShown = '1';
        lineEl.textContent = `phase: ${json.phase}`;
        renderJobTotals(body, {
          rounds: Array.isArray(json.rounds) ? json.rounds.length : 0,
          steps: typeof json.steps === 'number' ? json.steps : 0,
          startedAt: startedAt ?? null,
          endedAt: typeof json.finishedAt === 'string' ? json.finishedAt : undefined,
          failed: json.phase === 'failed',
          runId,
        });
        if (json.phase === 'completed') void appendConclusion(body, runId, json.phase);
      }
    } catch {
      // 快照失败 → 交给 SSE 续显
    }
    if (terminal) {
      jobCardAborts.delete(ctrl);
      return;
    }
    try {
      const res = await fetch(`/api/ops/jobs/${runId}/events`, { signal: ctrl.signal });
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (!frame.startsWith('data: ')) continue;
          const { kind, payload } = JSON.parse(frame.slice(6));
          if (kind !== 'job') continue;
          lineEl.textContent = `phase: ${payload.phase} · round: ${payload.round} · step: ${payload.step}`;
          if (payload.logTail) {
            logEl.textContent += payload.logTail;
            logEl.scrollTop = logEl.scrollHeight;
          }
          // 窗口暂停 → 情境卡给「续跑」（意图驱动，非固定按钮）
          if (payload.phase === 'paused' && !body.dataset.resumeShown) {
            body.dataset.resumeShown = '1';
            const actions = el('div', 'card-actions');
            const btn = el('button', '', '续跑');
            btn.addEventListener('click', () => void startJobOp('resume', runId));
            actions.appendChild(btn);
            body.appendChild(actions);
          }
          // 终态以总计帧判定（陈旧 failed 快照帧不带 steps/rounds，不提前收卡）：
          // 总计 + 同窗口内联结论（conclusionShown 防重：SSE 重连/重复事件不二次渲染）
          if ((payload.phase === 'completed' || payload.phase === 'failed') && (payload.steps != null || payload.rounds != null) && !body.dataset.conclusionShown) {
            body.dataset.conclusionShown = '1';
            renderJobTotals(body, { rounds: payload.rounds ?? 0, steps: payload.steps ?? 0, startedAt: payload.startedAt ?? startedAt ?? null, endedAt: payload.endedAt, failed: payload.phase === 'failed', runId });
            if (payload.phase === 'completed') void appendConclusion(body, runId, payload.phase);
          }
        }
      }
    } catch {
      // 连接中断/中止 → 状态可经聊天「看下状态」查询
    } finally {
      jobCardAborts.delete(ctrl);
    }
  })();
  return card;
}

/** 换会话/新对话时中止所有 job 卡 SSE 连接（不积累长连接）。 */
function abortJobCards() {
  for (const c of jobCardAborts) c.abort();
  jobCardAborts.clear();
}

/** job 卡终态总计：「共 N 轮 · M 步 · 用时 X」；失败附「重试」按钮（侧栏删除后的唯一入口）。 */
function renderJobTotals(body, { rounds, steps, startedAt, endedAt, failed, runId }) {
  const line = el('div', 'job-totals');
  line.textContent = describeJobSnapshot({ rounds, steps, startedAt, endedAt });
  body.appendChild(line);
  if (failed) {
    const actions = el('div', 'card-actions');
    const btn = el('button', '', '重试');
    btn.addEventListener('click', () => void startJobOp('resume', runId));
    actions.appendChild(btn);
    body.appendChild(actions);
  }
}

/** ops 卡重放：同步建卡骨架（历史分页页签移动前已挂载），再按实时状态异步填充
 * （草稿→批准 / 已冻结→执行 / 终态→完成标签 / 查询失败→状态未知）。 */
async function renderOpsCard(runId, target = timeline) {
  const body = el('div', 'card-body');
  addCard('ops', `操作 · ${runId}`, body, target);
  body.innerHTML = md('_查询状态…_');
  let plan, st;
  try {
    plan = await api(`/api/plan/${runId}`);
    st = await api(`/api/ops/status/${runId}`);
  } catch {
    body.innerHTML = md('**状态查询失败，请稍后重试**');
    return;
  }
  const phase = st.status === 200 ? st.json?.phase : null;
  const mode = resolveOpsCardState(plan.status === 200, phase);
  body.innerHTML = md(`**${runId}**`);
  if (mode === 'missing') {
    body.appendChild(el('div', 'ops-done', '状态未知，未渲染操作'));
    return;
  }
  if (mode === 'done') {
    body.appendChild(el('div', 'ops-done', phase === 'failed' ? '已失败 · 可在日志或报告中查看原因' : '已完成'));
    return;
  }
  const actions = el('div', 'card-actions');
  if (mode === 'draft') {
    const btn = el('button', '', '查看草稿并批准');
    btn.addEventListener('click', () => void openDraftModal(runId));
    actions.appendChild(btn);
  } else {
    const btn = el('button', 'ok', '执行');
    btn.addEventListener('click', () => void startJobOp('run', runId));
    actions.appendChild(btn);
  }
  body.appendChild(actions);
}

// ---------------------------------------------------------------- 卡持久化
// job/操作卡以 kind='card' 事件写进会话 JSONL（刷新/换端重放）；
// 同一会话同 (cardKind, runId) 只落一张；历史重放时回填集合防重复落盘。

const persistedCards = new Set();

async function persistCard(cardKind, runId) {
  const chatId = state.chatId;
  if (!chatId) return;
  const key = `${cardKind}:${runId}`;
  if (persistedCards.has(key)) return;
  persistedCards.add(key);
  try {
    await api('/api/chat/events', { method: 'POST', body: { chatId, kind: 'card', payload: { cardKind, runId } } });
  } catch {
    // 落盘失败不影响弹卡（下次重放会丢，可接受）
  }
}

function scrollBottom() {
  const wrap = $('#timeline-wrap');
  wrap.scrollTop = wrap.scrollHeight;
}

// ---------------------------------------------------------------- 发送消息

// 行内「正在思考…」提示：紧贴用户消息下方（非顶部 sticky）；助手第一条内容到达即消失
let thinkingInline = null;

function showThinkingInline() {
  removeThinkingInline();
  thinkingInline = el('div', 'thinking-inline', '正在思考…');
  timeline.appendChild(thinkingInline);
  scrollBottom();
}

function removeThinkingInline() {
  if (thinkingInline) {
    thinkingInline.remove();
    thinkingInline = null;
  }
}

// URL 意图拦截：仅当整条消息就是一个网址时本地打开（用户本人输入 = 用户意图，不经模型）；
// 「打开 X 并做 Y」等复合请求一律交给 agent（它有 ersi_workspace_browser 工具可编排完整流程）
const URL_ONLY_RE = /^https?:\/\/\S+$/i;

function extractOpenUrl(text) {
  const t = text.trim();
  return URL_ONLY_RE.test(t) ? t : null;
}

async function maybeOpenUrl(text) {
  const url = extractOpenUrl(text);
  if (!url) return false;
  window.open(url, '_blank', 'noopener'); // 必须在用户手势内同步调用
  addBubble('user', { text });
  addBubble('system', { note: `已在浏览器新标签页打开：${url}` });
  try {
    const { status, json } = await api('/api/chat/events', {
      method: 'POST',
      body: { chatId: state.chatId ?? undefined, kind: 'user', payload: { text } },
    });
    if (status === 200 && json.chatId) {
      state.chatId = json.chatId;
      localStorage.setItem('ersi.lastChatId', json.chatId);
      await loadSessions();
    }
  } catch {
    // 持久化失败不影响打开动作
  }
  return true;
}

/** 暂停本轮：POST /api/chat/pause；成功后 done 事件（paused:true）经现有 SSE 流到达并收尾。 */
async function pauseChat() {
  // 流式中的会话以 streamingChatId 为准（换会话浏览时 state.chatId 可能已指向别的会话）
  const chatId = state.streamingChatId ?? state.chatId;
  if (!chatId) return; // 新会话首帧未到：忽略本次点击
  try {
    const res = await fetch('/api/chat/pause', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-requested-with': CSRF },
      body: JSON.stringify({ chatId }),
    });
    if (!res.ok) {
      addBubble('system', { error: `暂停失败 ${res.status}` });
      return;
    }
    const { paused } = await res.json();
    if (paused === false && state.streaming) {
      addBubble('system', { note: '本轮已结束，无需暂停。' });
    }
  } catch {
    addBubble('system', { error: '暂停请求失败（网络）' });
  }
}

async function send() {
  let text = $('#input').value.trim();
  if (!text || state.streaming) return;
  const resume = resumeCommandText(text);
  if (resume) text = resume; // /resume <runId> 直输 → 既有「继续执行 <runId>」意图流
  if (await maybeOpenUrl(text)) {
    $('#input').value = '';
    updateSendState();
    return;
  }
  setStreaming(true);
  state.streamingChatId = state.chatId; // 已有会话立即锁定；新会话由首帧回传
  $('#input').value = '';
  state.lastUserText = text; // 供「重试」按钮原样重发
  addBubble('user', { text }); // 内部重置本轮工具组状态
  showThinkingInline(); // 思考提示紧跟用户输入下方

  const res = await fetch('/api/chat/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-requested-with': CSRF },
    body: JSON.stringify({ chatId: state.chatId ?? undefined, message: text }),
  });
  if (res.status === 401) {
    showLogin();
    setStreaming(false);
    return;
  }
  if (!res.ok) {
    addBubble('system', { error: `请求失败 ${res.status}` });
    setStreaming(false);
    return;
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const frame = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      if (!frame.startsWith('data: ')) continue;
      const { kind, payload } = JSON.parse(frame.slice(6));
      // 首帧回传 chatId：新会话从此落到同一会话
      if (kind === 'system' && payload.chatId) {
        state.chatId = payload.chatId;
        state.streamingChatId = payload.chatId;
        localStorage.setItem('ersi.lastChatId', payload.chatId);
        syncSessionActive();
        continue;
      }
      removeThinkingInline(); // 有实质内容到达 → 提示退场
      // 助手文本路由：工具执行中 → 思考独立条目（插在当前步骤前）；首个工具前 → 缓冲；
      // 工具结束后的 → 最终答复气泡；done → 收尾「本轮结束 · 用时 Ns」
      if (kind === 'assistant' && payload.delta && !payload.done) {
        if (currentInFlight) {
          addThinkingEntry(payload.delta);
        } else if (!anyToolStarted) {
          pendingThinking += payload.delta;
        } else {
          addBubble(kind, payload);
        }
      } else if (kind === 'assistant' && payload.done) {
        if (pendingThinking && !anyToolStarted) {
          addBubble('assistant', { delta: pendingThinking });
          pendingThinking = '';
        }
        finishTurn(payload, timeline);
      } else {
        addBubble(kind, payload);
      }
      // 意图识别：工具完成后在对话流中给出情境操作卡片（批准/执行/报告）
      if (kind === 'tool' && payload.phase === 'result') {
        if (payload.name === 'ersi_plan' || /runId=([A-Za-z0-9._-]+)/.test(payload.text ?? '')) {
          const m = /runId=([A-Za-z0-9._-]+)/.exec(payload.text ?? '');
          const rid = m ? m[1] : null;
          if (rid) {
            state.runId = rid;
            void maybeOpsCard(rid);
          }
        } else if (payload.name === 'ersi_report') {
          const rid = (payload.input && payload.input.runId) || state.runId;
          if (rid) reportCard(rid);
        }
      }
    }
  }
  setStreaming(false);
  await loadSessions();
}

$('#input').addEventListener('input', () => {
  updateSendState();
  triggerInputMenu();
});
$('#send').addEventListener('click', () => {
  if (state.streaming) void pauseChat();
  else void send();
});
$('#input').addEventListener('keydown', (e) => {
  // 面板打开时：Enter/Tab 选中、方向键移动、Esc 关闭；无可选项（无匹配/加载中）或 Shift+Enter → 放行
  if (inputMenu.open) {
    const action = menuKeyAction(inputMenu, e.key, e.shiftKey);
    if (action === 'select') {
      e.preventDefault();
      selectInputMenu(inputMenu.active);
      return;
    }
    if (action === 'move-down' || action === 'move-up') {
      e.preventDefault();
      inputMenu.active = action === 'move-down' ? Math.min(inputMenu.active + 1, inputMenu.items.length - 1) : Math.max(inputMenu.active - 1, 0);
      renderInputMenu();
      return;
    }
    if (action === 'close') {
      e.preventDefault();
      closeInputMenu();
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) closeInputMenu(); // 无可选中的项：关面板，落入发送
  }
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    void send();
  }
});

// ---------------------------------------------------------------- 输入候选面板（@ 文件引用 / 快捷命令）

/** 解析光标前的触发词（@ 或 / 开头、无空白），打开/刷新对应候选；无触发词则关闭。 */
function triggerInputMenu() {
  if (state.streaming) return closeInputMenu();
  const input = $('#input');
  const m = INPUT_TRIGGER_RE.exec(input.value.slice(0, input.selectionStart ?? input.value.length));
  if (!m) return closeInputMenu();
  const trigger = m[1];
  const q = m[2];
  if (trigger === '/') {
    clearTimeout(fsDebounce);
    fsAbort?.abort();
    inputMenu.mode = 'cmd';
    inputMenu.q = q;
    inputMenu.items = COMMANDS.filter((c) => c.cmd.slice(1).includes(q)).map((c) => ({ label: c.cmd, sub: c.desc, value: c.cmd }));
    if (!inputMenu.items.length) inputMenu.items = [{ label: '无匹配命令', disabled: true }];
    inputMenu.active = 0;
    inputMenu.open = true;
    renderInputMenu();
    return;
  }
  inputMenu.mode = 'file';
  inputMenu.q = q;
  inputMenu.items = [];
  inputMenu.active = 0;
  inputMenu.open = true;
  renderInputMenu();
  clearTimeout(fsDebounce);
  fsDebounce = setTimeout(async () => {
    try {
      fsAbort?.abort();
      const ctrl = new AbortController();
      fsAbort = ctrl;
      const { json } = await api('/api/fs?q=' + encodeURIComponent(q), { signal: ctrl.signal });
      if (!inputMenu.open || inputMenu.mode !== 'file' || inputMenu.q !== q) return; // 过期响应丢弃
      inputMenu.items = (json?.files ?? []).map((f) => ({ label: f.path, sub: f.repo, value: f.path, repo: f.repo }));
      if (!inputMenu.items.length) inputMenu.items = [{ label: '无匹配文件', disabled: true }];
      inputMenu.active = 0;
      renderInputMenu();
    } catch (err) {
      if (err?.name !== 'AbortError' && inputMenu.open) {
        inputMenu.items = [{ label: '文件列表加载失败', disabled: true }];
        renderInputMenu();
      }
    }
  }, FS_DEBOUNCE_MS);
}

function closeInputMenu() {
  if (!inputMenu.open) return;
  inputMenu.open = false;
  inputMenu.items = [];
  renderInputMenu();
}

function renderInputMenu() {
  const menu = $('#input-menu');
  menu.textContent = '';
  inputMenu.items.forEach((item, i) => {
    const row = el('div', `input-menu-item${i === inputMenu.active ? ' is-active' : ''}${item.disabled ? ' is-disabled' : ''}`);
    row.setAttribute('role', 'option');
    row.appendChild(el('span', '', item.label));
    if (item.sub) row.appendChild(el('span', 'sub', item.sub));
    if (item.disabled) return;
    row.addEventListener('mouseenter', () => {
      inputMenu.active = i;
      renderInputMenu();
    });
    row.addEventListener('click', () => selectInputMenu(i));
    menu.appendChild(row);
  });
  menu.classList.toggle('hidden', !inputMenu.open);
}

function selectInputMenu(i) {
  const item = inputMenu.items[i];
  if (!item || item.disabled) return;
  if (inputMenu.mode === 'file') {
    replaceInputWord('`' + fileRefFor({ repo: item.repo, path: item.value }) + '`'); // 反引号包路径，模型靠 read 工具自行读取
  } else if (inputMenu.mode === 'cmd') {
    void runCmd(item.value);
  }
}

/** 快捷命令分发（纯客户端，不发消息给模型）：status 出状态气泡、new 重置会话、resume 填模板、help 出说明。 */
async function runCmd(cmd) {
  if (cmd === '/status') {
    try {
      const { status, json } = await api('/api/ops/pending');
      if (status !== 200) throw new Error(`状态查询失败 ${status}`);
      addBubble('system', { note: statusSummary(json?.runs) });
    } catch (err) {
      addBubble('system', { error: err instanceof Error ? err.message : '状态查询失败' });
    } finally {
      replaceInputWord('');
    }
    return;
  }
  if (cmd === '/new') {
    replaceInputWord('');
    resetToNewChat();
    return;
  }
  if (cmd === '/resume') {
    replaceInputWord('继续执行'); // 残留 runId 原样保留，用户确认后 Enter 发送，走既有意图流
    return;
  }
  if (cmd === '/help') {
    addBubble('system', { note: '**输入框**：`@` 引用仓库文件 · `/status` 运行状态 · `/new` 新对话 · `/resume <runId>` 续跑 · `/help` 本说明。Enter 发送，Shift+Enter 换行。' });
    replaceInputWord('');
  }
}

/** 用 replacement 替换触发词（保留其后的残留文本），光标落在替换文本末尾。 */
function replaceInputWord(replacement) {
  const input = $('#input');
  const m = INPUT_TRIGGER_RE.exec(input.value.slice(0, input.selectionStart ?? input.value.length));
  if (!m) return closeInputMenu();
  const wordStart = m.index + (m[0][0] === m[1] ? 0 : 1); // 触发词可能带前导空白
  const after = input.value.slice(input.selectionStart ?? input.value.length);
  input.value = input.value.slice(0, wordStart) + replacement + after;
  const caret = wordStart + replacement.length;
  input.setSelectionRange(caret, caret);
  input.focus();
  closeInputMenu();
  updateSendState();
}

// ---------------------------------------------------------------- 历史分页

async function openChat(chatId, createdAt) {
  state.chatId = chatId;
  state.cursor = null;
  state.shownOpsCards = new Set(); // 换会话后操作卡可重新弹出
  persistedCards.clear(); // 卡落盘去重按会话隔离（历史重放时回填）
  abortJobCards(); // 换会话：中止旧会话视图遗留的 job 卡 SSE
  localStorage.setItem('ersi.lastChatId', chatId); // 刷新恢复当前会话
  syncSessionActive();
  $('#timeline').textContent = '';
  const { status, json } = await api(`/api/chat/sessions/${chatId}/messages?limit=50&minTurns=3`);
  if (status !== 200 || !Array.isArray(json?.messages)) {
    $('#load-earlier').classList.add('hidden');
    addBubble('system', { error: `会话加载失败 ${status}` });
    return;
  }
  if (json.messages.length) printTimeLine(nowHHMM(createdAt));
  renderHistory(json);
  updateEmptyState();
  $('#load-earlier').classList.toggle('hidden', !json.hasMore);
}

function renderHistory(page) {
  resetToolGroup();
  for (const ev of page.messages) addBubble(ev.kind, ev.payload, timeline, ev.at, false); // 历史重放：不带直播动作
  state.cursor = page.nextCursor;
}

$('#load-earlier').addEventListener('click', async () => {
  if (!state.chatId || state.cursor === null) return;
  const { json } = await api(`/api/chat/sessions/${state.chatId}/messages?limit=50&minTurns=2&beforeId=${state.cursor}`);
  const scroller = $('#timeline-wrap');
  const scrollTopBefore = scroller.scrollTop;
  const heightBefore = scroller.scrollHeight;
  const wrap = el('div', 'history-page');
  for (const ev of json.messages) addBubble(ev.kind, ev.payload, wrap, ev.at, false); // 历史重放：不带直播动作
  while (wrap.firstChild) timeline.insertBefore(wrap.firstChild, timeline.firstChild);
  scroller.scrollTop = scrollTopBefore + (scroller.scrollHeight - heightBefore);
  state.cursor = json.nextCursor;
  $('#load-earlier').classList.toggle('hidden', !json.hasMore);
});

// ---------------------------------------------------------------- 情境操作卡片（意图驱动，非固定按钮）
// 状态/报告由聊天意图经 Pi 工具完成（ersi_status / ersi_report）；
// 批准/执行/续跑必须浏览器点击（HMAC 人工门），故以对话流中的情境卡片呈现。

function actionCard(runId, title, buttons) {
  const body = el('div', 'card-body');
  body.innerHTML = md(`**${title}** · \`${runId}\``);
  const actions = el('div', 'card-actions');
  for (const b of buttons) {
    const btn = el('button', b.cls ?? '', b.label);
    btn.addEventListener('click', b.onClick);
    actions.appendChild(btn);
  }
  body.appendChild(actions);
  addCard('ops', `操作 · ${runId}`, body);
}

function approveCard(runId) {
  void persistCard('ops', runId);
  actionCard(runId, '计划草稿已生成，请核实后批准', [
    { label: '查看草稿并批准', onClick: () => void openDraftModal(runId) },
  ]);
}

/** runId 意图卡分流：已冻结 → 执行卡；未冻结 → 批准卡；同会话同 runId 只弹一次（状态查询重复触发去重）。 */
async function maybeOpsCard(runId) {
  if (state.shownOpsCards.has(runId)) return;
  state.shownOpsCards.add(runId);
  const plan = await api(`/api/plan/${runId}`);
  if (plan.status === 200) runCard(runId);
  else approveCard(runId);
}

function runCard(runId) {
  void persistCard('ops', runId);
  actionCard(runId, '计划已冻结', [
    { label: '执行', cls: 'ok', onClick: () => void startJobOp('run', runId) },
  ]);
}

function reportCard(runId) {
  void persistCard('ops', runId);
  const card = addCard('ops', `报告 · ${runId}`, el('div', 'card-body'));
  void appendConclusion(card.querySelector('.card-body'), runId, 'completed');
}

async function startJobOp(kind, runId) {
  state.runId = runId;
  if (state.busy) return;
  state.busy = true;
  try {
    const { status, json } = await api(`/api/plan/${runId}`);
    if (status !== 200) {
      addBubble('system', { error: json?.error ?? '读取计划失败' });
      return;
    }
    const gate = await api('/api/ops/gate', { method: 'POST', body: { op: kind, runId, payloadHash: json.payloadHash } });
    if (gate.status !== 200) {
      addBubble('system', { error: 'gate 换取失败' });
      return;
    }
    const start = await api(`/api/ops/${kind}`, { method: 'POST', body: { runId, gate: gate.json.gate } });
    if (start.status !== 200) {
      addBubble('system', { error: start.json?.error ?? '启动失败' });
      return;
    }
    addBubble('assistant', { delta: `已发起 ${kind}：${runId}` });
    void persistCard('job', runId); // job 卡进会话历史（刷新后重放续显）
    jobCard(runId);
  } finally {
    state.busy = false;
  }
}

// ---------------------------------------------------------------- 批准流（内容绑定）

async function openDraftModal(runId) {
  const { status, json } = await api(`/api/draft/${runId}`);
  if (status !== 200) {
    addBubble('system', { error: json?.error ?? '草稿不存在' });
    return;
  }
  state.draft = { runId, payloadHash: json.payloadHash };
  state.modalMode = 'draft';
  $('#modal-title').textContent = `草稿批准 · ${runId}`;
  $('#modal-body').innerHTML = md(json.md || '(empty)');
  $('#modal-confirm').textContent = '批准冻结';
  $('#modal-confirm').classList.remove('hidden');
  $('#modal').classList.remove('hidden');
}

/** 冻结计划查看弹窗：候选/mode/窗口摘要 + 「执行」（复用 startJobOp 的 HMAC gate 流程）。 */
async function openPlanModal(runId) {
  const { status, json } = await api(`/api/plan/${runId}`);
  if (status !== 200) {
    addBubble('system', { error: json?.error ?? '读取计划失败' });
    return;
  }
  state.runId = runId;
  state.modalMode = 'plan';
  const cands = (json.candidates ?? []).map((c) => `- ${c.id} ${c.delta}（${c.pod}）`).join('\n');
  const win = json.window ? `${json.window.start}–${json.window.end}` : '—';
  $('#modal-title').textContent = `计划 · ${runId}`;
  $('#modal-body').innerHTML = md(`${cands}\n\n模式 ${json.mode ?? '?'} · 窗口 ${win}`);
  $('#modal-confirm').textContent = '执行';
  $('#modal-confirm').classList.remove('hidden');
  $('#modal').classList.remove('hidden');
}

$('#modal-close').addEventListener('click', () => $('#modal').classList.add('hidden'));

$('#modal-confirm').addEventListener('click', async () => {
  if (state.modalMode === 'plan') {
    const rid = state.runId;
    $('#modal').classList.add('hidden');
    $('#modal-confirm').textContent = '批准冻结';
    state.modalMode = 'draft';
    void startJobOp('run', rid);
    return;
  }
  const d = state.draft;
  if (!d) return;
  $('#modal-confirm').disabled = true;
  try {
    const gate = await api('/api/ops/gate', { method: 'POST', body: { op: 'approve', runId: d.runId, payloadHash: d.payloadHash } });
    const res = await api('/api/ops/approve', { method: 'POST', body: { runId: d.runId, gate: gate.json.gate } });
    if (res.status === 200) {
      $('#modal').classList.add('hidden');
      addBubble('assistant', { delta: `已冻结：${res.json.digest} · 模式 ${res.json.mode} · 窗口 ${res.json.window.start}–${res.json.window.end}` });
      state.runId = d.runId;
      runCard(d.runId); // 冻结完成 → 情境卡给出「执行」
    } else if (res.status === 409) {
      // 内容绑定失效：草稿在渲染后被改 → 重取重渲染强制重新确认
      await openDraftModal(d.runId);
      addBubble('system', { error: '草稿已变化，请重新确认后再批准' });
    } else {
      addBubble('system', { error: res.json?.error ?? `批准失败 ${res.status}` });
    }
  } finally {
    $('#modal-confirm').disabled = false;
  }
});

// ---------------------------------------------------------------- 启动

(async () => {
  loadSidebarPrefs();
  const { status } = await api('/api/chat/sessions');
  if (status === 200) {
    $('#app').classList.remove('hidden');
    await loadSessions();
    // 刷新恢复：自动重新打开上次查看的会话（busy 状态由会话列表徽标 + ⏹ 入口承接）；
    // 会话已删/不存在 → 清残留，避免每次刷新都打开幽灵会话
    const last = localStorage.getItem('ersi.lastChatId');
    if (last) {
      const meta = fullSessionList.find((c) => c.chatId === last);
      if (meta) void openChat(last, meta.createdAt);
      else localStorage.removeItem('ersi.lastChatId');
    }
  } else {
    showLogin();
  }
})();

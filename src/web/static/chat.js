// E-RSI Web 操作台前端：chat 时间线 + 工具卡 + 批准流（内容绑定）+ job 进度卡。
// 无框架无构建：原生 ES module；markdown 用 vendored marked + DOMPurify（XSS 消毒）。
/* global marked, DOMPurify */

const $ = (sel) => document.querySelector(sel);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

const CSRF = 'ersi-web';

async function api(path, { method = 'GET', body } = {}) {
  const headers = {};
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    headers['x-requested-with'] = CSRF;
  }
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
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
  streaming: false,
  busy: false,
};

/** 发送按钮可用性 = 非运行中 且 输入非空（空输入时釉色很淡、不可点）。 */
function updateSendState() {
  $('#send').disabled = state.streaming || $('#input').value.trim() === '';
}

/** 运行中状态：锁输入框、展示区顶部显示「正在思考…」、工具组「进行中」标记随 streaming 联动。 */
function setStreaming(on) {
  state.streaming = on;
  $('#input').disabled = on;
  updateSendState();
  $('#thinking-indicator').classList.toggle('hidden', !on);
  updateEmptyState();
  if (!on && toolGroup) {
    const s = toolGroup.details.querySelector('summary');
    s.textContent = s.textContent.replace(' · 进行中', '');
  }
}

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

async function loadSessions() {
  const { status, json } = await api('/api/chat/sessions');
  if (status !== 200) return;
  const list = $('#session-list');
  list.textContent = '';
  const shown = json.slice(0, 10);
  for (const c of shown) {
    const li = el('li', 'session', c.title);
    li.dataset.chatId = c.chatId;
    li.addEventListener('click', () => openChat(c.chatId));
    list.appendChild(li);
  }
  if (json.length > 10) {
    const more = $('#show-more');
    more.classList.remove('hidden');
    more.textContent = `展开其余 ${json.length - 10} 个会话`;
  } else {
    $('#show-more').classList.add('hidden');
  }
}

$('#show-more').addEventListener('click', async () => {
  const { json } = await api('/api/chat/sessions');
  const list = $('#session-list');
  list.textContent = '';
  for (const c of json) {
    const li = el('li', 'session', c.title);
    li.dataset.chatId = c.chatId;
    li.addEventListener('click', () => openChat(c.chatId));
    list.appendChild(li);
  }
  $('#show-more').classList.add('hidden');
});

$('#new-chat').addEventListener('click', () => {
  state.chatId = null;
  state.cursor = null;
  $('#timeline').textContent = '';
  $('#load-earlier').classList.add('hidden');
  updateEmptyState();
});

// ---------------------------------------------------------------- 时间线渲染

const timeline = $('#timeline');

/** 空会话展示大 logo + 愿景；有内容后隐藏。 */
function updateEmptyState() {
  const hasContent = timeline.children.length > 0 || state.streaming;
  $('#empty-state').classList.toggle('hidden', hasContent);
}

// 工具过程折叠：turn 内连续工具事件收进一个 <details> 组（默认收起），
// 每步以「动作标签（正在做什么）+ 细节摘录 + 时长 + 完成/失败」呈现，参考运行命令/思考/完成形态
let toolGroup = null;
const toolInFlight = new Map(); // toolCallId → { item, startedAt }

// 工具名 → 动作标签：体现正在做什么，而非调用什么工具
const TOOL_LABELS = {
  bash: '运行命令',
  read: '阅读文件',
  edit: '编辑文件',
  write: '写入文件',
  grep: '查找内容',
  find: '查找文件',
  ls: '浏览目录',
  ersi_wbterm: '远端命令',
  ersi_workspace_browser: '工作区浏览器',
  ersi_wbterm_auth: '凭证同步',
  ersi_plan: '生成优化计划',
  ersi_show_draft: '查看草稿',
  ersi_draft_remove: '修改草稿',
  ersi_draft_add: '修改草稿',
  ersi_status: '查询状态',
  ersi_report: '生成报告',
};

function labelFor(name) {
  return TOOL_LABELS[name ?? ''] ?? name ?? '工具';
}

function stepDetail(payload) {
  const args = payload.args ?? payload.input ?? {};
  const detail =
    args.command ?? args.path ?? args.pattern ?? args.url ?? args.target ?? args.id ?? args.action ?? '';
  return typeof detail === 'string' ? detail.slice(0, 80) : '';
}

function renderToolItem(item, label, detail, statusText, statusCls) {
  item.textContent = '';
  const tag = el('span', 'tag', label);
  item.appendChild(tag);
  if (detail) {
    const d = el('span', 'tool-result', detail);
    item.appendChild(d);
  }
  const st = el('span', `tool-status ${statusCls ?? ''}`, statusText);
  item.appendChild(st);
}

function resetToolGroup() {
  toolGroup = null;
}

function addToolItem(payload, target = timeline) {
  if (!toolGroup || toolGroup.target !== target) {
    const details = el('details', 'tool-group');
    const summary = el('summary');
    details.appendChild(summary);
    const list = el('div', 'tool-list');
    details.appendChild(list);
    target.appendChild(details);
    toolGroup = { target, details, list, count: 0, lastLabel: '' };
  }
  const name = payload.name ?? '';
  const label = labelFor(name);
  if (payload.phase === 'start') {
    const item = el('div', 'tool-item');
    renderToolItem(item, label, stepDetail(payload), '进行中…', 'running');
    toolGroup.list.appendChild(item);
    toolInFlight.set(payload.toolCallId ?? `t-${toolGroup.count}`, { item, startedAt: Date.now() });
  } else {
    const inflight = payload.toolCallId ? toolInFlight.get(payload.toolCallId) : undefined;
    const dur = payload.durationMs != null
      ? Math.max(1, Math.round(payload.durationMs / 1000))
      : (inflight ? Math.max(1, Math.round((Date.now() - inflight.startedAt) / 1000)) : null);
    const failed = payload.isError === true || /failed|aborted|mismatch|rejected|exit [1-9]/i.test(payload.text ?? '');
    const statusText = `${failed ? '失败' : '完成'}${dur ? ` · ${dur}s` : ''}`;
    const item = inflight ? inflight.item : el('div', 'tool-item');
    if (inflight) {
      // 就地更新状态（保留 start 时的动作标签与细节摘录）
      const old = item.querySelector('.tool-status');
      if (old) item.removeChild(old);
      item.appendChild(el('span', `tool-status ${failed ? 'fail' : 'ok'}`, statusText));
    } else {
      renderToolItem(item, label, stepDetail(payload) || '', statusText, failed ? 'fail' : 'ok');
      toolGroup.list.appendChild(item);
    }
    if (payload.toolCallId) toolInFlight.delete(payload.toolCallId);
  }
  toolGroup.count += 1;
  toolGroup.lastLabel = label;
  const running = state.streaming ? ' · 进行中' : '';
  toolGroup.details.querySelector('summary').textContent = `🛠 过程（${toolGroup.count} 步）· 最近：${toolGroup.lastLabel}${running}`;
  updateEmptyState();
  scrollBottom();
}

function addBubble(kind, payload, target = timeline) {
  if (kind === 'tool') {
    addToolItem(payload, target);
    return null;
  }
  const div = el('div', `msg ${kind}`);
  if (kind === 'assistant' && payload.delta && !payload.done) {
    const last = target.lastElementChild;
    if (last && last.classList.contains('assistant') && last.dataset.open === '1') {
      last.querySelector('.body').innerHTML += md(payload.delta);
      scrollBottom();
      return;
    }
  }
  const body = el('div', 'body');
  if (kind === 'user') body.textContent = payload.text;
  else if (kind === 'assistant') {
    body.innerHTML = md(payload.delta ?? '');
    div.dataset.open = payload.done ? '0' : '1';
  } else if (kind === 'system') {
    if (payload.error) {
      body.innerHTML = md(`**⚠ ${payload.error}**`);
      div.classList.add('alert');
    } else {
      body.innerHTML = md(payload.note ?? '');
      div.classList.add('note');
    }
    div.dataset.open = '0';
  }
  div.appendChild(body);
  target.appendChild(div);
  updateEmptyState();
  scrollBottom();
  return div;
}

function addCard(cls, title, bodyNode) {
  const card = el('div', `card ${cls}`);
  card.appendChild(el('div', 'card-head', title));
  card.appendChild(bodyNode);
  timeline.appendChild(card);
  updateEmptyState();
  scrollBottom();
  return card;
}

function jobCard(runId) {
  const body = el('div', 'card-body');
  const card = addCard('job', `执行进度 · ${runId}`, body);
  body.innerHTML = '<div class="job-line">phase: …</div><pre class="job-log"></pre>';
  const logEl = body.querySelector('.job-log');
  void (async () => {
    try {
      const res = await fetch(`/api/ops/jobs/${runId}/events`);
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
          body.querySelector('.job-line').textContent = `phase: ${payload.phase} · round: ${payload.round} · step: ${payload.step}`;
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
        }
      }
    } catch {
      // 连接中断 → 状态可经聊天「看下状态」查询
    }
  })();
  return card;
}

function scrollBottom() {
  const wrap = $('#timeline-wrap');
  wrap.scrollTop = wrap.scrollHeight;
}

// ---------------------------------------------------------------- 发送消息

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
      await loadSessions();
    }
  } catch {
    // 持久化失败不影响打开动作
  }
  return true;
}

async function send() {
  const text = $('#input').value.trim();
  if (!text || state.streaming) return;
  if (await maybeOpenUrl(text)) {
    $('#input').value = '';
    updateSendState();
    return;
  }
  setStreaming(true);
  $('#input').value = '';
  resetToolGroup(); // 新用户消息 → 新工具组
  addBubble('user', { text });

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
        continue;
      }
      addBubble(kind, payload);
      // 意图识别：工具完成后在对话流中给出情境操作卡片（批准/执行/报告）
      if (kind === 'tool' && payload.phase === 'result') {
        if (payload.name === 'ersi_plan' || /runId=([A-Za-z0-9._-]+)/.test(payload.text ?? '')) {
          const m = /runId=([A-Za-z0-9._-]+)/.exec(payload.text ?? '');
          const rid = m ? m[1] : null;
          if (rid) {
            state.runId = rid;
            approveCard(rid);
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

$('#input').addEventListener('input', updateSendState);
$('#send').addEventListener('click', send);
$('#input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    void send();
  }
});

// ---------------------------------------------------------------- 历史分页

async function openChat(chatId) {
  state.chatId = chatId;
  state.cursor = null;
  $('#timeline').textContent = '';
  const { json } = await api(`/api/chat/sessions/${chatId}/messages?limit=50`);
  renderHistory(json);
  updateEmptyState();
  $('#load-earlier').classList.toggle('hidden', !json.hasMore);
}

function renderHistory(page) {
  resetToolGroup();
  for (const ev of page.messages) addBubble(ev.kind, ev.payload);
  state.cursor = page.nextCursor;
}

$('#load-earlier').addEventListener('click', async () => {
  if (!state.chatId || state.cursor === null) return;
  const { json } = await api(`/api/chat/sessions/${state.chatId}/messages?limit=50&beforeId=${state.cursor}`);
  const scroller = $('#timeline-wrap');
  const scrollTopBefore = scroller.scrollTop;
  const heightBefore = scroller.scrollHeight;
  const wrap = el('div', 'history-page');
  for (const ev of json.messages) addBubble(ev.kind, ev.payload, wrap);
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
  actionCard(runId, '计划草稿已生成，请核实后批准', [
    { label: '查看草稿并批准', onClick: () => void openDraftModal(runId) },
  ]);
}

function runCard(runId) {
  actionCard(runId, '计划已冻结', [
    { label: '执行', cls: 'ok', onClick: () => void startJobOp('run', runId) },
  ]);
}

function reportCard(runId) {
  actionCard(runId, '报告已生成', [
    { label: '打开报告', cls: 'secondary', onClick: () => window.open(`/api/artifacts/${runId}/SUMMARY.md`, '_blank') },
  ]);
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
  $('#modal-title').textContent = `草稿批准 · ${runId}`;
  $('#modal-body').innerHTML = md(json.md || '(empty)');
  $('#modal-confirm').classList.remove('hidden');
  $('#modal').classList.remove('hidden');
}

$('#modal-close').addEventListener('click', () => $('#modal').classList.add('hidden'));

$('#modal-confirm').addEventListener('click', async () => {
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
  const { status } = await api('/api/chat/sessions');
  if (status === 200) {
    $('#app').classList.remove('hidden');
    await loadSessions();
  } else {
    showLogin();
  }
})();

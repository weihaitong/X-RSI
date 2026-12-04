// 输入候选面板纯函数（无 DOM）：键盘决策、状态摘要、resume 拦截、文件引用路径。
// 从 chat.js 抽出以便 Node 单测（chat.js 是浏览器模块，无法在 Node 导入）。

/** 面板打开时的按键决策。返回动作名或 null（null = 放行给默认行为：Enter 发送 / Shift+Enter 换行 / 普通输入）。 */
export function menuKeyAction(menu, key, shiftKey) {
  if (key === 'Escape') return 'close';
  if (key === 'ArrowDown' || key === 'ArrowUp') {
    return menu.items.length ? (key === 'ArrowDown' ? 'move-down' : 'move-up') : null;
  }
  if ((key === 'Enter' && !shiftKey) || key === 'Tab') {
    const item = menu.items[menu.active];
    return item && !item.disabled ? 'select' : null; // 无可选项（无匹配/加载中）→ 放行，不吞 Enter
  }
  return null;
}

/** /status 摘要：draft/frozen 按 kind 计数；active 按 phase 细分 running/paused/failed。 */
export function statusSummary(runs) {
  const list = runs ?? [];
  const kind = (k) => list.filter((r) => r.kind === k).length;
  const phase = (p) => list.filter((r) => r.kind === 'active' && r.phase === p).length;
  const running = kind('active') - phase('paused') - phase('failed');
  return `**运行状态**：草稿 ${kind('draft')} · 已冻结 ${kind('frozen')} · 执行中 ${running} · 已暂停 ${phase('paused')} · 已失败 ${phase('failed')}`;
}

/** `/resume <runId>` 直输拦截 → 转成既有意图流文本；不匹配返回 null。 */
export function resumeCommandText(text) {
  const m = /^\/resume\s+(\S+)$/.exec(text);
  return m ? `继续执行 ${m[1]}` : null;
}

/** @ 引用的可解析路径：llm-rsi 条目加 ../llm-rsi 前缀（Agent cwd 是 E-RSI 根），ersi 原样。 */
export function fileRefFor(file) {
  return file.repo === 'llm-rsi' ? `../llm-rsi/${file.path}` : file.path;
}

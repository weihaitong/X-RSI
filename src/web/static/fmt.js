// 展示格式化：时长（分+秒）与 token 用量（千位四舍五入）——DeepSeek harness 风格。
// 独立模块便于服务端单测（chat.js 为浏览器脚本，不可直接 import）。

/** 时长：不足 60s → "Ns"；≥60s → "N分Ns"；整分钟 → "N分"。 */
export function formatDuration(secs) {
  if (secs < 60) return `${secs}s`;
  const m = Math.floor(secs / 60);
  const r = secs % 60;
  return r > 0 ? `${m}分${r}秒` : `${m}分`;
}

/** token 用量：≥1000 四舍五入到千位（149234 → "149K"）；不足 1000 显示原数。 */
export function formatTokens(n) {
  return n >= 1000 ? `${Math.round(n / 1000)}K` : `${n}`;
}

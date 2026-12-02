// 报告：SUMMARY.md（逐轮表格）+ pareto.html（单文件离线，Chart.js 内联自 llm-rsi 资产）。

import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RunState } from './state.ts';

const VERDICT_LABEL: Record<string, string> = { WIN: 'ACCEPT (1/2)', STRONG_ACCEPT: 'STRONG ACCEPT' };

export async function renderSummary(runDir: string): Promise<string> {
  const state = JSON.parse(await readFile(join(runDir, 'state.json'), 'utf8')) as RunState;
  const rows: string[] = [];
  for (const r of state.rounds) {
    let deltaText = '';
    try {
      const judge = JSON.parse(await readFile(join(runDir, 'rounds', String(r.round), 'judge.json'), 'utf8'));
      const d = judge.deltas?.[0];
      if (d) deltaText = `${d.metric} ${d.pctChange >= 0 ? '+' : ''}${d.pctChange.toFixed(2)}%`;
    } catch {
      // judge.json 缺失（apply 直接回滚等）→ 无主指标变化列
    }
    const verdict = VERDICT_LABEL[r.verdict ?? ''] ?? r.verdict;
    rows.push(`| ${r.round} | ${r.candidateId} | ${verdict} | ${deltaText} | ${r.restored ? '是' : '否'} |`);
  }
  return [
    `# E-RSI 实验汇总 ${state.runId}`,
    '',
    '| 轮次 | 候选 | 判定 | 主指标变化 | 恢复基线 |',
    '| --- | --- | --- | --- | --- |',
    ...rows,
    '',
    `终态: ${state.phase}`,
    '',
  ].join('\n');
}

export async function renderParetoHtml(runDir: string, llmRsiPath: string): Promise<{ path: string }> {
  const state = JSON.parse(await readFile(join(runDir, 'state.json'), 'utf8')) as RunState;
  const labels: string[] = [];
  const ttft: (number | null)[] = [];
  const tps: (number | null)[] = [];
  const kv: (number | null)[] = [];
  for (const r of state.rounds) {
    const rd = join(runDir, 'rounds', String(r.round));
    try {
      const bench = JSON.parse(await readFile(join(rd, 'candidate.bench.json'), 'utf8'));
      const metrics = JSON.parse(await readFile(join(rd, 'candidate.metrics.json'), 'utf8'));
      labels.push(`R${r.round} ${r.candidateId} (${r.verdict})`);
      ttft.push(bench.ttft_ms?.p50 ?? null);
      tps.push(bench.output_tokens_per_s ?? bench.request_throughput ?? null);
      kv.push(metrics.cache?.kvCapacityTokens ?? null);
    } catch {
      // 无候选压测（apply 直接回滚/SKIPPED）→ 该轮不进图
    }
  }

  let chartJs = '/* chart.js assets unavailable */';
  try {
    const assetsDir = join(llmRsiPath, 'src', 'grafana', 'assets', 'js');
    let acc = '';
    for (const f of (await readdir(assetsDir)).filter((f) => f.endsWith('.js')).sort()) {
      acc += `${await readFile(join(assetsDir, f), 'utf8')}\n`;
    }
    if (acc) chartJs = acc;
  } catch {
    // 资产目录缺失 → 占位注释，HTML 仍可打开
  }

  // XSS 防护：runId 出 HTML 文本 → 转义；labels 入内联 script → JSON 中 < 转 <（防 </script> 截断）
  const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const jsSafe = (v: unknown) => JSON.stringify(v).replace(/</g, '\\u003c');
  const html = [
    '<!doctype html>',
    '<html><head><meta charset="utf-8"><title>E-RSI Pareto</title></head>',
    '<body>',
    `<h1>E-RSI Pareto — ${escapeHtml(state.runId)}</h1>`,
    '<canvas id="pareto" width="900" height="400"></canvas>',
    `<script>${chartJs}</script>`,
    '<script>',
    `const labels = ${jsSafe(labels)};`,
    'new Chart(document.getElementById("pareto"), {',
    '  type: "line",',
    '  data: {',
    '    labels,',
    '    datasets: [',
    `      { label: "TTFT p50 (ms)", data: ${JSON.stringify(ttft)} },`,
    `      { label: "吞吐 (tok/s)", data: ${JSON.stringify(tps)} },`,
    `      { label: "KV 容量 (tokens)", data: ${JSON.stringify(kv)} },`,
    '    ],',
    '  },',
    '});',
    '</script>',
    '</body></html>',
    '',
  ].join('\n');

  const path = join(runDir, 'pareto.html');
  await writeFile(path, html);
  return { path };
}

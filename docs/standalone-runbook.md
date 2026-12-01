# E-RSI + llm-rsi 独立使用手册（不依赖 Claude）

全程在终端完成。E-RSI 的模型底座是 Pi（凭据在 Pi），llm-rsi 提供通道与工具。

## 一次性前置

```bash
# 1. 环境（本机已具备）
node --version          # ≥ 22
cd /Users/weihaitong/work/X-RSI/E-RSI && npm install
cd /Users/weihaitong/work/X-RSI/llm-rsi && npm install
export PATH="$PATH:/Users/weihaitong/work/X-RSI/llm-rsi/bin:/Users/weihaitong/work/X-RSI/E-RSI/bin"

# 2. Pi 模型凭据（E-RSI 的模型底座；自部署模型已配好，无需 pi auth login）
#   提供方 wizard-local 已在 ~/.pi/agent/models.json 配好：
#   endpoint https://huu.dqy.ink/v1（openai-completions），apiKey 明文在 models.json 里
pi auth check --provider wizard-local --json        # 期望 {"status":"ready"}
#   模型选择：E-RSI 档案 piModel 字段透传（config/targets/<name>.json）
#   当前 dsv41flash → "wizard-local/gpt-6-luna"（gemini-4-neon 个人配额 2026-12-03 15:01 重置）
#   换模型：改档案 piModel；配额耗尽报 429 时看 errorMessage 的重置时间
#   安全：chmod 600 ~/.pi/agent/models.json（默认 0444 含明文 key；泄露过请轮换）

# 3. 自检
ersi doctor                      # llm-rsi 路径 / pi / 档案 全 ok
```

## A. 恢复三件套（每次 EAS 冷启动后，~20 分钟）

> 踩坑全集：llm-rsi `docs/findings/2026-11-30-baseline-verify.md`（十二条）。
> E-RSI 闭环新增坑 #13–#24：llm-rsi `docs/findings/2026-12-01-ersi-baseline-loop-lessons.md`（双实例、wbterm 并发、回放等待、deadline、prom 采样、NAS 脚本预检、baseline 热身、apply viewport 停机）。

```bash
# A1. 人工：EAS 控制台「启动」test_dsv41flash_{prefill,decode,vllm_router}_99（不占卡的点 router 也行）
#     ——启动 EAS 服务只有控制台能做，wbterm/ersi 都做不到

# A2. wbterm 登录态与会话（工作区浏览器 CDP 端点按 llm-rsi AGENTS.md 找到）
wbterm auth sync --from <http://127.0.0.1:PORT>
wbterm login test_dsv41flash_prefill_99    --name trio_p
wbterm login test_dsv41flash_decode_99     --name trio_d
wbterm login test_dsv41flash_vllm_router_99 --name trio_router

# A3. 实测三件套 IP（pod 重建会变，workload/backends 必须用实测值）
wbterm use trio_p && wbterm exec 'hostname; hostname -I | awk "{print \$1}"' --json
#   ↑ 对 trio_d / trio_router 各执行一遍，记下 prefill/decode/router 三个 IP

# A4. 引擎启动（base64 单行注入 + 单实例校验）
#   prefill（对齐生产版 32+fail）：
wbterm use trio_p
B64=$(base64 < /Users/weihaitong/work/X-RSI/llm-rsi/scripts/pd/current/p_dep8_v0.33.0.sh | tr -d '\n')
wbterm exec "echo '$B64' | base64 -d > /tmp/p_dep8.sh && bash /tmp/p_dep8.sh"
#   decode（NAS 原版）：
wbterm use trio_d
wbterm exec 'bash /mnt/data/dsv41/vllm_v0.33.0/d_tep8_v0.33.0.sh'
#   校验（两侧都要）：10 秒后
wbterm exec 'pgrep -f "vllm serve" | wc -l'        # 必须 = 2；>2 → pkill -f "vllm serve" 重来
wbterm exec 'nvidia-smi --query-gpu=memory.used --format=csv,noheader'   # 启动前必须全 4MiB 级干净

# A5. router（trio_router）：
wbterm use trio_router
wbterm exec 'bash /mnt/data/dsv41/vllm_v0.33.0/start_dsv41_router_xPyD_vllm.sh --prefill-dp-size 8 --decode-dp-size 1'
wbterm exec 'nohup vllm-router --policy round_robin --vllm-pd-disaggregation \
  --prefill http://127.0.0.1:9000 --decode http://127.0.0.1:9001 \
  --host 0.0.0.0 --port 8001 --intra-node-data-parallel-size 1 \
  --prometheus-port 8005 --prometheus-host 127.0.0.1 \
  --worker-startup-timeout-secs 3600 > /tmp/vllm-router.log 2>&1 &'
#   backends 热载（IP 用 A3 实测值）：
wbterm exec 'curl -fsS -X POST http://127.0.0.1:8008/admin/backends_pd/update \
  -H "Content-Type: application/json" -d '"'"'{"prefill_nodes":[{"ip":"<PREFILL_IP>","engine_port":8000,"health_path":"/health"}],"decode_nodes":[{"ip":"<DECODE_IP>","engine_port":8000,"health_path":"/health"}],"decode_fallback_nodes":[]}'"'"''
wbterm exec 'curl -fsS -X POST http://127.0.0.1:8000/admin/backends/update \
  -H "Content-Type: application/json" -d '"'"'[{"engine_port":8001,"gw_port":8000,"health_path":"/readiness","ip":"127.0.0.1"}]'"'"''

# A6. 验收（权重加载 10–15 分钟后）
wbterm use trio_router
wbterm exec 'curl -s -m 8 http://127.0.0.1:8001/v1/models'    # 返回 dsv41flash 即全链路通
```

## B. 基线验证 / 闭环（E-RSI，21:00 窗口内）

```bash
# B1. 输入文件（样例在 llm-rsi experiments/20261130-baseline-verify/）
#   workload：llm-rsi bench 契约；target.url/metrics.url 用 A3 实测 IP；20 分钟窗
#   candidates：见下
cat > candidates.json <<'EOF'
[
  {
    "id": "c1", "delta": "--max-num-seqs=40", "kind": "single",
    "pod": "prefill", "engramClass": false,
    "expected": "中性基线验证（预期 MARGINAL）",
    "rationale": "验证闭环全链路"
  }
]
EOF

# B2. 提计划 → 核实 → 冻结
ersi plan --target dsv41flash --candidates candidates.json --workload run.workload.json
vim <llm-rsi>/experiments/<run-id>/candidates.draft.md    # 你唯一必须出场的两步之一
ersi approve <run-id>

# B3. 无人值守执行（21:00–24:00；窗口将闭自动暂停，次夜 resume）
ersi run --plan <run-id> --auto

# B4. 监控与结果
ersi watch                     # 实时状态屏，终态自动退出
ersi resume <run-id>           # 跨夜续跑
ersi report <run-id>           # → experiments/<run-id>/SUMMARY.md + pareto.html
```

## C. 常见运维

| 场景 | 动作 |
| --- | --- |
| 终端会话 500 | `wbterm login <service> --name <n>` 重签 |
| 会话失焦/断 | `wbterm auth sync` 后重签；`wbterm status` 看状态 |
| 看每轮产物 | `<llm-rsi>/experiments/<run-id>/rounds/N/{judge.json,decision.md,apply.json}` |
| 看命令留痕 | `<llm-rsi>/experiments/<run-id>/logs/*.receipt.json` |
| 生产目标 | 档案 `isolated: false`；每轮 `ersi approve-run <run-id> <round> <digest>`；`--auto` 被拒 |
| 观测历史 | `llmrsi grafana ...`（凭据 `~/.local/state/llm-rsi/grafana.json` 0600） |
| 网关通道 | 可选；`metricsSource: "auto"` + eas.json（terminal 模式不需要） |

## 纪律（llm-rsi 硬规则，独立使用同样适用）

- 变更类动作只在 21:00 窗口；隔离靶机 + 冻结计划 → `--auto`；生产永远逐轮确认。
- 一轮一个变量；没有 `experiments/<run-id>/` 不算一轮；输出截断按失败处理。
- 凭据（grafana.json / pi auth.json / eas.json）一律 0600，不打印、不入产物。

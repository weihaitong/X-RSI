# E-RSI 使用指南

E-RSI（`ersi`）以 Pi 为底座，驱动 llm-rsi 完成推理引擎参数自优化闭环：
**观测 → Pi 提假设 → 人工核实冻结计划 → 夜间无人值守执行 → 判定 → 记录**。

## 前置（一次性）

1. Node ≥ 22；E-RSI 目录 `npm install`（本机已有）。llm-rsi 路径默认 `../llm-rsi`，
   可用 `ERSI_LLM_RSI` 覆盖。
2. 靶机就绪：三件套已恢复（llm-rsi `docs/topology-pd-dsv41flash.md` §生命周期与恢复）；
   wbterm 会话可用（`wbterm auth sync` → `wbterm login <service>` → `wbterm exec 'echo ok'` 验证）。
3. 冻结 workload 文件（llm-rsi bench 契约，复用 11-28 的 20m×40 并发回放契约）。

```bash
ersi doctor          # 自检：llm-rsi 路径 / pi / 靶机档案 / 凭据状态；exit 0 即就绪
```

## 五步闭环

```bash
# ① 提计划：Pi 提参，或人工清单
ersi plan --target dsv41flash --pi                        # Pi 读观测快照提候选
ersi plan --target dsv41flash --candidates mine.json      # 人工清单（格式见下）

# ② 人工核实：编辑草稿（增删改），approve 以 md 的 ✅ 行为准并重跑校验
vim <llm-rsi>/experiments/<run-id>/candidates.draft.md
ersi approve <run-id> --workload <path/to/workload.json>  # 冻结 + digest + 打印候选清单

# ③ 夜间无人值守执行（隔离靶机）
ersi run --plan <run-id> --auto

# ④ 监控 / 跨夜续跑
ersi watch [<run-id>]     # 实时刷新，终态自动退出
ersi status [<run-id>]    # 单次快照
ersi resume <run-id>      # 窗口将闭自动 pause 后，次夜续跑

# ⑤ 结果
ersi report <run-id>      # → experiments/<run-id>/SUMMARY.md + pareto.html（离线单文件）
```

## 人工候选清单格式（`--candidates` 文件）

```json
[
  {
    "id": "c1",
    "delta": "--max-num-seqs=224",
    "kind": "single",
    "pod": "prefill",
    "engramClass": false,
    "expected": "TTFT p50 改善 ~5%",
    "rationale": "依据：<引用指标/文档>"
  }
]
```

- `delta`：白名单内单变量，或档案登记的命名组合（`kind: "bundle"`，
  delta 写 `bundle:prefill_deepep_ht_trio` 或裸名皆可）。
- 命中 verified_bad / forbidden / 多变量 / 未登记 bundle 的候选会被自动剔除并在 md 中标 ❌。
- **一个计划内候选必须同 pod 角色**（llm-rsi 远端操作绑定当前 wbterm 会话）。

## 两种运行模式

| | `--auto`（隔离靶机） | 逐轮确认（生产） |
| --- | --- | --- |
| 判定依据 | 档案 `isolated: true`（冻结计划即授权） | 档案 `isolated: false` |
| 执行 | 计划授权范围内无人值守；E-RSI 物化 llm-rsi 审批（有界过期） | 每轮改参前停等 `ersi approve-run <run-id> <round> <digest>` |
| `--auto` 标志 | 通过 | 直接拒绝（exit 3），且运行时重查档案 isolated |

## 窗口与跨夜

变更类步骤只在夜间窗口（默认 21:00–24:00，llm-rsi policy 硬编码）执行：
窗口将闭时当前轮完成后自动 **paused**（exit 0），次夜 `ersi resume` 续跑；
轮级 checkpoint + 幂等产物保证续跑不重做已完步骤、不丢判定。

## 每轮发生了什么（产物在 llm-rsi `experiments/<run-id>/`）

```text
filter（digest/yaml/workload 复验）→ 基线压测（臂级 manifest 副本）
→ apply 改参（dry-run→digest→状态机→自动回滚）→ 90s 热身 + 压测 + 30s 冷却
→ 判定引擎（硬底线/噪声带/采纳门槛，确定性）→ Pi 写叙述 → 恢复冻结基线
rounds/<N>/：baseline/candidate.bench.json、apply.json、judge.json、decision.md
```

v1 收敛语义：**每轮结束一律恢复冻结基线**（ACCEPT 亦然）——采纳配置由人工固化进
llm-rsi `scripts/pd/current/` 后，再进入下一计划。

## 退出码

0 成功（含窗口 paused）/ 1 运行失败 / 2 输入非法 / 3 闸门拒绝。

## 当前靶机注意（dsv41flash 三件套）

- 观测走 **terminal 通道**（三件套无对外路由，档案 `metricsSource: "terminal"`）——
  **不需要 eas.json**；若改观测有对外路由的服务，档案改 `metricsSource: "auto"` 并补 eas.json。
- 终端通道会失焦：llm-rsi 自带自动重连一次；反复断就 `wbterm auth sync` + 重开会话。
- P6 验收清单与借鉴的计划口径见 [`acceptance-p6.md`](acceptance-p6.md)。

## Web 操作台（ersi web）

不开终端、用浏览器完成整条闭环（chat 式，聊天历史持久）：

```bash
ersi web                          # 本机 loopback，启动打印随机 boot token
ersi web --host 0.0.0.0 --port 8899 --token <t>   # 远端（C）部署，强制 token
```

- 浏览器登录（token）后：聊天框说话完成 **提计划 → 改草稿 → 批准 → 执行 → 看报告**；
  操作栏按钮（状态/草稿批准/执行/续跑/报告）驱动同一闭环，批准带内容绑定（草稿渲染后被改 → 拒绝并强制重新确认）。
- 执行是异步 job（复用 CLI 路径，detached）：web 服务重启不影响夜间任务，进度经执行卡实时尾随。
- 聊天大脑 = Pi（web 会话无写类工具、读工具限三根目录）；人工门 HMAC 签名，模型无法自行触发变更。
- wbterm 操作前自动 pod 身份核对（铁律自动化），不符即阻断。
- 状态根默认 `~/.local/state/ersi/`（`ERSI_STATE_ROOT` 或 `--state-root` 覆盖）；A→C 迁移见 [web-migration.md](web-migration.md)。

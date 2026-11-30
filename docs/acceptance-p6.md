# E-RSI P6 靶机验收清单

> 状态：隔离靶机 `test_dsv41flash_*_99` 当前停止（人工停止），恢复三件套后即可执行
> 本清单（配额可持续使用，无到期阻塞）。本清单全部为远端步骤，执行前逐项确认。

**借鉴的计划与实践**（11-28/29 已验证的试验，本清单全部口径沿用）：
- 计划与 SOP：llm-rsi `docs/plans/2026-11-28-test-dsv41flash-autonomous-tuning-loop.md`
  （20m×40 并发回放契约、双臂对照、判定判据）
- 长窗口 A/B 方法：llm-rsi `docs/plans/2026-11-28-r0-vs-r3a-1h-ab.md`（60 分钟窗、
  `Δrequest_prefill_time_seconds_sum/Δiteration_tokens_total` 派生主指标、
  噪声带与 bootstrap CI 判读）
- 闭环规格：llm-rsi `docs/plans/2026-11-28-m4-apply-m5-loop.md`（M5 §3.2 判定阈值来源）

## 前置

- [ ] 1. 恢复三件套：按 llm-rsi `docs/topology-pd-dsv41flash.md` §生命周期与恢复（PD 三件套
      1P1D1Router，vllm-openai:v0.33.0，2×8 H20-3e）
- [ ] 2. `llmrsi doctor --remote` 通过（期望 remote source: gateway ~76KB in ~300ms，
      `missingFamilies: []`）；`wbterm doctor` + `wbterm auth sync` + `wbterm login` 重建会话
- [ ] 3. 冻结 workload：复用 2026-11-28 验证过的 20m×40 并发回放契约（`lookback_1109` 窗口），
      写入 run.workload.json；`llmrsi bench plan` 通过 preflight
- [ ] 4. 凭据就位：`~/.local/state/llm-rsi/eas.json`（0600）；E-RSI 档案
      `config/targets/dsv41flash.json` 为真实靶机信息（isolated: true、pods 映射、
      benchMinutes = 实际压测窗口分钟数）
- [x] 5. 基线模板已对齐生产实测（2026-11-30）：`scripts/pd/current/p_dep8_v0.33.0.sh`
      `--max-num-seqs 64→32`；生产 `nfmc_maas_dsv41flash_prefill_1` 实测口径 =
      **32 + kv_load_failure_policy fail**（apply dry-run 已验证渲染）

## 三类候选计划（验收对象）

| 类 | 候选 | 期望判定（与 2026-11-28 人工结论一致） |
| --- | --- | --- |
| 正收益 | `bundle:prefill_deepep_ht_trio`（DeepEP HT + cudagraph NONE + adaptive_verification=false） | STRONG ACCEPT |
| 负结论 | 白名单内已知劣化项（如 Prefill `--max-num-batched-tokens=16384`；注意该项已在 verified_bad，用 `--max-num-seqs` 反向劣化方向或先选档案中另一已知负项并临时授权） | ROLLBACK |
| 噪声带 | ±2% 内中性项（如 Decode `--max-num-seqs 256→224` 小幅下调） | MARGINAL |

> 注意：候选必须通过 E-RSI 结构校验（白名单/verified_bad/forbidden）。verified_bad 命中项
> 会被自动剔除——验收「负结论」类时要用一个**尚未入档**但预期劣化的白名单取值，或先经人工
> 决定是否临时调整档案。

## 执行（夜间窗口内，可跨夜）

- [ ] 5. `ersi plan --target dsv41flash --candidates <三类清单>` → 人工编辑
      `candidates.draft.md` 核实（approve 以 md 的 ✅ 行为准并重跑校验）
- [ ] 6. `ersi approve <run-id>` → 核对冻结候选清单（3 候选 × 轮数上限 × 窗口）
- [ ] 7. 窗口内 `ersi run --plan <run-id> --auto`；窗口将闭自动 pause，次夜 `ersi resume` 续跑
- [ ] 8. 全程禁止人工终端输入（llm-rsi 终端串行纪律；自动化跑时人工不动同一终端）

> v1 收敛语义（复查后修订）：**每轮结束一律恢复冻结基线**（ACCEPT 亦然）——采纳配置由人工
> 固化进 llm-rsi `scripts/pd/current/` 后再入下一计划；单计划内候选必须同 pod 角色。
> 无人值守（auto）由 E-RSI 在计划授权范围内物化 llm-rsi 审批文件（有界 expiresAt）；
> 生产逐轮确认由 `ersi approve-run` 同时写 llm-rsi 审批文件。

## 验收断言

- [ ] 9. 三项判定分别 **STRONG ACCEPT / ROLLBACK / MARGINAL**，与 2026-11-28 人工编排结论一致
- [ ] 10. 全程零人工终端输入；所有远端命令 receipt 在 `logs/` 可查
- [ ] 11. 产物（receipt/judge.json/decision.md/SUMMARY.md/pareto.html）中无凭据值
- [ ] 12. `ersi report <run-id>` 产出 SUMMARY.md + pareto.html，浏览器离线可开

## 归档

- [ ] 13. 结论摘要按 llm-rsi 惯例整理进 `docs/findings/<run-id>.md` 并提交；
      原始产物 md5 校验后归档 `reference/baselines/`
- [ ] 14. 判定阈值/噪声带若与假设不符，回写 E-RSI 档案 thresholds 并在此记录

# E-RSI 设计文档（2026-11-30）

> 状态：待批准。批准后进入实施计划阶段。
> 仓库约束：E-RSI 全仓库（代码/文档/命名）**不得出现任何其他 Agent 编排框架的品牌名**——E-RSI 是独立设计，
> 机制按工程实践直接描述，不引用出处。

## 1. 意图

E-RSI 是一个独立的小型 CLI 工具，以 Pi 为底座，驱动 llm-rsi 仓库完成推理引擎参数自优化的受控闭环：

```
观测 → 提出候选假设（Pi 或人工）→ 人工核实并冻结计划 → 无人值守执行（改参/压测/判定）→ 记录 → 下一轮
```

**为什么做**：2026-11-28 在 `test_dsv41flash_*_99` 隔离靶机上已经用「Agent 读文档 + 人工编排」跑通了
6 轮全自主调参闭环（R3a STRONG ACCEPT）。E-RSI 把这次已验证的流程固化成可反复运行的程序，取代一次性人工编排。

**为什么独立于 llm-rsi**：llm-rsi 的 M5（`llmrsi loop`）尚未实现，且其规划第一版只收人工候选清单、
不接 LLM 提参。E-RSI 在 llm-rsi 之外提供闭环驱动 + Pi 提参，只调用 llm-rsi 现成 CLI
（`bin/llmrsi`、`bin/wbterm`），不修改、不复制 llm-rsi 的通道/观测/apply 代码。

## 2. 目标 / 非目标 / 反目标

**目标**

- G1 计划阶段：Pi 读取观测快照与 llm-rsi 仓库知识（AGENTS.md、`config/targets/` 白名单与
  verified_bad、docs/findings）提出候选假设；人工可增删改，确认后冻结为 plan.json + digest。
- G2 执行阶段：按冻结计划无人值守跑完 N 轮（隔离靶机，夜间窗口内，可跨夜续跑）；每轮 =
  基线压测 → apply（闸门 + 状态机 + 自动回滚）→ 候选压测 → 判定引擎 → decision.md。
- G3 判定引擎：实现 llm-rsi M5 §3.2 规格的硬底线 / 噪声带 / 采纳 / 回滚阈值；判定确定性，Pi 只写叙述。
- G4 生产目标：永远逐轮人工确认（`ersi approve-run`），`--auto` 拒绝生效。
- G5 断点恢复：轮级 checkpoint，中断后 `ersi resume` 续跑；跨夜暂停/续跑为一等特性；
  apply 中途失败依赖 llmrsi apply 自身的 reconcile 语义收敛。
- G6 汇总：experiments/ 总表 + Pareto 曲线（TTFT p50 × 吞吐 × KV 容量），单文件离线 HTML。

**非目标（v1 不做）**

- Web 控制台（后续增量，交互形态已确认 CLI 先行）。
- 靶机三件套部署/恢复（用现有 vllm-pd-deploy skill 或人工）。
- 生产灰度（R3a 灰度属 llm-rsi M5 S6 独立线）。
- SGLang（vLLM + dsv41flash 靶机档案先行，照 llm-rsi M5 P3 范围收敛）。

**反目标（做成这样就算失败）**

- 绕过 llm-rsi 的安全闸门：改参一律走 `llmrsi apply --confirm-digest`；发压执行与基线恢复由
  E-RSI 经 wbterm 执行 **llm-rsi 自己生成的产物**（bench plan 渲染脚本、apply 备份原件），
  且先过 `llmrsi gate` 预检；wbterm 直操限定白名单内、逐条留痕（§5.6）。
- 复制 llm-rsi 的能力代码：E-RSI 只做编排、判定、汇报。
- 演化成通用任务编排框架：无 DAG、无插件系统、无常驻服务。
- 无人值守模式在生产目标上生效。

## 3. 约束

- **靶机可用性**：隔离靶机 `test_dsv41flash_*_99` 当前停止，配额节点 2026-12-11 到期，续期/释放
  决策未定。E-RSI 的靶机验收（P6）依赖该决策；离线开发不受影响。
- **运行窗口（llm-rsi policy 硬限制，E-RSI 不做豁免）**：变更类步骤（apply/loadgen）只在夜间
  窗口（21:00 起，`llm-rsi/src/rsi/policy.ts` 硬编码）内执行。长计划跨夜执行：窗口将闭时当前轮
  完成后安全暂停，次夜窗口内 `ersi resume` 续跑。用户约定：**夜间与周末为可跑时段**。
- **通道脆弱性**：wbterm 依赖网页终端与登录态轮换。执行期依赖 llm-rsi 现成纪律：串行命令、
  失焦自动重连、输出截断按失败处理、不并发操作同一终端。
- **凭据纪律**：只读 `~/.local/state/llm-rsi/{eas.json,grafana.json}`（0600），不回显、不复制、
  不出现在任何产物中。
- **判定阈值泛化**：阈值来自 H20-3e + 单一 workload 实测（llm-rsi M5 §3.2）；换靶机/负载须重测
  噪声带。阈值做成 E-RSI 靶机档案可配置（默认值 = M5 §3.2）。
- **Pi 调用契约**：子进程 `pi -p --mode json --session-id <id>`；工具白名单只给 Read——
  E-RSI 预取观测数据落盘，Pi 读文件产出，不给 Bash/Write（杜绝 Pi 直接操作远端）。
- **llm-rsi 仓库路径**可配（默认 `../llm-rsi`）：读其 docs/config/targets，调其 bin/llmrsi、bin/wbterm。
- **语言/运行时**：TypeScript + Node ≥22，与 llm-rsi 同栈；零运行时新依赖（Pareto 图表复用
  llm-rsi 的 Chart.js 内联资产）。

## 4. 方案取舍

| 议题 | 备选 | 取舍 | 选定 |
| --- | --- | --- | --- |
| 循环结构 | (a) 顺序硬编码 (b) 配置化步骤表 (c) 通用 DAG | (b) 用数据表表达步骤换取「不改代码变流程」，但步骤之间输入输出有类型、并非可互换乐高，换不来真实收益且损失可读性；(c) 直接回到编排框架的重量。真实变化在阈值/提示词/轮数（本就属于配置），顺序变化罕见且改动 <10 行 | **(a)**：`loop.ts` 约 200 行，步骤为类型化函数；一切可变旋钮入 run 配置 |
| 交互形态 | CLI vs Web 控制台 | Web 常驻服务即半个 Console 重量，与瘦身目标冲突 | **CLI**（Web 为后续增量） |
| Pi 调用 | SDK vs 子进程 | SDK 存在版本耦合、日志不透明 | **子进程** `pi -p --mode json` |
| 计划来源 | 仅 Pi / 仅人工清单 / 双源 | llm-rsi M5 v1 只收人工清单，但 E-RSI 的价值在 Pi 提参 | **双源**：Pi 草稿与人工清单汇入同一 plan.json，人工核实后冻结 |
| 判定引擎位置 | E-RSI 内实现 vs 等 llmrsi loop | llmrsi loop 未落地且第一版无 LLM 提参 | **E-RSI 内实现**（纯函数）；将来 llmrsi loop 落地，驱动层可切换为调用 |
| 发压/恢复的远端写 | E-RSI 经 wbterm 执行 llm-rsi 产物 vs 先改 llm-rsi 补命令 vs 改 llm-rsi 豁免窗口 | llm-rsi 无 bench 执行与 restore 命令、窗口硬编码；先改 llm-rsi 则 E-RSI 被阻塞。llm-rsi 零改动 + 仅夜间窗口最快落地，且夜间无人值守本就是目标场景 | **E-RSI 经 wbterm 执行三类白名单操作**（§5.6），llm-rsi 零改动，仅夜间窗口内跑，跨夜续跑 |

## 5. 形态设计

### 5.1 仓库与命令面

```text
X-RSI/E-RSI/
├── bin/ersi            # CLI 入口（shim → src/cli.ts）
├── config/
│   └── targets/        # E-RSI 靶机档案（JSON）：阈值覆盖、隔离标记、pod/workload 默认
├── src/
│   ├── cli.ts          # 子命令分发：plan/approve/run/approve-run/status/watch/resume/report/doctor
│   ├── config.ts       # 配置解析：llm-rsi 路径、E-RSI 靶机档案、llm-rsi 靶机 yaml 哈希（进 digest）
│   ├── observe.ts      # 包装 llmrsi snapshot/metrics/topo/params（只读，串行）
│   ├── pi.ts           # Pi 子进程封装：会话、工具白名单、JSON 输出解析、超时
│   ├── plan.ts         # 候选校验（白名单/verified_bad/单变量）、plan.json 冻结与 digest
│   ├── judge.ts        # 判定引擎（纯函数 + 阈值表 + 判定词表）
│   ├── loop.ts         # 轮次驱动：固定流水线 + 分支（ACCEPT/ROLLBACK/MARGINAL/跨夜暂停/恢复）
│   ├── state.ts        # run 目录、state.json 原子写、checkpoint/resume
│   ├── shell.ts        # 子进程执行 llmrsi/wbterm：exit code、JSON 捕获、receipt 留痕
│   └── report.ts       # SUMMARY.md + pareto.html（Chart.js 内联，复用 llm-rsi 离线报告模式）
├── test/               # node:test，全离线（fixtures 复用 llm-rsi test/fixtures）
├── docs/               # 本文档 + 用法
└── package.json        # bin: ersi；零运行时新依赖
```

命令面（草案，构建者可细化参数与退出码）：

```bash
ersi plan --target dsv41flash [--pi | --candidates <file>]  # 观测 + 生成计划草稿（Pi 或人工清单）
ersi approve <run-id>                 # 人工核实后冻结：plan.json + digest（含靶机档案哈希）
ersi run --plan <run-id> [--auto]     # 执行；生产目标拒绝 --auto；窗口将闭自动暂停
ersi approve-run <run-id> <round> <digest>   # 生产目标逐轮确认
ersi status [<run-id>]                # 当前轮次/步骤/核心指标
ersi watch                            # 实时刷新状态
ersi resume <run-id>                  # 断点/跨夜续跑
ersi report <run-id>                  # SUMMARY.md + pareto.html
ersi doctor                           # 自检：llm-rsi 路径、pi 可用、凭据就位（不回显值）
```

退出码遵循 llm-rsi contracts.md 风格：0 成功 / 1 运行失败 / 2 输入非法 / 3 闸门拒绝。

### 5.2 运行目录

运行产物落在 **llm-rsi 的 `experiments/<run-id>/`**（遵守「没有 experiments/<run-id>/ 不算一轮」）：

```text
experiments/YYYYMMDD-HHMMSS-<slug>/
├── plan.json                  # 冻结计划：candidates、workload、maxRounds、阈值、授权范围
├── plan.digest                # sha256（plan 内容 + llm-rsi 靶机 yaml 哈希 + workload 哈希）
├── state.json                 # E-RSI checkpoint：当前轮/步骤/各轮终态/暂停标记（原子写）
├── candidates.draft.md        # 计划草稿（人工编辑用）
├── logs/                      # 每条远端命令 receipt（命令原文/exit/截断标记）
└── rounds/<N>/
    ├── baseline.bench.json    # 同场基线压测（循环不变量 2：只与同场基线比）
    ├── apply.json             # llmrsi apply 产物（终态 APPLIED/ROLLED-BACK/FAILED-STOPPED）
    ├── candidate.bench.json
    ├── judge.json             # 判定引擎输入输出 + 阈值命中明细
    └── decision.md            # 判定结论 + Pi 叙述 + 与预测的差异
```

### 5.3 计划阶段

1. `ersi plan` 先跑观测（`llmrsi snapshot` / `metrics` / `topo`，串行），快照落 run 目录；
2. Pi 模式：Pi（仅 Read 工具，session-id=`plan-<run-id>`）读快照 + llm-rsi 的 AGENTS.md、
   `config/targets/<target>.yaml`（tunable/forbidden/verified_bad/verified_good_refs）、
   docs/findings 摘要，输出候选清单——每项含：单变量或命名组合、作用 pod、预期指标方向与幅度、
   依据。人工模式：读 `--candidates <file>`；
3. E-RSI 校验每个候选：白名单内、不命中 verified_bad、单变量（或档案登记的命名组合）、不触
   forbidden；不合规项标出并剔除；
4. 人工编辑 `candidates.draft.md` 后 `ersi approve <run-id>`：重新校验 → 冻结 plan.json →
   计算 digest（sha256：plan 内容 + llm-rsi 靶机档案 tunable/verified_bad 哈希 + workload 哈希）
   → 打印授权范围摘要（候选数 × 轮数上限 × 每轮压测窗口）供核对；
5. 授权模式判定：靶机档案标记为隔离/测试类且人工批准 → 允许 `--auto` 无人值守；生产目标 →
   执行时强制逐轮确认，`--auto` 直接拒绝。

### 5.4 执行阶段（每轮固定流水线）

```text
[过滤]  plan digest 复验 + 候选再过 verified_bad/白名单（防档案漂移）
[基线]  bench plan → gate loadgen 预检 → E-RSI 经 wbterm 执行渲染脚本发压（冻结 workload）
        → bench record → baseline.bench.json
[改参]  llmrsi apply --dry-run → digest 核对 → --confirm-digest 真执行
        （apply 状态机自身：闸门→备份→停机→拉起→生效断言→健康门，失败自动回滚）
[候选]  90s 低并发热身 + 30s 冷却 → 同 [基线] 方式发压 → bench record → candidate.bench.json
[判定]  judge.ts 确定性判定（下表）→ judge.json；Pi 读两臂数据写 decision.md 叙述
[收敛]  ACCEPT → 候选配置成为下轮基线；ROLLBACK/MARGINAL → E-RSI 经 wbterm 用 apply 备份
        原件（script.before.sh，sha256 校验）重启恢复基线并过健康门；ROLLBACK 候选入
        verified_bad 建议（人工确认后入档），MARGINAL 标记待长测
        **实施偏差（整支复查后修订）**：v1 收敛语义改为「每轮结束一律恢复冻结基线（apply 自身
        回滚的除外），ACCEPT 不自动成为下轮基线」——llmrsi apply 渲染源是 llm-rsi 仓库模板，
        E-RSI 不修改 llm-rsi 即无法推进基线；采纳配置由人工固化进 scripts/pd/current（llm-rsi
        惯例）后入下一计划。恢复源 = apply 真实备份 `rollback/launch.before.sh`（sha256 与
        apply.json 对账），非本地模板副本。预载审批物化、bench preflight 必过、臂级唯一
        manifest、SOP 起止帧派生指标等契约对齐见实施台账 Rulings。
```

判定引擎（llm-rsi M5 §3.2 规格，阈值按 E-RSI 靶机档案可配）：

| 层 | 规则 |
| --- | --- |
| 硬底线（任一不过 → ROLLBACK） | 成功率 ≥ 99%、无 5xx、KV transfer 失败 = 0、抢占 = 0、KV 使用率 < 0.85、无 OOM、非目标侧核心延迟劣化 ≤ 5% |
| 噪声带 | 核心指标变化落在 ±2% 内 → MARGINAL（不采纳、不算负结论，建议长测复验） |
| 采纳门槛（按改动侧） | Prefill 侧：`prefill_time/1k uncached` 或吞吐改善 ≥ 4%（Engram 类 ≥ 3%）；Decode 侧：真实 TPOT / `stepMs(B)` 改善 ≥ 2% |
| 回滚门槛 | 核心指标劣化 > 5%（Decode 侧 > 2%）或硬底线不过 → ROLLBACK，候选回写 verified_bad 建议 |
| 先证伪再采纳 | ACCEPT 前同一候选须连续 2 次同场优于基线（次数可配） |

**判定词表**：ROLLBACK / MARGINAL / ACCEPT / STRONG ACCEPT。ACCEPT = 连续 2 次同场优于基线
（次数可配）；STRONG ACCEPT = ACCEPT 且改善 ≥ 采纳门槛的 2 倍（报告用语，判定仍确定性）。
噪声带与采纳门槛之间的区间（如 Prefill +2%～+4%）→ MARGINAL，理由注明「高于噪声、低于采纳
门槛，列为长测候选」。

**轮次调度**：每轮固定「先同场基线、后候选」；候选首胜后立即排下一轮为同一候选的确认轮；
确认轮败/噪声则按相应判定收尾并进下一候选；候选耗尽或达 maxRounds 即止。

判定引擎的输入来源：`llmrsi bench record` 产出的 bench.json + 双臂快照；`missingFamilies` 非空
→ 该轮判定失败（先修观测），不默认放行。

### 5.5 恢复与幂等

- 每步完成后原子写 state.json（轮次 + 步骤 + 幂等键）；`ersi resume` 从断点步重入；
- apply 中途崩溃：llmrsi apply 自身 reconcile 语义盘点实际状态（进程/端口/显存）后收敛到
  期望态；E-RSI resume 时先跑 `llmrsi health` 再决定重跑还是续跑；
- 判定/记录步骤幂等：judge.json / decision.md 存在即跳过重算；
- 跨夜执行：每轮完成点检查窗口剩余时间，不足以再跑一轮（基线+候选+apply 全程预算）则
  安全暂停（state.json 置 paused），窗口内 `ersi resume` 续跑；不跨轮拆半轮。

### 5.6 安全与授权

- E-RSI 的 wbterm 直操限定三类白名单，全部是 llm-rsi 自己生成的产物且逐条留痕（logs/ 下
  receipt）：
  1. 执行 `llmrsi bench plan` 渲染的压测脚本（先过 `llmrsi gate loadgen` 预检）；
  2. 判定 ROLLBACK/MARGINAL 后用 apply 备份原件恢复基线（sha256 校验 + 健康门）；
  3. 计划冻结授权范围内为 llm-rsi 物化 per-action 审批文件（`approval-<sha256>.json`，
     expiresAt 有界）。
  改参本身只经 `llmrsi apply --confirm-digest`；白名单之外的任何远端写操作 E-RSI 一律拒绝。
- 生产目标：每轮 apply 前停在 `ersi approve-run <round> <digest>`，超时未批准则该轮 SKIP 并留痕；
- `--auto` 仅对隔离靶机生效（以 E-RSI 靶机档案标记为准），授权范围 = 冻结计划内的候选 +
  轮数上限，执行期不接受任何新候选；
- Pi 工具白名单仅 Read，其 bash 不可用——Pi 只「想」不「动手」。

### 5.7 报告

`ersi report <run-id>` 产出：
- `SUMMARY.md`：逐轮表格（候选/判定/核心指标变化/回滚记录）+ 终态；
- `pareto.html`：单文件离线 HTML，Pareto 曲线（TTFT p50 × 吞吐 × KV 容量），Chart.js 内联
  （同 llm-rsi grafanareport 的离线模式）。

## 6. 里程碑

| 阶段 | 内容 | 完成标志 |
| --- | --- | --- |
| P1 | 脚手架 + CLI 骨架 + doctor + shell/state 基础件 | `npm test` 绿 |
| P2 | 计划模块：observe 包装、Pi 子进程封装、候选校验、approve/digest | 离线测试：verified_bad 被拒、多变量被拒、digest 复验通过 |
| P3 | 判定引擎纯函数 + 阈值表 + 判定词表 | 用 2026-11-28 归档数据作测试向量，复现 R1→ROLLBACK、R2a/b→MARGINAL、R3a→ACCEPT/STRONG ACCEPT、R3c→ROLLBACK |
| P4 | 轮次驱动 + checkpoint/resume + 跨夜暂停 + 两种审批模式 | 注入假远端的全轮回放测试 |
| P5 | 报告（SUMMARY + pareto.html） | 用归档数据出样例报告 |
| P6 | 靶机验收（依赖配额决策） | 三类候选（正收益/负结论/噪声带）在夜间窗口内无人值守跑满（可跨夜），判定与 2026-11-28 人工结论一致，零人工终端输入 |

## 7. 验收标准

- **离线**：`npm test` 全绿；`ersi doctor` 通过；P2–P5 各里程碑标志达成。
- **靶机（P6，受配额阻塞）**：人工清单含 1 个正收益项（R3a 组合）、1 个负结论项、1 个噪声带项，
  夜间窗口内无人值守跑满全部轮次（可跨夜），三项判定分别 STRONG ACCEPT / ROLLBACK / MARGINAL，
  与 2026-11-28 人工编排结论一致；全程零人工终端输入；凭据不出现在任何产物中。

## 8. 留给构建者

- CLI 具体参数、帮助文本与退出码细节（遵循 llm-rsi contracts.md 风格）。
- plan.json / state.json 字段细节、receipt 格式。
- Pi 提示词模板（计划提参、评判叙述两份）与超时/重试策略。
- 判定引擎各阈值项对应的指标族名与缺失处理（missingFamilies 非空 → 判定失败）。
- 跨夜执行的窗口预算策略与 paused 状态的展示。
- 测试注入假远端的方式（仿 llm-rsi apply 测试的 fake remote 手法）。
- Pareto 图表的坐标定义与 HTML 模板（TTFT p50 × 吞吐 × KV 容量）。

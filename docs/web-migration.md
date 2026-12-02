# E-RSI Web 操作台 A→C 迁移清单

`ersi web` 同一套代码支持两种部署形态：

| 阶段 | 绑定 | 鉴权 | 用途 |
|---|---|---|---|
| A（本机） | `127.0.0.1`（默认） | 未配置 token 时每次启动生成随机 token 并打印 | 本机浏览器使用 |
| C（远端） | `0.0.0.0` + 端口 | 强制 token（`--token` 或 `ERSI_WEB_TOKEN`） | 常开服务器远程访问 |

## C 机一次性准备（运维动作，不在代码内自动化）

1. Node ≥ 22（运行 `src/*.ts` 需 type stripping）；`pi` CLI 已安装且 `~/.pi/agent` 凭据/模型配置就位（web 聊天大脑依赖）。
2. `wbterm` 已登录（`wbterm auth sync` → `wbterm login <service>`），`wbterm exec 'echo ok'` 可通。
3. llm-rsi 检出就位（路径经 `ERSI_LLM_RSI` 或默认 `<E-RSI>/../llm-rsi`）。
4. E-RSI 代码就位（git clone）。
5. 拷贝状态根目录（A 机 `~/.local/state/ersi/` → C 机同路径，或指定 `--state-root`）——含 web 索引、聊天历史、Pi 会话、job 日志。run 侧状态仍在 llm-rsi `experiments/<run-id>/`（共享 NAS，无需拷贝）。

## C 机启动（硬要求）

```bash
# TLS 必须经反向代理终止（web 自身不做 TLS 服务）
ersi web --host 0.0.0.0 --port 8899 --token <强随机token> --state-root <路径>
```

- 反代（nginx/caddy）→ `https://<域名>` → `http://127.0.0.1:8899`，Host 头透传（Origin/Host 校验依赖）。
- token 用 `openssl rand -base64 32` 生成；勿写进 shell 历史（用环境变量或配置文件）。
- 浏览器经 `https://<域名>` 访问，token 登录后 HttpOnly cookie 会话（12h）。

## 安全须知

- 所有变更端点（批准/执行/续跑）经浏览器 HMAC 人工门：模型侧无法自行签发；批准还带草稿内容绑定（渲染后草稿被改 → 409 强制重新确认）。模型即使有 bash 也无法伪造浏览器签发的 gate token；CLI 每轮 digest 复验兜底。
- **全能力 Agent**：聊天模型拥有与用户终端同等的内置工具（read/bash/edit/write/grep/find/ls）——这是产品定位（通用智能助手），风险与本地 Pi 会话一致。远端命令优先经 `ersi_wbterm` 安全包装：每次 exec 前自动 hostname 核对 pod 身份（铁律自动化），给定 expectPod 时不符即阻断。
- job 路径 podguard 照旧：job 内每次 wbterm 操作前自动身份核对，不符即阻断并告警。
- `/mnt/data/eval_scripts` 生产目录禁读写照旧；远端操作一律 `/mnt/data/XRSI`。

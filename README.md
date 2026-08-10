# Cross-Agent Memory

本地优先的跨 Agent 记忆网关。它把 Vestige 作为机器可检索的真源，把 Obsidian 作为可人工整理的知识草稿层，并通过 profile 将 shared 与各 project 数据库物理隔离。

当前实现包含七个受控 MCP 工具、macOS Keychain 凭据、敏感内容拒绝、无正文审计日志、项目路径绑定、纠错/遗忘、人工跨域分享、受控导出、Nowledge 迁移/回滚、备份恢复演练、Obsidian 离线补写、14 天 pilot 证据和逐项验收报告，以及 project 服务 20 分钟空闲退出。

## 先做安全检查

```bash
bun install
bun run cam doctor
```

v1 的正式范围仅包含非机密记忆；不要把凭据、密钥、隐私原文或其他不可重建的敏感资料写入系统。FileVault 与 Time Machine 不属于 v1 验收门槛，后续需要扩展到机密数据时再单独评审。Gateway 仍保留 confidential profile 的防误用保护。

## 创建 profile

先创建 shared，再创建项目 profile。端口只是示例，必须使用未被占用的 loopback 端口。

```bash
bun run cam profile create \
  --id shared \
  --type shared \
  --port 43110 \
  --obsidian-inbox "Agent Memory/Inbox/shared" \
  --agent codex-desktop

bun run cam profile create \
  --id cross-agent-memory \
  --type project \
  --port 43111 \
  --shared-port 43110 \
  --root "$PWD" \
  --obsidian-inbox "Agent Memory/Inbox/cross-agent-memory" \
  --agent cursor codex-cli

bun run cam doctor --profile shared cross-agent-memory
```

Profile 默认写入 `~/Library/Application Support/CrossAgentMemory/config/profiles/`，权限为 `0600`；bearer token 只写入 macOS Keychain。命令拒绝覆盖同名 profile。

## 接入 Agent

可用管理命令安全地合并客户端配置：

```bash
bun run cam client install --kind cursor --profile cross-agent-memory --project-root "$PWD" --out .cursor/mcp.json
bun run cam client install --kind codex-cli --profile cross-agent-memory --project-root "$PWD" --out .codex/config.toml
bun run cam client install --kind codex-desktop --profile shared --out "$HOME/.codex/config.toml"
```

也可以用 `client render` 生成独立文件，或复制并替换 `templates/` 中的占位符：

- Cursor 项目级配置：[cursor-mcp.json](templates/cursor-mcp.json)
- Codex CLI 项目级配置：[codex-config.toml](templates/codex-config.toml)
- Codex Desktop shared 配置：[codex-desktop-shared.toml](templates/codex-desktop-shared.toml)

`__REPO_ROOT__` 必须替换为本仓库绝对路径，`__PROJECT_ROOT__` 必须匹配 profile 中的 approved root。`--source-agent` 必须出现在 profile 的 `allowedAgents` 中。

## 让 Agent 真正使用记忆

注册 MCP 只代表 Agent **可以**调用记忆工具，不会自动把全部记忆注入每次对话。要形成使用飞轮，还需要把 [记忆使用约定](docs/agent-memory-instructions.md) 合并到 Agent 的常驻指令中：

- Codex：写入用户级 `~/.codex/AGENTS.md`，新建任务后生效。
- Cursor：写入项目级 `.cursor/rules/cross-agent-memory.mdc`，设置 `alwaysApply: true`，新建聊天或重载窗口后生效。

推荐的任务生命周期是：

1. 实质任务开始时调用 `memory_recall`，默认只取最相关的 5 条摘要；寒暄和简单事实查询可以跳过。
2. 只对实际采用的记忆调用 `memory_feedback(..., verdict="helpful")`；明显无关的结果标记为 `unhelpful`。
3. 已确认错误的记忆使用 `incorrect` 并提供可靠替代内容，使旧结论被纠正，而不是继续累积冲突版本。
4. 任务结束时用 `memory_checkpoint` 保存 0–3 条新的、稳定且可复用的结论；没有值得长期保留的内容时不写入。

反馈会直接影响后续召回：`helpful` 提升记忆权重，`unhelpful` 降低权重，`incorrect` 建立纠正关系。这样形成“按任务召回 → 实际使用 → 反馈排序/纠错 → 沉淀新结论 → 下次召回更准确”的闭环，同时避免把完整历史对话塞入 Prompt。

Prompt 规则是 Agent 的行为约束，不是服务端强制拦截。如果 Agent 没有调用工具，Gateway 不会凭空注入记忆；因此验证接入时应在一个新任务中观察是否先出现 `memory_recall`，并确认使用后有对应的 `memory_feedback`。工具暂时不可用时，Agent 应继续完成当前任务，不得声称已经读取或保存记忆。

## Obsidian（机器记忆可独立工作，知识沉淀需配置）

Gateway 不会扫描整个 Vault，只访问 profile 的 Inbox 和 Curated allowlist。启用 Obsidian Local REST API 后，把 API key 存入 Keychain，并在启动 Agent 的环境中提供：

```bash
export CAM_OBSIDIAN_REST_URL="https://127.0.0.1:27124"
export CAM_OBSIDIAN_KEYCHAIN_ACCOUNT="obsidian-local-rest"
export CAM_OBSIDIAN_CA_CERT_PATH="$HOME/Library/Application Support/CrossAgentMemory/config/obsidian-local-rest-ca.pem"
```

Keychain account 的 service 固定为 `CrossAgentMemory`。只配置 Local REST 实际启用的 loopback URL；不要绑定公网地址。API 不可用时，Vestige 写入仍成功，spool 只保存 profile、memory ID、操作和重试元数据，后续调用会幂等补写。

## Docker / 家庭服务器

仓库提供一个 Linux 容器入口，在同一服务中暴露彼此隔离的 shared 与 `cross-agent-memory` 两个 Memory MCP。Vestige 数据和模型缓存分别持久化；服务端使用 Docker secret 文件，不依赖 macOS Keychain。默认只监听服务器自身的 `127.0.0.1:8787`。

当前 `vestige-mcp-server 2.3.0` 只发布 Linux x86_64 二进制，因此 Compose 将镜像固定为 `linux/amd64`。x86_64 家庭服务器可原生运行；Apple Silicon 可通过 Docker 模拟用于验证，但 ARM64 Linux 服务器需要等待上游发布对应二进制或自行构建 Vestige，不能把当前镜像视为原生 ARM64 服务。

```bash
bun run docker:init
docker compose build
docker compose up -d
docker compose ps
curl http://127.0.0.1:8787/healthz
```

两个远程入口分别是：

- `http://SERVER:8787/mcp/shared`
- `http://SERVER:8787/mcp/cross-agent-memory`

客户端必须携带对应的 `Authorization: Bearer ...`，token 位于 `deploy/docker/secrets/gateway-shared` 和 `deploy/docker/secrets/gateway-cross-agent-memory`。这些文件已被 Git 和 Docker build context 排除；只通过安全通道复制到客户端，不要粘贴进配置仓库、聊天或日志。重跑 `bun run docker:init` 会保留已有 token。

如需让局域网或 Tailscale 客户端直连，可在服务器的 `.env` 中设置 `CAM_BIND_ADDRESS` 为服务器在该私网中的地址；不要把未加 TLS 的 8787 端口直接暴露到互联网。公网接入应在前面放置 HTTPS 反向代理，并继续保留每条路由的 Bearer 认证。

运行数据保存在 Compose volume `cam-data`，模型缓存保存在可重建的 `cam-models`。迁移服务器时必须备份前者；后者可以重新下载。默认容器配置位于 `deploy/docker/config/`，新增项目时应创建独立 profile、Vestige 端口、gateway token 和 MCP 路由，不能复用另一个项目的数据域。

Obsidian 仍运行在个人电脑上，不随服务端容器启动。服务端 Hub 是 Memory 真源；本地 `cam obsidian` 使用客户端自己的 PAT 按精确 ID 拉取条目，再原子写入本机 Vault。它不需要 Obsidian 插件、MCP、Local REST API 或官方 Obsidian CLI，也不会把桌面端口暴露到家庭网络。

先在 macOS/Linux shell 或 Windows PowerShell 中把 PAT 放入环境变量，再配置一次本地投影。配置文件只记录环境变量名，不保存 PAT：

```bash
export CAM_HUB_PAT_CODEX="<PAT>" # PowerShell: $env:CAM_HUB_PAT_CODEX = "<PAT>"
bun run cam obsidian configure \
  --profile cross-agent-memory \
  --endpoint http://SERVER_LAN_IP:8787/mcp/v1/spaces/SPACE_ID_64_HEX \
  --vault "/absolute/path/to/your/Vault" \
  --token-env CAM_HUB_PAT_CODEX

bun run cam obsidian status --profile cross-agent-memory
bun run cam obsidian publish --profile cross-agent-memory <memory-uuid> [more-memory-uuid...]
```

Hub 中符合自动发布标准的 checkpoint 会返回 `publish_recommended: true` 和 `promoted: false`，表示机器记忆已经保存、但本地 Markdown 尚未写入。把响应中的 ID 交给 `cam obsidian publish` 后才完成投影。当前是显式、按 ID 的单向投影；Hub 删除或纠正条目不会后台删除已有本地笔记，整理或删除旧笔记仍由用户在 Obsidian 中完成。

### 多用户 Hub（独立功能分支）

`compose.hub.yaml` 是按账号隔离的家庭服务器版本。登录会话只用于控制 API；客户端 PAT 只用于 MCP 数据面。PAT 识别用户，64 位随机 Space URL 选择该用户的 client/project，二者必须同时匹配。每个用户有独立 shared namespace，每个 user + client + project 有独立 project namespace，底层目录、Vestige 进程和凭据均物理隔离。

```bash
cp deploy/hub/.env.example .env.hub
# 编辑 .env.hub，把 192.168.1.10 换成家庭服务器的固定局域网地址
docker compose --env-file .env.hub -f compose.hub.yaml build
docker compose --env-file .env.hub -f compose.hub.yaml up -d
curl http://SERVER_LAN_IP:8787/healthz

# 仅管理员在服务器内创建邀请；原始邀请 token 只显示这一次
docker compose --env-file .env.hub -f compose.hub.yaml \
  exec memory-hub bun src/hub/admin.ts invite --hours 72
```

家庭服务器只需运行 Hub 容器，不需要安装或启动 Codex、Cursor。两款桌面客户端都运行在笔记本上，直接连接 `http://SERVER_LAN_IP:8787/mcp/v1/spaces/<opaque-space-id>`。同一可信局域网内可以直接使用 HTTP；不要把 8787 映射到公网，也不要在不可信 Wi-Fi 上直连。需要跨互联网访问时再增加 HTTPS 反向代理或私网隧道。

注册、登录后，依次用 session Bearer 调用 `POST /api/v1/pats`、`POST /api/v1/clients`、`POST /api/v1/projects` 和 `POST /api/v1/spaces`。建议给 `codex` 和 `cursor` 分别创建 PAT；PAT 确定用户 namespace，Space URL 确定 client/project namespace，二者必须同时匹配。创建 Space 的响应会同时返回 Codex TOML、Cursor JSON 和该客户端专属的环境变量名，例如 `CAM_HUB_PAT_CODEX` 或 `CAM_HUB_PAT_CURSOR`；之后也可用 `GET /api/v1/onboarding/<space-id>` 重新获取配置。原始 PAT 只在创建响应出现一次，服务端仅保存 Argon2id 密码摘要及 token 的 SHA-256 摘要，不要把 PAT 写入版本库。

在 macOS 上，GUI 应用通常不会继承终端当前会话里的环境变量。可在不把 token 写进 shell 历史的情况下分别注入，然后完全退出并重开对应应用：

```bash
read -rs "CAM_PAT?Codex PAT: " && echo
launchctl setenv CAM_HUB_PAT_CODEX "$CAM_PAT"
unset CAM_PAT

read -rs "CAM_PAT?Cursor PAT: " && echo
launchctl setenv CAM_HUB_PAT_CURSOR "$CAM_PAT"
unset CAM_PAT
```

把 onboarding 返回的 Codex TOML 合并到 `~/.codex/config.toml`；Codex 桌面版、CLI 和 IDE 扩展共用这份配置。把 Cursor JSON 合并到项目级 `.cursor/mcp.json`（或用户级 `~/.cursor/mcp.json`）。配置中只保存环境变量名，不保存 PAT 明文。重启客户端后，通过 MCP 工具列表或一次 `memory_recall` 验证连接。

Hub 默认最多同时运行 32 个 namespace，并在空闲 20 分钟后回收进程；数据仍保留在 `cam-hub-data` volume。MCP 暴露 recall/get/checkpoint/feedback/forget/status，不暴露跨域 promote；写 shared 必须由 agent 在 checkpoint 中显式使用 `target=shared`。公网或其他不可信网络使用时应由 HTTPS 反向代理终止 TLS，Hub 端口继续只绑定 loopback 或可信私网地址。完整边界、接口和后续迁移方案见 [Hub v1 设计](docs/cross-agent-memory-hub-v1-design.md)。

Hub 可通过 `CAM_HUB_BACKUP_ENABLED=true` 在服务器本地时间每天 03:00 自动快照。它会短暂进入维护态、等待请求排空并关闭活跃 Vestige 进程，再备份 Hub 控制库、各 namespace 数据和可恢复配置；默认保留 14 个日备份、8 个周备份和 6 个月备份。完整的本地/Hub 备份、百度网盘加密上传及恢复步骤见 [备份与恢复手册](docs/backup-and-restore.md)。

## 管理命令

```bash
bun run cam service status --profile cross-agent-memory
bun run cam service start --profile cross-agent-memory
bun run cam service stop --profile cross-agent-memory

# shared 常驻服务
bun run cam service install-shared --profile shared

# 先预览，再明确确认；shared 中会产生新 ID
bun run cam share --from cross-agent-memory --id MEMORY_ID --to shared
bun run cam share --from cross-agent-memory --id MEMORY_ID --to shared --confirm

# 默认只导出无正文元数据；正文必须显式开启
bun run cam export --profile cross-agent-memory --out ./exports/project.json
bun run cam export --profile cross-agent-memory --out ./exports/project-full.json --include-content

# 无 --confirm 时只分类、不写目标库；threads 始终忽略
bun run cam migrate-nowledge --input ./nowledge-export.json --profile cross-agent-memory
bun run cam migrate-nowledge --input ./nowledge-export.json --profile cross-agent-memory --confirm

# 盘点 Cursor 主对话；subagent 只计数，自动注入与敏感消息块被排除，报告不含原文
bun run cam audit-cursor --out ./exports/cursor-history-audit.json

# 备份校验与隔离恢复演练
bun run cam verify-export --input ./exports/project-full.json --restore-drill

# 完整运行时快照、状态与隔离恢复演练
bun run cam backup run --restore-drill --prune
bun run cam backup status

# pilot 与逐项验收
bun run cam pilot snapshot --profile cross-agent-memory
bun run cam probe-real-isolation --project-a cross-agent-memory --shared shared --out ./exports/real-isolation-probe.json
bun run cam acceptance --profile shared cross-agent-memory --real-isolation-probe ./exports/real-isolation-probe.json --out ./exports/acceptance.json
```

`audit-cursor` 是候选记忆的证据审计，不会自动写入 Memory。它只采用可信 `<user_query>`，或无法取得标签时的保守用户文本 fallback，并排除 Cursor 自动注入包装；报告为每条证据保留 project、conversation ID、来源和证据类型。推荐层级统一为 `shared | project | observation`：跨至少两个项目的稳定证据可推荐 shared，同一项目内至少两个会话的稳定证据可推荐 project，其余保留为 observation。报告同时输出 `status`、coverage 和错误摘要；缺失、损坏或读取不完整的输入会标记为 `partial` 并默认以非零状态退出，仅可用 `--allow-partial` 显式放行。

对 project profile 执行 `service stop` 默认不会停止 shared；只有显式传 `--include-shared` 才会一并停止。

## 验证

```bash
bun run check
```

测试不会修改真实 Vault。完整设计见 [v1 设计](docs/cross-agent-memory-v1-design.md)，Agent 行为约定见 [记忆使用约定](docs/agent-memory-instructions.md)，运维见 [故障排查](docs/troubleshooting.md)，本机实际状态与尚未满足的外部门槛见 [部署状态](docs/deployment-status-2026-08-05.md) 和 [验收矩阵](docs/acceptance-matrix.md)。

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

## Obsidian（机器记忆可独立工作，知识沉淀需配置）

Gateway 不会扫描整个 Vault，只访问 profile 的 Inbox 和 Curated allowlist。启用 Obsidian Local REST API 后，把 API key 存入 Keychain，并在启动 Agent 的环境中提供：

```bash
export CAM_OBSIDIAN_REST_URL="https://127.0.0.1:27124"
export CAM_OBSIDIAN_KEYCHAIN_ACCOUNT="obsidian-local-rest"
export CAM_OBSIDIAN_CA_CERT_PATH="$HOME/Library/Application Support/CrossAgentMemory/config/obsidian-local-rest-ca.pem"
```

Keychain account 的 service 固定为 `CrossAgentMemory`。只配置 Local REST 实际启用的 loopback URL；不要绑定公网地址。API 不可用时，Vestige 写入仍成功，spool 只保存 profile、memory ID、操作和重试元数据，后续调用会幂等补写。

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

# 备份校验与隔离恢复演练
bun run cam verify-export --input ./exports/project-full.json --restore-drill

# pilot 与逐项验收
bun run cam pilot snapshot --profile cross-agent-memory
bun run cam probe-real-isolation --project-a cross-agent-memory --shared shared --out ./exports/real-isolation-probe.json
bun run cam acceptance --profile shared cross-agent-memory --real-isolation-probe ./exports/real-isolation-probe.json --out ./exports/acceptance.json
```

对 project profile 执行 `service stop` 默认不会停止 shared；只有显式传 `--include-shared` 才会一并停止。

## 验证

```bash
bun run check
```

测试不会修改真实 Vault。完整设计见 [v1 设计](docs/cross-agent-memory-v1-design.md)，Agent 行为约定见 [记忆使用约定](docs/agent-memory-instructions.md)，运维见 [故障排查](docs/troubleshooting.md)，本机实际状态与尚未满足的外部门槛见 [部署状态](docs/deployment-status-2026-08-05.md) 和 [验收矩阵](docs/acceptance-matrix.md)。

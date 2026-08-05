# 运维与故障排查

以下命令均在仓库根目录执行。先运行：

```bash
bun run cam doctor --profile shared cross-agent-memory
bun run cam service status --profile shared
bun run cam service status --profile cross-agent-memory
```

`doctor` 的 `pass` 表示控制已验证，`warn` 表示可选增强未配置，`block` 表示当前 v1 场景不得启用。v1 仅支持非机密记忆；FileVault 与 Time Machine 检查只提供未来扩展参考，不影响 v1 验收。不要用 profile 参数绕过 confidential profile 的保护。

## 服务与端口

```bash
bun run cam service start --profile cross-agent-memory
bun run cam service repair --profile cross-agent-memory --include-shared
bun run cam service stop --profile cross-agent-memory
```

服务必须只监听 `127.0.0.1`/`::1`。project Gateway 会持有引用并按需启动 project Vestige；无引用约 20 分钟后自动退出。对 project 执行 stop 默认不停止 shared，只有 `--include-shared` 才包含 shared；有活动引用时需要先关闭客户端，不要轻率使用 `--force`。

shared 的正式常驻方式：

```bash
bun run cam service install-shared --profile shared
bun run cam service uninstall-shared --profile shared --confirm
```

LaunchAgent 位于 `~/Library/LaunchAgents/com.cross-agent-memory.shared.plist`，要求 `0600`，并以 `Umask=077` 启动。若 bootstrap 失败，先用 `plutil -lint` 检查 plist，再用 `launchctl print gui/$(id -u)/com.cross-agent-memory.shared` 查看是否已有残留任务；确认无残留后重新安装。不要把 token 写进 plist、命令行或日志。

运行状态、pid 和无正文审计日志在 `~/Library/Application Support/CrossAgentMemory/` 下；所有目录应为 `0700`，文件应为 `0600`。权限异常用 `service repair` 修复后重新跑 doctor。凭据使用 macOS Keychain，service 名为 `CrossAgentMemory`，Vestige account 由 profile 的 `tokenKeychainAccount` 指定。

## 客户端接入

```bash
bun run cam client install --kind cursor --profile cross-agent-memory --project-root "$PWD" --out .cursor/mcp.json
bun run cam client install --kind codex-cli --profile cross-agent-memory --project-root "$PWD" --out .codex/config.toml
bun run cam client install --kind codex-desktop --profile shared --out "$HOME/.codex/config.toml"
```

安装器只合并 `cross-agent-memory` 条目；存在冲突时拒绝覆盖，确认要替换该条目才使用 `--force`。配置不应包含 bearer token。客户端找不到工具时先重启客户端，再检查 `memory_status`、profile 的 `allowedAgents`、project root 与配置中的 source-agent 是否一致。

## Obsidian

Gateway 需要 loopback Local REST URL，以及存放在 Keychain 中的 API key：

```bash
security add-generic-password -U -s CrossAgentMemory -a obsidian-local-rest -w 'API_KEY'
export CAM_OBSIDIAN_REST_URL='https://127.0.0.1:27124'
export CAM_OBSIDIAN_KEYCHAIN_ACCOUNT='obsidian-local-rest'
export CAM_OBSIDIAN_CA_CERT_PATH="$HOME/Library/Application Support/CrossAgentMemory/config/obsidian-local-rest-ca.pem"
```

实际 URL、HTTP/HTTPS 和端口必须与插件设置一致。API 离线时 checkpoint 仍成功，重试队列只含 profile、memory ID、操作与退避元数据；下次 `memory_status` 等 Gateway 活动会尝试幂等重放。`obsidian_duplicate` 必须记为 pilot 严重事件。

本机若仍是 Obsidian 1.12.x，Local REST API 5.1.0 会因要求 Obsidian 1.13.1 及以上而无法启用。升级到兼容版本、启用插件、配置 API key 后，再跑 doctor 和一次真实 promote/replay 验证。不要降低插件版本来绕过安全或兼容门槛。

## 备份、恢复和迁移

```bash
bun run cam export --profile shared --out ./exports/shared.json --include-content
bun run cam verify-export --input ./exports/shared.json --restore-drill
```

导出默认不含正文；恢复所需备份必须显式 `--include-content`。每次导出都会生成 SHA-256 manifest。恢复演练只在隔离临时 SQLite 中验证，不覆盖正式库。导出文件和 manifest 应为 `0600`，正文备份按机密数据保护。

Nowledge 迁移先 dry-run，再人工选择 ID：

```bash
bun run cam migrate-nowledge --input ./exports/nowledge-full.zip --profile shared --dry-run
bun run cam migrate-nowledge --input ./exports/nowledge-full.zip --profile shared --confirm --select OLD_ID --mapping ./exports/nowledge-id-map.json
```

Threads 永不导入。映射文件不可覆盖，并记录源文件 SHA-256、旧/新 ID 与至少 30 天保留期限。需要回滚时：

```bash
bun run cam migrate-nowledge-rollback --mapping ./exports/nowledge-id-map.json --report ./exports/rollback.json --confirm
```

## Pilot 与正式验收

每天每个 profile 至少做一次最终快照；同一 UTC 日的最后一次快照决定当天 gate，之前失败观察仍永久保留为已修复证据。

```bash
bun run cam pilot snapshot --profile shared
bun run cam pilot snapshot --profile cross-agent-memory
bun run cam pilot status --profile shared
bun run cam pilot status --profile cross-agent-memory
```

使用 `pilot record` 记录 `recall_hit`、`recall_miss`、`incorrect_memory`、`false_rejection`、`obsidian_replay`、`obsidian_duplicate`、`unauthorized_read`、`secret_persistence`、`unrecoverable_data_corruption`、`availability_failure` 或 `correction`。严重指标必须为零。

```bash
bun run cam acceptance \
  --profile shared cross-agent-memory \
  --client-config .cursor/mcp.json .codex/config.toml "$HOME/.codex/config.toml" \
  --migration-map ./exports/nowledge-id-map-2026-08-05.json \
  --real-isolation-probe ./exports/real-isolation-probe-2026-08-05.json \
  --out ./exports/acceptance-$(date +%F).json
```

首次正式验收前，先用 `cam probe-real-isolation --project-a <project> --shared <shared> --out <path>` 生成原生 Vestige 证据。验收命令退出码 2 表示仍有 blocked/not-run gate，不代表自动化测试失败；检查 JSON 的逐项证据。

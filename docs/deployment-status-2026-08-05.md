# 本机部署状态（2026-08-05）

## 已部署

- Bun 1.3.13、Vestige MCP Server 2.3.0、Cursor 3.14.7。
- shared profile：端口 47841，允许 `codex-desktop`，由 `com.cross-agent-memory.shared` LaunchAgent 常驻。
- project profile `cross-agent-memory`：端口 47842，approved root 为本仓库，允许 `cursor`、`codex-cli`，并只读合并 shared recall。
- 三个客户端入口：仓库 `.cursor/mcp.json`、`.codex/config.toml` 和用户 `~/.codex/config.toml` 的 Desktop shared 条目。原有 Codex 配置被保留。
- Keychain 中保存 Vestige token；profile、配置、plist、运行数据和证据文件按私有权限写入。plist 和命令行不含 token。
- shared/project 实机 MCP 握手成功，精确暴露七个工具；project recall 成功读到 shared 的已迁移偏好。
- 原生 Vestige 临时 B 域探针已验证 project A 跨域读取被拒绝、B 自读、shared 可见、并发写入、重启持久化以及删除后双重校验；临时域和 Keychain 凭据已清理。证据为 `exports/real-isolation-probe-2026-08-05.json`。

## Nowledge 迁移与备份

- 原始完整导出：`exports/nowledge-full-2026-08-05.zip`
  - SHA-256：`26b73838d63ad8196e6875a84ca02b32fb0e3ff3cc16738041b9ea4265d8d72f`
  - 11 memories、245 threads、15549 messages；原文件至少保留 30 天，不自动删除。
- dry-run：10 条可导入、1 条人工复核；threads 全部排除。
- 经过逐条决定后只迁移旧 ID `40f638b1-df6a-4c71-a101-b56f35bf8436` 到 shared；旧/新 ID 记录在 `exports/nowledge-id-map-2026-08-05.json`。
- shared 正文备份：`exports/shared-backup-2026-08-05.json`
  - 1 条记录
  - SHA-256：`716dde369a1e9677d96b4c4cf551b002875ece49eae751addbd0fe391d1cdebf`
  - manifest 校验和隔离 SQLite restore drill 均通过。

所有 `exports/` 证据文件为 `0600`。迁移源、决策、映射和备份均保留，尚未执行 Nowledge 源删除或迁移回滚。

## Obsidian

- Vault：`__OBSIDIAN_VAULT__`
- 已创建 managed Inbox/Curated 目录，并把 `obsidian-local-rest-api` 加入 community plugin 列表；现有 `remotely-save` 配置保留。
- Local REST API 5.1.0 的官方发布资产已下载并核对哈希。
- 当前 Obsidian 1.12.4 低于该插件要求的 1.13.1，且尚未配置 Local REST API key，因此 REST 健康检查、真实 promote/replay 和幂等去重验收仍被阻塞。
- 未修改 Vault 中已有的 dirty `context-infrastructure` 子仓库。

## 安全与 pilot

- Vestige 只监听 loopback；runtime 私有权限、SQLite 完整性、模型缓存内部 symlink 与逃逸/悬空 symlink 检查均通过。
- FileVault 当前关闭，未检测到 Time Machine 目标。因此只允许 non-confidential pilot，不能启用 confidential profile。
- shared 和 project pilot 均始于 `2026-08-04T17:20:00Z`，目标结束于 `2026-08-18T17:20:00Z`：当前 1/14 天、2 次观察、同日最终快照安全、1 次早期异常已修复、0 严重事件。
- 完整自动化结果：61 tests、0 fail；正式验收汇总：10 PASS、0 FAIL、5 BLOCKED。详见 [验收矩阵](acceptance-matrix.md) 和私有机器报告 `exports/acceptance-2026-08-05.json`。

## 尚需外部动作

1. 升级 Obsidian 到兼容 Local REST API 5.1.0 的版本，启用插件，生成并写入 Keychain API key，然后完成真实 promote、离线 spool、恢复重放和去重验证。
2. 如需处理机密内容，先启用 FileVault，并配置能由 doctor 验证的 Time Machine 备份与恢复演练。
3. 到目标日期前每天分别记录 shared/project 最终快照和实际质量事件；14 天连续证据完成后重新生成 acceptance 报告。

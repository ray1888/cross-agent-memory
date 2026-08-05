# 本机部署状态（2026-08-05）

## 已部署

- Bun 1.3.13、Vestige MCP Server 2.3.0、Cursor 3.14.7。
- shared profile：端口 47841，允许 `codex-desktop`，由 `com.cross-agent-memory.shared` LaunchAgent 常驻。
- project profile `cross-agent-memory`：端口 47842，approved root 为本仓库，允许 `cursor`、`codex-cli`，并只读合并 shared recall。
- 三个客户端入口：仓库 `.cursor/mcp.json`、`.codex/config.toml` 和用户 `~/.codex/config.toml` 的 Desktop shared 条目。原有 Codex 配置被保留。
- 记忆使用规则已接入 Codex 用户级 `~/.codex/AGENTS.md` 和 Cursor 项目级 always-on rule：新实质任务先有界 recall，实际采用后提交 helpful/unhelpful/incorrect 反馈，结束时仅保存少量稳定结论；新任务或重载后生效。
- Keychain 中保存 Vestige token；profile、配置、plist、运行数据和证据文件按私有权限写入。plist 和命令行不含 token。
- shared/project 实机 MCP 握手成功，精确暴露七个工具；project recall 成功读到 shared 的已迁移偏好。
- 原生 Vestige 临时 B 域探针已验证 project A 跨域读取被拒绝、B 自读、shared 可见、并发写入、重启持久化以及删除后双重校验；临时域和 Keychain 凭据已清理。证据为 `exports/real-isolation-probe-2026-08-05.json`。
- Cursor 历史审计已升级为 v2：可信用户原文与自动注入边界、跨项目会话复合键、完整 scanner、动态 `shared | project | observation` 分层及 partial/failure 契约均已实现；不完整报告默认非零退出，可用 `--allow-partial` 显式放行。

## Nowledge 迁移与备份

- 原始完整导出：`exports/nowledge-full-2026-08-05.zip`
  - SHA-256：`26b73838d63ad8196e6875a84ca02b32fb0e3ff3cc16738041b9ea4265d8d72f`
  - 11 memories、245 threads、15549 messages；原文件至少保留 30 天，不自动删除。
- dry-run：10 条可导入、1 条人工复核；threads 全部排除。
- 经过逐条决定后只迁移旧 ID `40f638b1-df6a-4c71-a101-b56f35bf8436` 到 shared；旧/新 ID 记录在 `exports/nowledge-id-map-2026-08-05.json`。
- 已读取 Codex Desktop 的近期和已归档任务，并从 Codex/Nowledge 历史中去重蒸馏 13 条稳定记忆（12 条偏好、1 条长期主题事实）；完整对话和一次性状态未导入。详见 [历史记忆蒸馏记录](history-memory-review-2026-08-05.md)。
- shared 正文备份：`exports/shared-backup-2026-08-05.json`
  - 1 条记录
  - SHA-256：`716dde369a1e9677d96b4c4cf551b002875ece49eae751addbd0fe391d1cdebf`
  - manifest 校验和隔离 SQLite restore drill 均通过。

所有 `exports/` 证据文件为 `0600`。迁移源、决策、映射和备份均保留，尚未执行 Nowledge 源删除或迁移回滚。

## Obsidian

- Vault：`__OBSIDIAN_VAULT__`
- 已创建 managed Inbox/Curated 目录，并把 `obsidian-local-rest-api` 加入 community plugin 列表；现有 `remotely-save` 配置保留。
- Obsidian 已升级到 1.13.4；Local REST API 5.1.0 已启用并通过 loopback、Keychain 鉴权、错误鉴权拒绝和 HTTP 200 健康检查。
- 未修改 Vault 中已有的 dirty `context-infrastructure` 子仓库。

## 安全与 pilot

- Vestige 只监听 loopback；runtime 私有权限、SQLite 完整性、模型缓存内部 symlink 与逃逸/悬空 symlink 检查均通过。
- v1 正式范围仅支持非机密记忆。FileVault 整盘加密与 Time Machine 已移出当前验收门槛，作为未来机密数据扩展时的可选强化项；现有 confidential profile 启动保护仍保留以防误用。
- shared 和 project pilot 均始于 `2026-08-04T17:20:00Z`，目标结束于 `2026-08-18T17:20:00Z`：当前 2/14 天，当日最终快照安全，空闲退出产生的观察已通过启动后补采修复，0 严重事件。
- 完整自动化结果：71 tests、0 fail；正式验收汇总：12 PASS、0 FAIL、2 BLOCKED。详见 [验收矩阵](acceptance-matrix.md) 和私有机器报告 `exports/acceptance-2026-08-05.json`。

## Cursor 历史审计 v2

- 私有证据：`exports/cursor-history-audit-2026-08-05-v2.json`，格式 `cross-agent-memory-cursor-audit-v2`，状态 `complete`。
- 覆盖 275 个 JSONL：166 个主对话、109 个 subagent transcript、37 个项目；共解析 16973 条记录，失败文件与畸形记录均为 0。
- 自动注入包装排除 14 个消息块；完整安全扫描排除 11 个对话中的 12 个敏感消息块。报告不包含消息原文。
- v2 复核取代旧 v1 主题计数；复核期间未依据旧报告或新差分新增、修改 memory。

## 尚需外部动作

1. 到目标日期前每天分别记录 shared/project 最终快照和实际质量事件；14 天连续证据完成后重新生成 acceptance 报告。
2. 最终验收和 30 天回退窗口满足后，再决定是否从主客户端配置移除 Nowledge。

FileVault 与 Time Machine 延期到未来需要支持机密数据时再评估，不阻塞 v1。

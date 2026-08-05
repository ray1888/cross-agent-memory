# v1 验收矩阵

- 证据日期：2026-08-05
- 机器报告：`exports/acceptance-2026-08-05.json`
- 原生隔离探针：`exports/real-isolation-probe-2026-08-05.json`
- 状态语义：PASS 为控制已验证；BLOCKED 为代码已具备但外部前置条件或时间窗未完成；FAIL 才表示实现或验证失败。

| 控制 | 设计要求 | 自动证据 | 当前状态 |
| --- | --- | --- | --- |
| REPO-1 | 可构建、可测试、依赖固定 | TypeScript typecheck；61 tests / 0 fail | PASS |
| ISOLATION-1 | shared/project 物理隔离；项目只写本域 | 原生 Vestige 临时 B 域实测跨域拒绝、shared 可见、并发写、重启持久化与清理 | PASS |
| MCP-1 | 只暴露七个受控 MCP 工具 | SDK 实机握手与精确工具名集合 | PASS |
| RECALL-1 | 有界、project-first、去重 recall；正文仅由 get 返回 | 命名集成验收覆盖有界、去重和只读知识合并 | PASS |
| CONSISTENCY-1 | 纠正、替代、晋升、彻底遗忘和离线补写 | 单元/集成测试；删除双重验证；无正文 spool | PASS |
| SECURITY-1 | loopback、Keychain、权限、敏感拒绝、无正文审计 | doctor 与安全测试；runtime 0700/0600；模型缓存 symlink 边界 | PASS |
| LIFECYCLE-1 | project 零引用 20 分钟停服；shared/活跃服务保留 | 精确边界生命周期验收 | PASS |
| CLIENT-1 | Cursor/Codex CLI 项目域、Desktop shared 接入 | 三个已合并配置；无 token；MCP 实机 smoke | PASS |
| MIGRATE-1 | Nowledge 选择性迁移、线程排除、映射和回退窗 | 11 memories/245 threads dry-run；人工选择 1 条；映射与源 SHA | PASS |
| BACKUP-1 | 正文备份、校验和、隔离恢复演练 | shared 导出、SHA-256 manifest、restore drill | PASS |
| MACHINE-1 | 目标机依赖、服务及外部接口可用 | Bun/Vestige/Cursor/服务通过；Obsidian REST 未就绪 | BLOCKED |
| CONFIDENTIAL-1 | 机密场景要求磁盘加密及可验证备份 | FileVault 关闭，未发现 Time Machine 目标 | BLOCKED |
| OBSIDIAN-1 | Local REST、allowlist、离线重放与幂等实机验证 | 插件文件已校验安装；当前 Obsidian 版本不兼容且未配 API key | BLOCKED |
| PILOT-shared | 连续 14 天安全快照且无严重事件 | 1/14 天，2 次观察，最终日快照安全，0 严重事件 | BLOCKED |
| PILOT-project | 连续 14 天安全快照且无严重事件 | 1/14 天，2 次观察，最终日快照安全，0 严重事件 | BLOCKED |

当前总计为 10 PASS、0 FAIL、5 BLOCKED。实现级检查和真实物理隔离探针已经通过；正式 v1 验收不能在 Obsidian REST、机密机器门槛和 14 天观察结束前宣称完成。

14 天 pilot 从 `2026-08-04T17:20:00Z` 开始，目标结束时间为 `2026-08-18T17:20:00Z`（Asia/Shanghai 为 2026-08-19 01:20）。通过还要求 14 个连续 UTC 日期的最终快照全部满足：服务在线、只监听 loopback、SQLite 完整、runtime 与模型缓存权限合规、严重事件为零。

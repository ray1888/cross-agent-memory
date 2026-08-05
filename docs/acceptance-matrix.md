# v1 验收矩阵

- 证据日期：2026-08-05
- 机器报告：`exports/acceptance-2026-08-05.json`
- 原生隔离探针：`exports/real-isolation-probe-2026-08-05.json`
- 状态语义：PASS 为控制已验证；BLOCKED 为代码已具备但外部前置条件或时间窗未完成；FAIL 才表示实现或验证失败。

| 控制 | 设计要求 | 自动证据 | 当前状态 |
| --- | --- | --- | --- |
| REPO-1 | 可构建、可测试、依赖固定 | TypeScript typecheck；63 tests / 0 fail | PASS |
| ISOLATION-1 | shared/project 物理隔离；项目只写本域 | 原生 Vestige 临时 B 域实测跨域拒绝、shared 可见、并发写、重启持久化与清理 | PASS |
| MCP-1 | 只暴露七个受控 MCP 工具 | SDK 实机握手与精确工具名集合 | PASS |
| RECALL-1 | 有界、project-first、去重 recall；正文仅由 get 返回 | 命名集成验收覆盖有界、去重和只读知识合并 | PASS |
| CONSISTENCY-1 | 纠正、替代、晋升、彻底遗忘和离线补写 | 单元/集成测试；删除双重验证；无正文 spool | PASS |
| SECURITY-1 | loopback、Keychain、权限、敏感拒绝、无正文审计 | doctor 与安全测试；runtime 0700/0600；模型缓存 symlink 边界 | PASS |
| LIFECYCLE-1 | project 零引用 20 分钟停服；shared/活跃服务保留 | 精确边界生命周期验收 | PASS |
| CLIENT-1 | Cursor/Codex CLI 项目域、Desktop shared 接入 | 三个已合并配置；无 token；MCP 实机 smoke | PASS |
| MIGRATE-1 | Nowledge 选择性迁移、线程排除、映射和回退窗 | 11 memories/245 threads dry-run；人工选择 1 条；映射与源 SHA | PASS |
| BACKUP-1 | 正文备份、校验和、隔离恢复演练 | shared 导出、SHA-256 manifest、restore drill | PASS |
| MACHINE-1 | 目标机依赖、服务及外部接口可用 | Bun/Vestige/Cursor/服务及 Obsidian REST 通过 | PASS |
| OBSIDIAN-1 | Local REST、allowlist、离线重放与幂等实机验证 | Obsidian 1.13.4、loopback、Keychain 鉴权及错误鉴权拒绝均通过 | PASS |
| PILOT-shared | 连续 14 天安全快照且无严重事件 | 2/14 天，3 次观察，最终日快照安全，0 严重事件 | BLOCKED |
| PILOT-project | 连续 14 天安全快照且无严重事件 | 2/14 天，4 次观察，最终日快照安全，0 严重事件 | BLOCKED |

当前总计为 12 PASS、0 FAIL、2 BLOCKED。v1 正式范围明确为非机密记忆，FileVault 与 Time Machine 已移出验收门槛并延期到未来的机密数据扩展；当前只剩 shared/project 的 14 天观察窗尚未完成。

14 天 pilot 从 `2026-08-04T17:20:00Z` 开始，目标结束时间为 `2026-08-18T17:20:00Z`（Asia/Shanghai 为 2026-08-19 01:20）。通过还要求 14 个连续 UTC 日期的最终快照全部满足：服务在线、只监听 loopback、SQLite 完整、runtime 与模型缓存权限合规、严重事件为零。

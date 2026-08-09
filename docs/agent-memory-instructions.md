# Agent 记忆使用约定

这份约定供接入 Cross-Agent Memory 的 Codex、Cursor 和其他 MCP Agent 使用。目标是让记忆保持少量、稳定、可追溯，而不是把会话复制进数据库。

## 每个任务的默认流程

1. 任务开始时，用 `memory_recall` 查询当前目标、关键约束和相关决策。默认 `limit=5`、`detail=summary`；不要为了“以防万一”扩大到 10 条。
2. 先根据 recall 摘要筛选。只有确实需要证据、替代关系或完整字段时，才对选中的 ID 调用 `memory_get`。
3. 工作中发现记忆有误时，立即调用 `memory_feedback`：
   - 有帮助：`helpful`
   - 无帮助但并非事实错误：`unhelpful`
   - 内容错误：`incorrect`，并同时给出完整 replacement。旧条目会被 supersede，而不是静默覆盖。
4. 在形成可复用结论时，或任务结束前，用 `memory_checkpoint` 保存少量结构化结论。每次最多 10 条，通常 1–3 条即可。
5. 本地 Gateway profile 可用 `memory_promote` 把高价值条目变为人工可整理知识。Hosted Hub 不暴露该工具；当 checkpoint 返回 `publish_recommended: true` 时，机器记忆已经保存，但仍需在个人电脑运行 `cam obsidian publish --profile <profile> <id...>` 才会写入 Vault。
6. 只有用户明确要求永久删除时才调用 `memory_forget`，并传入 `confirm=true`。删除只允许发生在当前可写域；人工 Curated 文档中的引用可能仍需人工清理。

## 什么可以 checkpoint

每条记忆必须包含：

- `kind`：`decision`、`preference`、`fact`、`pitfall`、`todo` 或 `correction`
- `statement`：独立可读、8–1200 字符的提炼结论
- `confidence`：`low`、`medium` 或 `high`
- `stability`：`transient` 或 `stable`
- `evidence`：可选，最多 500 字符，只写简短来源说明，不复制原文

适合保存的是长期偏好、已确认架构决策、反复出现的坑、稳定事实和明确纠正。临时调试状态、一次性命令输出、尚未验证的猜测和很快失效的待办通常不应保存。

禁止保存完整对话、完整工具输出、源文件正文、终端日志、凭据、token、私钥、密码、个人敏感信息或其他受保护内容。不要把敏感原文改写几处后保存；不确定时就不写。

## 域与写入规则

- project Gateway 读取当前 project 与 shared，写入只进入当前 project。
- Codex Desktop v1 只接 shared。
- Agent 不得通过参数选择任意 profile，也不得把 project 条目自动复制到 shared。
- 跨域分享只能由管理员先运行 `cam share` 预览，再用 `--confirm` 创建新的 shared 副本。副本带来源 profile 和旧 ID。
- 从 shared recall 到的条目对 project 是只读的；反馈、纠正、晋升和遗忘必须作用于当前可写域中的条目。

## Obsidian 的边界

本地 Gateway 只写 profile 配置的 Inbox，只读配置的 Curated allowlist；不会扫描整个 Vault。自动晋升只适用于 `stable + high confidence` 的 decision、preference、correction，其他内容需显式 `memory_promote`。

Hosted Hub 模式下，Hub 是机器记忆真源，个人电脑上的 `cam obsidian` 按精确 ID 读取并把 Markdown 原子写入配置的 `Agent Memory/Inbox/<profile>`。PAT 只从指定环境变量读取，投影配置不保存 token。这个路径不依赖 Obsidian MCP、插件、Local REST API 或官方 CLI，因此 Windows 和 macOS 使用同一套命令；Obsidian 甚至不必在写入时运行。当前不做后台全量同步或双向同步，Hub 删除/纠正也不会自动清理旧的本地笔记。

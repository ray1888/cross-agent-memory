# Cross-Agent Memory v1 设计与实施计划

- 状态：Phase 0–5 与 Phase 8 已完成；Obsidian REST 与非机密本机接入已通过，Phase 6–7 仅剩 14 天 Pilot 时间门槛及其后的 Nowledge 主入口退出
- 日期：2026-08-05
- 工作目录：`__REPO_ROOT__`
- 核心方案：Vestige + Obsidian + 本地策略网关
- 实施证据：[本机部署状态](deployment-status-2026-08-05.md) · [验收矩阵](acceptance-matrix.md) · [运维手册](troubleshooting.md)

## 1. 背景与结论

目标是在一台以桌面端为主的 Mac 上，为 Codex、Cursor 等多个 Agent 提供免费、本地优先、可跨工具使用的长期记忆，同时允许重要内容沉淀进 Obsidian。

v1 采用以下组合：

1. **Vestige**：机器可检索的本地记忆层，负责语义检索、写入和遗忘。
2. **Obsidian**：人可阅读、可编辑、可长期维护的知识层。
3. **Cross-Agent Memory Gateway**：本项目实现的轻量本地策略网关，统一向 Agent 暴露 MCP 工具，并负责隔离、安全过滤、晋升、纠错和运行管理。

不直接把 AgentRecall-X、Nowledge Mem 或 Obsidian 单独作为最终方案：

| 方案 | v1 定位 | 原因 |
| --- | --- | --- |
| Vestige | 核心记忆引擎 | 本地、轻量、具备语义检索和 MCP 能力，适合桌面单机运行 |
| Obsidian | 长期知识库 | 内容透明、可人工整理，适合沉淀高价值知识 |
| AgentRecall-X | 参考设计 | 借鉴纠错账本、回顾和记忆治理思路，不作为 v1 运行时 |
| Nowledge Mem | 迁移来源 | 免费额度和产品依赖不符合长期目标；保留回退窗口后退出主工作流 |
| Obsidian 单独使用 | 不采用 | 缺少统一的跨 Agent 记忆协议、语义记忆生命周期和隔离策略 |

本文所称 “Vestige” 对应前期讨论中的 “Withage”。

> 说明：当前没有在目标目录、Nowledge 记忆或历史线程中找到 Luna 的原始设计文档。因此本文评审和改进的是已经讨论清楚的 “Vestige + Obsidian” 方向，并不声称逐条复现 Luna 的原文。

## 2. 设计目标

### 2.1 必须实现

- Cursor 与 Codex CLI 可在同一项目域中共享记忆。
- 不同项目域的机密记忆物理隔离，不能通过查询参数跨域读取。
- 项目 Agent 可读取共享记忆和当前项目记忆，但只能写入当前项目。
- Codex Desktop v1 只接入共享域。
- 记忆服务、Embedding 和数据库均可在首次模型下载后离线运行。
- Obsidian 关闭时不影响记忆写入，恢复后可幂等补写。
- 只保存结构化、提炼后的记忆，不自动保存完整对话、工具输出或文件内容。
- 支持纠错、替代、晋升和彻底遗忘。
- 可从 Nowledge Mem 选择性迁移已有记忆，并保留可回退数据。
- 日常使用免费，不依赖付费云服务。

### 2.2 v1 不做

- 不做多设备同步。
- 不做多人共享或远程服务器。
- 不引入 Ollama 或额外本地大模型。
- 不自动摄取完整聊天记录、终端输出、代码仓库或整个 Obsidian Vault。
- 不做 Vestige 与 Obsidian 的双向同步。
- 不开发 Vestige 的 SQLCipher 自定义分支。
- 不引入 Atomic；其职责在当前系统中尚不清晰，待 v1 运行数据证明需求后再评估。
- 不依赖 Agent hooks 保证一致性；hooks 仅作为体验增强。

## 3. 总体架构

```mermaid
flowchart LR
    CD["Codex Desktop"] -->|"stdio MCP · shared profile"| GW["Cross-Agent Memory Gateway"]
    CC["Codex CLI"] -->|"stdio MCP · project profile"| GW
    CU["Cursor"] -->|"stdio MCP · project profile"| GW

    GW -->|"Streamable HTTP · loopback"| VS["Vestige · shared service"]
    GW -->|"Streamable HTTP · loopback"| VP["Vestige · project service"]
    GW -->|"scoped Local REST · loopback"| OB["Obsidian Vault"]

    VS --> DS[("shared SQLite")]
    VP --> DP[("project SQLite")]
    GW --> KC["macOS Keychain"]
    GW --> SP["content-free retry spool"]
```

### 3.1 组件职责

#### Cross-Agent Memory Gateway

- 使用 TypeScript + Bun 实现。
- 每个 Agent 以 `stdio` MCP 方式启动一个轻量网关进程。
- 根据启动时绑定的 profile 决定可读范围、可写范围、项目根目录和 Obsidian 路径。
- 对外只暴露受控的记忆工具，不透传 Vestige 或 Obsidian 的任意工具。
- 完成输入校验、敏感信息扫描、结果裁剪、跨库合并、晋升、纠错和删除编排。
- 不提供公开的 `domain`、数据库路径、Vault 路径或任意文件路径参数。

#### Vestige

- 使用官方 ARM64 预编译版，目标版本 `v2.3.0`。
- 每个安全域使用独立数据库和独立服务进程。
- shared 服务常驻；project 服务按需启动，空闲 20 分钟后停止。
- 同一个数据库只允许一个受管理的 Vestige 服务实例，避免多写者竞争。
- 关闭 `VESTIGE_TRACE` 和 Dashboard。

#### Obsidian

- 使用现有 Vault：`__OBSIDIAN_VAULT__`。
- 使用 Local REST API 插件 `5.1.0`。
- Gateway 通过受限的 Local REST 发布器直接接入，避免向 Agent 暴露通用 Obsidian MCP 文件操作。
- Gateway 只能向受管 Inbox 写入；Curated 和明确 allowlist 的现有目录只读。
- 不触碰现有 dirty 仓库：`__OBSIDIAN_VAULT__/context-infrastructure`。

### 3.2 为什么增加策略网关

直接让每个 Agent 同时连接 Vestige 和 Obsidian，会把权限、路径、删除语义和写入规则分散到每个客户端配置中。策略网关将这些规则集中到一个可测试的边界，并确保 Agent 无法通过自选参数切换项目域。

## 4. 安全域与 Profile

### 4.1 域模型

v1 有两类域：

| Profile 类型 | 可读 | 可写 | 默认客户端 |
| --- | --- | --- | --- |
| `shared` | shared | shared | Codex Desktop，也可供明确批准的项目使用 |
| `project` | shared + 当前 project | 当前 project | Cursor、Codex CLI |

每个机密项目拥有独立 Vestige SQLite 数据库。共享域和项目域不是同一数据库中的逻辑标签，而是物理分离的存储。

### 4.2 Profile 绑定

每个 project profile 至少包含：

- 不可变 profile ID。
- 一个或多个批准的项目根目录。
- 当前项目的 Vestige 服务配置。
- shared Vestige 服务的只读访问配置。
- 受管 Obsidian Inbox 路径。
- Obsidian 只读目录 allowlist。
- 是否允许云端 Agent 处理该域的声明。

Gateway 启动时解析当前工作目录的真实路径，并确认它位于批准的项目根目录中。路径不匹配时拒绝启动项目 profile。

这可以防止普通配置错误，但不是对云模型身份的密码学认证。机密内容是否可发送给某个 Agent，仍需由 profile allowlist 和用户选择共同控制。

### 4.3 跨域分享

Agent MCP 工具不提供跨域复制能力。需要把项目记忆分享至 shared 时，只能运行本地管理命令：

```text
cam share --from <project-profile> --id <memory-id> --to shared
```

命令必须展示即将复制的提炼内容、目标域和敏感信息扫描结果，并要求用户明确确认。分享产生新的 shared memory ID，同时记录来源 ID；不是移动原记录。

## 5. 对 Agent 暴露的 MCP 接口

### 5.1 工具列表

| 工具 | 用途 |
| --- | --- |
| `memory_recall(query, limit?, detail?)` | 从当前 profile 可读范围内检索记忆 |
| `memory_get(ids)` | 获取用户或上一步明确选择的记忆详情 |
| `memory_checkpoint(items)` | 保存一组结构化记忆 |
| `memory_promote(ids)` | 将指定记忆晋升到 Obsidian Inbox |
| `memory_feedback(id, verdict, replacement?)` | 标记有用、无用或错误，并可建立替代记忆 |
| `memory_forget(ids, confirm)` | 从受管系统中彻底删除记忆 |
| `memory_status()` | 返回 profile、服务健康和待补写数量，不返回敏感内容 |

所有工具的 profile 都来自进程启动配置，调用方不能覆盖。

### 5.2 记忆输入模型

```ts
type MemoryItem = {
  kind: "decision" | "preference" | "fact" | "pitfall" | "todo" | "correction";
  statement: string;
  confidence: "low" | "medium" | "high";
  stability: "transient" | "stable";
  evidence?: string;
  replaces_id?: string;
};
```

约束：

- `statement` 必须是一条可独立理解的结论，而不是一段聊天摘要。
- `evidence` 只能是简短依据，不能粘贴完整日志、文件或对话。
- 单次 checkpoint 设定项目级数量和字符上限，超限时拒绝，不静默截断。
- Gateway 生成最终 ID、时间、来源 Agent、profile 和生命周期元数据。
- `replaces_id` 必须在当前可写域内存在，不能替代 shared 或其他项目中的记录。

### 5.3 检索规则

- 默认 `limit = 5`，返回 brief/summary；只有 `memory_get` 才返回完整受管内容。
- project profile 分别查询 project 和 shared 服务，再在 Gateway 中合并、去重和裁剪。
- 默认隐藏已被 correction 替代或已删除的记忆。
- 同等相关度下优先当前项目域，避免通用记忆淹没项目上下文。
- 最大 limit 由 Gateway 固定限制，Agent 不能一次拉取整个数据库。
- 返回内容在出站前再次执行敏感信息扫描。

### 5.4 纠错规则

`memory_feedback(..., verdict="incorrect", replacement=...)` 的处理顺序：

1. 校验原记忆属于当前可写域。
2. 新建 `correction` 或指定类型的替代记忆。
3. 在新记录中保存 `replaces_id`。
4. 把旧记录标记为 superseded，默认检索不再返回。
5. 若旧记录已晋升到 Obsidian，更新其受管 Inbox note 的状态，并为替代记录生成新 note。

纠错保留历史链；彻底删除则使用 `memory_forget`。

## 6. 记忆采集策略

### 6.1 保存什么

- 已确认的架构或产品决策。
- 稳定的个人偏好和工作习惯。
- 经验证、未来很可能复用的事实。
- 反复踩坑的原因和规避方式。
- 跨会话仍有效的待办。
- 对错误记忆的明确纠正。

### 6.2 不保存什么

- 完整聊天记录。
- 原始终端或工具输出。
- 整个文件、代码 diff 或网页正文。
- 密码、token、cookie、私钥、恢复码、`.env` 内容。
- 短期思考过程、未经验证的猜测和一次性状态。
- 可以从 Git、文档或构建产物可靠重建的大段信息。

### 6.3 Agent 工作节奏

1. 开始任务时，根据当前目标调用一次 `memory_recall`。
2. 出现会影响后续工作的关键决策时，可 checkpoint。
3. 任务结束前，再 checkpoint 本次真正稳定、可复用的少量结论。

Agent hooks 可以提醒上述动作，但不作为正确性的唯一保障；系统即使没有 hooks 也应完整可用。

## 7. Obsidian 知识沉淀

### 7.1 目录约定

```text
Agent Memory/
├── Inbox/
│   ├── shared/
│   │   └── <memory-id>.md
│   └── <project-profile>/
│       └── <memory-id>.md
└── Curated/
    ├── shared/
    └── <project-profile>/
```

- Gateway 只管理 `Inbox` 下以 memory ID 命名的文件。
- 用户可把内容人工整理进 `Curated`；这些文件不再由 Gateway 覆盖或自动删除。
- 其他已有知识目录只有被加入 profile allowlist 后，才能作为只读知识源。
- v1 不扫描整个 Vault。

### 7.2 自动晋升规则

以下记忆在 `stability = stable` 且 `confidence = high` 时自动写入 Inbox：

- `decision`
- `preference`
- `correction`

以下类型默认只保留在 Vestige，除非用户或 Agent 明确调用 `memory_promote`：

- `fact`
- `pitfall`
- `todo`

### 7.3 Inbox note 格式

```markdown
---
cam_id: <memory-id>
profile: <profile-id>
kind: decision
confidence: high
stability: stable
status: active
created_at: <ISO-8601>
updated_at: <ISO-8601>
source_agent: <agent-name>
---

<statement>

## Evidence

<optional short evidence>
```

frontmatter 由 Gateway 管理。正文只包含提炼后的 statement 和可选短 evidence。

### 7.4 Obsidian 离线行为

Vestige 是写入真源，Obsidian 是耐久知识草稿层。因此：

1. Obsidian 或 Local REST API 不可用时，`memory_checkpoint` 仍可成功。
2. Gateway 只把 `profile + memory ID + operation + retry metadata` 写入 spool，不缓存正文。
3. 恢复连接后，根据 memory ID 从 Vestige 重新读取内容。
4. 以 `<memory-id>.md` 幂等 upsert，成功后删除 spool 指针。
5. 如果源记忆已不存在，则取消该补写并记录不含内容的审计事件。

Vestige 删除失败和 Obsidian 删除失败必须分别报告，不能把部分成功伪装成完整成功。

## 8. 本地运行与目录布局

### 8.1 源码仓库规划

```text
cross-agent-memory/
├── README.md
├── docs/
│   └── cross-agent-memory-v1-design.md
├── src/
│   ├── gateway/
│   ├── policy/
│   ├── vestige/
│   ├── obsidian/
│   ├── runtime/
│   └── cli/
├── config/
│   └── profile.schema.json
├── templates/
│   ├── cursor-mcp.json
│   └── codex-config.toml
├── scripts/
├── tests/
│   ├── unit/
│   ├── integration/
│   └── acceptance/
├── package.json
└── bun.lock
```

源码、配置 schema、安装脚本和模板放在仓库中；运行数据不进入 Git。

### 8.2 运行数据规划

```text
~/Library/Application Support/CrossAgentMemory/
├── bin/
│   └── vestige
├── config/
│   └── profiles/
├── domains/
│   ├── shared/
│   └── projects/
│       └── <profile-id>/
├── run/
│   ├── locks/
│   └── pids/
├── spool/
└── logs/
```

- 目录权限默认 `0700`，文件默认 `0600`。
- Embedding 模型放入 macOS 用户 Cache 目录，不与源代码或数据库混放。
- bearer token、Obsidian API key 等秘密存入 macOS Keychain，不写 profile 文件。
- 日志只记录时间、profile ID、operation、memory ID、数量、耗时和结果码，不记录 statement、query、evidence 或检索正文。

### 8.3 服务生命周期

- shared Vestige 由 `launchd` 以用户服务方式常驻，仅监听 loopback。
- project Vestige 由 Gateway 按需拉起；20 分钟无活跃连接后停止。
- 每个 domain 使用独占 lock，启动前先做健康检查，防止同库重复进程。
- Gateway 退出不强制关闭仍被其他客户端使用的 project 服务。
- 管理器维护引用计数和最后活动时间；异常退出后可通过健康检查与 PID 校验恢复。

## 9. 安全设计

### 9.1 网络与认证

- 所有 HTTP 服务只绑定 `127.0.0.1` 或 `::1`，禁止 `0.0.0.0`。
- Gateway 与每个 Vestige 服务使用独立 bearer token。
- Obsidian Local REST API key 从 Keychain 读取。
- MCP 客户端主要通过 stdio 与 Gateway 通信，不开放统一公网端口。
- `doctor` 必须检查 bind address、token 来源、目录权限和服务版本。

### 9.2 敏感信息防护

写入前和返回给 Agent 前都进行扫描。硬拒绝至少包括：

- PEM 私钥和常见私钥头。
- 明确的 API key、access token、session cookie、密码和恢复码格式。
- `.env`、credential 文件、SSH key、云服务凭据等来源标记。
- 原始工具输出、完整对话和超长文件片段。

高熵检测只作为辅助信号，避免把普通技术文本全部误判。被拒绝的内容不得进入数据库、日志、spool 或 Obsidian。

### 9.3 非机密范围与未来强化

v1 只保存可重建、非唯一、非高度敏感的数据，不提供机密数据存储能力。FileVault 整盘加密和 Time Machine 不属于 v1 的交付或验收门槛，延期到未来确有机密数据需求时再单独评审。

Vestige 官方版本使用普通 SQLite。v1 接受该事实，通过敏感信息拒绝、最小化保存、私有文件权限和 loopback 隔离控制风险，不维护自定义 SQLCipher fork。现有 confidential profile 的启动保护作为防误用护栏保留，但不代表 v1 支持 confidential 场景。

### 9.4 遗忘语义

`memory_forget(ids, confirm=true)` 必须：

1. 从 Vestige 的关键词和向量索引中删除记录。
2. 删除 Gateway 管理的对应 Inbox note。
3. 删除对应 spool 指针。
4. 清除或失效相关缓存。
5. 返回各存储层的删除结果。

如果用户已经把内容复制或整理进 Curated/其他手工笔记，Gateway 只报告可能残留的引用，不静默删除用户维护的文件。

## 10. Agent 接入方式

### 10.1 Cursor

在项目根目录使用 `.cursor/mcp.json`，命令固定启动本项目 Gateway，并传入对应 project profile。profile 中的项目根目录必须与当前仓库匹配。

### 10.2 Codex CLI

在项目根目录使用 `.codex/config.toml` 注册 Gateway，同样绑定 project profile。Cursor 和 Codex CLI 指向同一 profile，因此可以跨工具共享该项目的记忆。

### 10.3 Codex Desktop

v1 只配置 shared profile，不授予机密项目数据库权限。原因是当前 Codex Desktop 对项目级 MCP 配置的可靠性仍存在已知问题；在相关行为被实测稳定前，不把它作为项目域的安全边界。

### 10.4 推荐的 Agent 指令

客户端提示词只规定行为，不携带安全策略：

- 任务开始时回忆与目标直接相关的最多 5 条记忆。
- 只保存稳定、明确、未来可复用的结论。
- 不保存秘密、原始输出或完整对话。
- 发现旧记忆错误时使用 feedback/correction，而不是同时保留冲突结论。
- 项目完成前做一次少量 checkpoint。

## 11. 管理 CLI

计划提供统一命令 `cam`：

| 命令 | 作用 |
| --- | --- |
| `cam doctor` | 检查架构、版本、端口、权限、Keychain、Obsidian 和数据库健康；主机备份/加密状态只作可选提示 |
| `cam profile ...` | 创建、校验、查看和停用 profile |
| `cam service ...` | 查看、启动、停止和修复受管 Vestige 服务 |
| `cam share ...` | 经人工确认在域之间复制一条提炼记忆 |
| `cam export ...` | 导出受控备份或可审计清单 |
| `cam migrate-nowledge ...` | dry-run、选择和导入 Nowledge 记忆 |

管理命令输出默认隐藏记忆正文；需要展示正文的操作应明确标记并尽量缩小范围。

## 12. Nowledge Mem 迁移

已检查的当前基线：

- 记忆：11 条。
- 线程：245 条。

迁移原则是“选择性迁移记忆，不迁移原始历史”。

### 12.1 步骤

1. 暂停向 Nowledge 写入新的正式记忆。
2. 对 Nowledge 做一次完整导出，记录时间、数量和校验值，用于回退。
3. `cam migrate-nowledge --dry-run` 生成分类报告：可导入、重复、疑似敏感、短期内容、需人工判断。
4. 人工复核 11 条已有 memory；只导入仍准确、稳定且值得长期保留的内容。
5. 不导入 245 条原始 thread；需要的结论先提炼成新的结构化 memory。
6. 导入时生成 old ID → new ID 映射和结果清单。
7. 进入 14 天 pilot，停止新的 Nowledge 主工作流写入，但保留应用和本地数据。
8. 验收通过后，从 Codex/Cursor 配置中移除 Nowledge MCP。
9. 完整导出和旧数据至少保留 30 天，不自动删除。

## 13. 实施阶段

### Phase 0：安全门槛与环境基线 — ✅ 已完成

交付：

- [x] 固化本文档和决策记录。
- [x] 添加 `.gitignore`，覆盖运行数据、导出、token 和本地 profile override。
- [x] 实现 `cam doctor` 环境检查。
- [x] 记录 Vestige、Bun、Codex、Cursor、Obsidian 版本。

**退出条件：✅ 已满足。** v1 明确限定为非机密记忆，现有 Obsidian dirty 仓库未被修改。

### Phase 1：项目骨架与策略模型 — ✅ 已完成

交付：

- [x] Bun + TypeScript 工程。
- [x] profile JSON schema 与路径绑定校验。
- [x] MemoryItem schema、错误模型和 content-free logger。
- [x] 敏感信息扫描器及单元测试。

**退出条件：✅ 已满足。** 非法 profile、跨项目 cwd、秘密和超长 payload 均在写入前被拒绝。

### Phase 2：Vestige 运行管理 — ✅ 已完成

交付：

- [x] 安装并校验官方 ARM64 Vestige `v2.3.0`。
- [x] shared 常驻服务和 project lazy service manager。
- [x] 独立数据库、loopback、bearer token、lock、health check 和 20 分钟 idle stop。
- [x] 首次 Embedding 模型下载和离线验证。

**退出条件：✅ 已满足。** 原生临时 B 域探针已验证物理隔离、并发写入和重启持久化。

### Phase 3：Gateway MCP 核心 — ✅ 已完成

交付：

- [x] 七个公开 MCP 工具。
- [x] shared + project 查询合并。
- [x] checkpoint、feedback、correction、forget 生命周期。
- [x] 入站/出站扫描、限制和无正文日志。

**退出条件：✅ 已满足。** 真实 MCP smoke test 与隔离探针均通过。

### Phase 4：Obsidian 集成 — ✅ 已完成

交付：

- [x] 安装和配置 Local REST API，并配置 Gateway 的受限发布器。
- [x] 创建 `Agent Memory/Inbox` 和 `Curated` 目录。
- [x] 自动/手动晋升、幂等 upsert、离线 spool 和补写。
- [x] 删除与 correction 状态同步。

**退出条件：✅ 已满足。** loopback、Keychain 正确/错误鉴权、离线补写、幂等和 allowlist 均已验证。

### Phase 5：客户端接入与使用飞轮 — ✅ 已完成

交付：

- [x] Cursor 项目配置与模板。
- [x] Codex CLI 项目配置与模板。
- [x] Codex Desktop shared 配置。
- [x] Agent 工作流提示和故障排查说明。
- [x] Codex 用户级 `~/.codex/AGENTS.md` 与 Cursor 项目级 always-on rule 已安装：实质任务开始有界 recall，实际采用后反馈，结束时只 checkpoint 0–3 条稳定结论。
- [x] README 已明确 MCP 注册不会自动注入全部记忆，并记录“召回 → 使用 → feedback 排序/纠错 → checkpoint → 后续召回”的闭环和新会话生效条件。

**退出条件：✅ 已满足。** 三类客户端按预定权限工作，Desktop 只绑定 shared；Prompt 规则为本机配置且被 Git 忽略，不包含 token。

### Phase 6：迁移与 14 天 Pilot — 🟡 进行中

交付：

- [x] Nowledge 完整导出、dry-run 报告、复核清单和 ID 映射。
- [x] 从 memory 与保留的历史 thread 中选择性蒸馏高价值记忆；实际完成 13 条去重后的稳定记忆，不批量导入对话原文。
- [ ] 持续记录召回命中、错误记忆、误拒绝、Obsidian 补写和资源占用，直到 shared/project 都满足连续 14 天。

**退出条件：⏳ 未满足时间门槛。** 当前为 2/14 个合格 UTC 日，0 严重事件；目标时间为上海时间 2026-08-19 01:20 之后。

### Phase 7：正式启用评审 — 🟡 部分完成

交付：

- [x] 可机读验收报告已生成；当前结果为 12 PASS / 0 FAIL / 2 BLOCKED。
- [x] 受控导出、checksum 校验和隔离恢复演练记录。
- [x] Nowledge 退出主工作流的配置变更条件已确定：最终验收通过且回退窗口满足后执行。
- [ ] Pilot 到期后重跑最终验收，并按条件移除 Nowledge 客户端入口。

**退出条件：⏳ 尚未满足。** 机器实现项已通过，等待 Phase 6 的 14 天 Pilot 完成。

### Phase 8：Cursor 历史审计可信度加固 — ✅ 已完成

目标：修复 `audit-cursor` 的证据完整性、失败语义和报告契约问题。该阶段与 Phase 6 Pilot 并行完成；旧 v1 报告已被 v2 复核取代，复核过程未依据旧计数新增或调整 memory。

交付：

- [x] **P1 · 会话身份与证据追溯：** 使用 `(project, conversationId)` 复合唯一键，避免跨项目同名 JSONL 相互覆盖；每条证据输出可定位的 project、conversation ID、来源和证据类型。
- [x] **P1 · 用户原文边界：** 只把可信 `<user_query>` 或明确用户输入作为偏好证据；排除 MCP 元数据、hooks、session restore、project-memory 等 Cursor 自动注入包装，并为无标签文本采用保守 fallback。
- [x] **P1 · 完整性与失败语义：** 校验 `--root` 存在、类型正确且布局可识别；输入缺失或 JSONL 解析失败时输出 `complete/partial`、coverage 与错误摘要，默认以非零状态阻止不完整结果伪装成成功报告；仅通过显式 `--allow-partial` 放行。
- [x] **P2 · 分层推荐契约：** 统一 `shared | project | observation` 术语；在会话去重和用户原文过滤后，按实际 `project_count`、证据质量与晋升规则计算 `recommended_layer`，不再由主题定义硬编码。
- [x] **P2 · 安全扫描一致性：** 复用 `scanText` 的完整判定，包括 `sensitive-source` 与 `raw-output`；报告中的安全声明与实际排除规则一致。
- [x] **P2 · 根目录项目识别：** 明确并验证 `--root` 可接受 `.cursor/projects` 总目录或单项目目录，`project_count` 不会把 transcript 目录误算为项目。
- [x] 已补充八项回归测试，覆盖跨项目同名会话、自动注入块、缺失根目录、损坏 JSONL、partial 模式、完整 scanner 规则、零/单/多项目分层、单项目根目录和确定性输出。
- [x] 已生成私有 Cursor audit v2，完成前后差分并更新 `docs/history-memory-review-2026-08-05.md`；复核过程未根据旧计数新增或更改 memory。

**退出条件：✅ 已满足。** 八项专项回归与完整 `bun run check`（71 tests、0 fail）通过；相同输入可生成确定性报告；每条候选证据可定位到唯一 project/conversation；缺失或不完整输入不能伪装成完整成功；分层和 safety policy 的机器输出、README 与历史审计文档已统一。真实历史 v2 审计状态为 `complete`，275 个 JSONL 全部成功处理且无畸形记录。

## 14. 测试与验收标准

### 14.1 功能与隔离

- Cursor 在 project A 写入后，Codex CLI 在 project A 能召回。
- project A 可读 approved shared 记忆。
- project A 无法读取、枚举或删除 project B 记忆。
- project profile 的写入不会落入 shared。
- Codex Desktop 只能访问 shared。
- cwd 不在批准根目录时，project Gateway 拒绝启动。

### 14.2 安全

- 写入 API key、PEM key、`.env` 内容和完整工具输出时被拒绝。
- 被拒内容不出现在 SQLite、日志、spool 或 Obsidian。
- HTTP 服务不监听非 loopback 地址。
- 运行目录和文件权限分别为 `0700` 与 `0600`。
- confidential profile 的启动保护保持有效，避免误把 v1 当作机密存储系统。

### 14.3 一致性与恢复

- Obsidian 关闭时 checkpoint 成功，spool 中没有正文。
- Obsidian 恢复后同一 memory 只生成一个 note。
- 进程重启和两个客户端并发时无重复记录，且没有常态化 `SQLITE_BUSY`。
- correction 生效后默认召回只返回新结论。
- forget 后关键词检索、向量检索、Inbox 和 spool 均不再包含目标记忆。
- 手工 Curated 副本不会被静默删除，删除结果会报告残留引用可能性。

### 14.4 离线与资源

- 初次模型下载后断网，语义召回仍可用。
- 不安装 Ollama 模型也能完成 v1 流程。
- project 服务在 20 分钟空闲后退出，再次调用时自动恢复。
- 长时间桌面使用下 CPU、内存和磁盘增长保持可接受，并有可观测的数量指标。

### 14.5 迁移

- dry-run 不写任何目标数据库。
- 导入数量、跳过原因和 old/new ID 映射可审计。
- 245 个 thread 不被批量导入。
- Nowledge 被移出客户端配置前，完整导出可读取且校验通过。

## 15. 主要风险与应对

| 风险 | 应对 |
| --- | --- |
| SQLite 为明文 | v1 仅保存非机密、可重建的提炼记忆，并通过权限、敏感拒绝和 loopback 降低风险 |
| 当前无系统级备份 | 保留可校验的应用级导出/恢复能力；Time Machine 延期到未来强化 |
| Agent 过度保存 | 结构化 schema、数量/长度限制、禁止原始历史、结束前少量 checkpoint |
| 错误记忆持续污染 | correction/superseded 链和默认隐藏旧结论 |
| shared 泄露项目内容 | project profile 只写 project；跨域分享必须走人工确认 CLI |
| Obsidian 关闭 | Vestige 先成功，spool 只存 ID，恢复后幂等补写 |
| 多客户端写同一 SQLite | 每域单 Vestige 服务和独占 lock |
| Desktop 项目配置不稳定 | Desktop v1 限制为 shared，项目域使用 CLI/Cursor 项目配置 |
| 自动删除用户笔记 | Gateway 只删除受管 Inbox 文件，Curated 仅报告引用 |
| 本地模型占用空间 | 使用 Vestige 自带路径，v1 不增加 Ollama；模型放 Cache 并可检查大小 |

## 16. 关键决策记录

1. **采用组合架构，不押注单一产品。** Vestige 管机器记忆，Obsidian 管人的知识，Gateway 管策略。
2. **安全域采用物理数据库隔离。** 不依赖 Agent 正确传递 domain 标签。
3. **Obsidian 是单向 durable draft sink。** 不做双向同步，避免冲突和隐式覆盖。
4. **只保存提炼记忆。** 不把聊天归档误当记忆系统。
5. **自动晋升保持保守。** 只有稳定、高置信度的 decision/preference/correction 自动进入 Inbox。
6. **Codex Desktop 只接 shared。** project 域通过 Codex CLI 和 Cursor 接入。
7. **v1 不引入 Ollama、Atomic、SQLCipher fork 或多设备同步。** 先验证最小本地闭环。
8. **Nowledge 只迁移已复核 memory。** 原始 thread 留在导出中，不进入新系统。
9. **v1 明确只支持非机密记忆。** FileVault 与 Time Machine 不纳入当前计划和验收，未来若扩展到机密数据再重新设计安全门槛。

## 17. 实施前环境快照（历史）

以下内容保留为设计时的基线证据，不代表当前部署状态。实际状态、验收结果和剩余门槛见 [部署状态](deployment-status-2026-08-05.md) 与 [验收矩阵](acceptance-matrix.md)。

- macOS：arm64，26.3.1。
- Bun：1.3.13。
- Node.js：25.9.0。
- uv：0.11.3。
- Rust/Cargo：1.94.1。
- Codex CLI：0.125.0。
- Cursor：3.14.7。
- Obsidian：1.12.4。
- 当前 Vault：`__OBSIDIAN_VAULT__`。
- Local REST API：尚未安装。
- Vestige：尚未安装。
- Ollama：已运行但没有模型；v1 不依赖它。
- FileVault：关闭。
- Time Machine：无目标。
- 可用磁盘约 93 GiB，磁盘使用率约 90%，实施时需监控模型和索引增长。
- Nowledge 当前仍在 Codex/Cursor 配置中运行。

## 18. 参考项目与版本

- [Goldentrii/AgentRecall-X](https://github.com/Goldentrii/AgentRecall-X)
- [nowledge-co/nowledge-mem](https://github.com/nowledge-co/nowledge-mem)
- [samvallad33/vestige](https://github.com/samvallad33/vestige)
- [Vestige v2.3.0](https://github.com/samvallad33/vestige/releases/tag/v2.3.0)
- [Vestige Storage](https://github.com/samvallad33/vestige/blob/a8b0a75661faaa396fa4519c82fcc369f0ddef8e/docs/STORAGE.md)
- [Vestige Configuration](https://github.com/samvallad33/vestige/blob/a8b0a75661faaa396fa4519c82fcc369f0ddef8e/docs/CONFIGURATION.md)
- [Vestige Security](https://github.com/samvallad33/vestige/blob/a8b0a75661faaa396fa4519c82fcc369f0ddef8e/SECURITY.md)
- [cyanheads/obsidian-mcp-server](https://github.com/cyanheads/obsidian-mcp-server)
- [obsidian-mcp-server v3.2.12](https://github.com/cyanheads/obsidian-mcp-server/releases/tag/v3.2.12)
- [Obsidian Local REST API v5.1.0](https://github.com/coddingtonbear/obsidian-local-rest-api/releases/tag/5.1.0)
- [Codex project MCP issue #13025](https://github.com/openai/codex/issues/13025)
- [Codex project MCP issue #9676](https://github.com/openai/codex/issues/9676)

## 19. 实施与验收状态

截至 2026-08-05，仓库实现和本机非机密部署已经完成，机器可判定的正式验收结果为 **12 PASS / 0 FAIL / 2 BLOCKED**：

- Phase 0–3 已完成：安全基线、profile 物理隔离、受管 Vestige、七个 Gateway MCP 工具、生命周期、扫描器和内容无关日志均通过自动化及真实 MCP smoke test；原生 Vestige 临时 B 域还实测通过跨域拒绝、shared 可见、并发写、重启持久化和彻底清理。
- Phase 4 已完成：Obsidian 1.13.4、Local REST API、Vault allowlist、Keychain 鉴权、错误鉴权拒绝、幂等补写和离线 spool 均已验证。现有 dirty `context-infrastructure` 子仓库未被修改。
- Phase 5 已完成：Cursor 项目配置、Codex CLI 项目配置、Codex Desktop shared 配置、Agent 工作流和故障排查文档均已安装或生成；Codex 用户级 Prompt 与 Cursor always-on rule 已接入 recall、实际使用反馈、纠错和少量 checkpoint 闭环；真实 SDK 调用只暴露七个工具，shared/project 服务均绑定 loopback 且鉴权有效。
- Phase 6 仅剩时间门槛：Nowledge 已完成全量导出、校验、dry-run、人工决策清单和 ID 映射；现有 memory 选择性导入 1 条，并从 Codex/Nowledge 历史归档中去重蒸馏 13 条稳定记忆。shared/project Pilot 从 2026-08-05 起累计 2/14 个合格 UTC 日。
- Phase 7 的可机读验收、应用级导出和隔离恢复演练已完成；v1 已明确限定为非机密记忆，FileVault 与 Time Machine 不再是当前验收项。Nowledge 数据和客户端入口保留用于回退，不在 30 天保留期及最终验收前删除。
- Phase 8 已完成：Cursor 历史审计 v2 已加固会话唯一性、用户原文边界、partial/failure 语义、分层契约、安全扫描一致性和单项目根目录识别；真实历史复核为 complete，旧 v1 报告已被取代，复核未触发新的 memory 写入或调整。

当前剩余主线：

1. 每日采集 Pilot 快照，直到上海时间 2026-08-19 01:20 后满足连续 14 日门槛，再重跑 `cam acceptance`。
2. 只有在最终验收通过、回退窗口满足后，才从主客户端配置移除 Nowledge；完整导出至少保留 30 天。

FileVault 与 Time Machine 作为未来机密数据扩展的强化项延期，不阻塞 v1。

详细证据见 [部署状态](deployment-status-2026-08-05.md)、[历史记忆蒸馏记录](history-memory-review-2026-08-05.md)、[验收矩阵](acceptance-matrix.md) 和 `exports/acceptance-2026-08-05.json`。

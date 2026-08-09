# 备份与恢复手册

## 能力边界

`cam backup` 面向单机运行时和单个多用户 Hub。每个备份包同时包含：

- Vestige 的 portable exact 快照与逻辑 JSON 导出；
- `cam-metadata.sqlite` 和 Hub `hub.sqlite` 的 SQLite 在线快照；
- 运行时 `config/` 与 `spool/` 中可恢复的非机密文件；
- 版本化 manifest、逐文件 SHA-256、资源清单和实例 ID。

备份明确不包含 macOS Keychain、`CAM_SECRET_DIR`、age 私钥、百度网盘登录凭据、模型缓存、日志、PID 和锁文件。恢复这些内容时应按部署文档重新配置，不能把机密材料混入备份包。

本地备份包为权限 `0600` 的明文 tar.gz；只有上传云端的副本才使用 age 公钥加密。默认保留策略为 14 个日备份、8 个周备份、6 个月备份，同一份快照只占一个保留槽位。

## 本地备份

先检查本地依赖，再创建、校验并清理历史快照：

```bash
bun run cam backup doctor
bun run cam backup run --restore-drill --prune
bun run cam backup list
bun run cam backup status
```

默认源目录是 CAM 运行时目录，备份目录是其中的 `backups/`。自定义部署可以显式传入：

```bash
bun run cam backup run \
  --scope local \
  --source-root "/absolute/runtime-root" \
  --backup-root "/absolute/backup-root" \
  --instance-id "macbook-cam" \
  --restore-drill \
  --prune
```

目录中的 `catalog.json` 记录三种独立状态：

- `snapshot_verified`：manifest、文件大小、SHA-256 和 SQLite 完整性已通过；
- `upload_verified`：百度网盘对象的大小和 MD5 与本地 age 文件一致；
- `restore_drill_passed`：Vestige 已在隔离临时目录中成功导入。

可按 catalog ID 或独立备份包重新校验：

```bash
bun run cam backup verify --id BACKUP_ID --restore-drill
bun run cam backup verify --artifact "/absolute/backup.tar.gz" --restore-drill
```

### macOS 每日任务

下面的命令安装当前用户的 launchd 任务，每天本地时间 03:00 运行：

```bash
bun run cam backup schedule install
bun run cam backup schedule status
```

安装时会把当前 Bun 运行时、CLI 文件、源目录和备份目录的绝对路径写进 plist。如果仓库或 Bun 被移动，应使用 `--force` 重新安装。删除任务是显式破坏性操作：

```bash
bun run cam backup schedule remove --confirm
```

## Hub 每日任务

Compose 环境文件中启用以下配置后，Hub 会在服务器本地时间每天 03:00 自动执行本地快照：

```dotenv
CAM_HUB_BACKUP_ENABLED=true
CAM_HUB_BACKUP_INSTANCE_ID=home-hub
```

任务开始时 `/healthz` 返回 `maintenance`，其他请求返回 503。Hub 最多等待 60 秒让在途请求排空，然后关闭活跃 Vestige 进程，执行在线 SQLite 快照并应用保留策略。备份完成后自动退出维护态。Compose 默认把备份保存到持久化数据卷的 `/data/backups`。这能防止误删和逻辑损坏，但数据与备份仍在同一 volume；要覆盖整盘或整机故障，必须再复制到独立介质或启用 age 加密云副本。

需要手工创建 Hub 快照时，在 Hub 已停止或已由运维人员置于维护状态后执行：

```bash
bun run cam backup run \
  --scope hub \
  --source-root "/data" \
  --backup-root "/data/backups" \
  --instance-id "home-hub" \
  --restore-drill \
  --prune
```

## 百度网盘加密副本

云端备份需要运维人员显式安装 `age` 和 `bdpan`，并事先完成 `bdpan` 登录。程序不会安装工具、发起登录或读取/输出其凭据。先执行：

```bash
bun run cam backup doctor --cloud
```

准备一个 age 接收方公钥。私钥应离线保存在恢复工作站或密码管理设施中，不应放在备份主机、运行时目录或百度网盘。上传命令是：

```bash
bun run cam backup run \
  --instance-id "macbook-cam" \
  --restore-drill \
  --upload-baidu \
  --age-recipient "age1..." \
  --prune
```

程序先创建本地明文快照，再生成临时 `.age` 文件并上传到：

```text
/apps/bdpan/cross-agent-memory/<instance-id>/<backup-id>.tar.gz.age
```

上传后必须通过 `bdpan ls --json` 对比大小和 MD5，成功后才写入 `upload_verified=true`；临时 age 文件随后从本地删除。远程清理只处理 catalog 中已验证、且超过保留策略的对象，并要求双重显式参数：

```bash
bun run cam backup prune --remote --confirm-remote-delete
```

## 恢复流程

恢复会覆盖运行时数据，因此必须先停止写入；命令同时要求 `--maintenance` 与 `--confirm`。正式覆盖前会自动创建一份当前状态的安全快照。建议按以下顺序操作：

1. 停止本地服务；Hub 则停止容器或确保所有入口都处于维护状态。
2. 用 `backup verify --restore-drill` 校验目标快照。
3. 记录自动生成的安全快照路径并执行 exact 恢复。
4. 启动服务，运行 `cam doctor`、`cam backup status` 和一次真实 `memory_recall`。
5. 确认无误后再按保留策略清理旧快照。

本地恢复示例：

```bash
bun run cam backup restore \
  --id BACKUP_ID \
  --mode exact \
  --maintenance \
  --confirm
```

Hub 恢复示例：

```bash
bun run cam backup restore \
  --scope hub \
  --source-root "/data" \
  --backup-root "/data/backups" \
  --id BACKUP_ID \
  --mode exact \
  --maintenance \
  --confirm
```

Hub 恢复成功后会立即撤销全部登录 session、全部 PAT 和未使用的邀请码，避免恢复旧数据库后让已撤销凭据重新生效；用户密码摘要保留。所有用户必须重新登录并签发 PAT，再更新客户端环境变量。

v1 只支持 `--mode exact`。备份包仍保存 Vestige 逻辑 JSON，供审计、取数以及未来迁移工具使用；Vestige 2.3 没有通用 JSON 导入命令，因此它不能作为当前版本的一键恢复路径。跨版本恢复应先在隔离环境用目标 Vestige 版本完成 `portable-import` 演练。

### 从百度网盘恢复

`bdpan` 的远端参数相对于 `/apps/bdpan/`：

```bash
bdpan download \
  "cross-agent-memory/INSTANCE_ID/BACKUP_FILE.tar.gz.age" \
  "/safe/download/directory" \
  --json

age -d \
  -i "/offline/path/to/identity.txt" \
  -o "/safe/restore/BACKUP_FILE.tar.gz" \
  "/safe/download/directory/BACKUP_FILE.tar.gz.age"

bun run cam backup verify \
  --artifact "/safe/restore/BACKUP_FILE.tar.gz" \
  --restore-drill
```

校验通过后，再用 `backup restore --artifact ... --maintenance --confirm` 恢复。不要跳过 age 解密后的 SHA-256、SQLite 完整性和隔离导入检查。

## 恢复目标

每日任务对应不超过 24 小时的计划 RPO。RTO 取决于 Vestige 数据量、磁盘速度和云端下载时间，因此 v1 不承诺固定分钟数；应至少每月在隔离目录执行一次 `--restore-drill`，并定期做完整的停机恢复演练。只有 `snapshot_verified`、需要云副本时 `upload_verified`、以及演练要求下 `restore_drill_passed` 都为真，才应把该代备份视为可用恢复点。

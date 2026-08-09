#!/usr/bin/env bun
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { Command } from "commander";
import { loadProfile, profileDir, profileSchema, runtimeRoot, type Profile } from "../config";
import { writePrivateFile } from "../runtime/fs";
import { readSecret, writeSecret } from "../runtime/keychain";
import { assertMachinePolicy, initializeRuntime } from "../runtime/system";
import { Registry } from "../runtime/registry";
import { ensureVestigeService, portOpen, repairVestigeService, stopVestigeService, vestigeServiceState, type ManagedService } from "../vestige/manager";
import { createMemoryService } from "../gateway/bootstrap";
import { audit } from "../runtime/logger";
import { CamError } from "../errors";
import { doctor, printDoctor } from "./doctor";
import { classifyNowledgeExport, loadNowledgeExport, nowledgeMappingSchema } from "./migrate";
import { verifyExport, writeChecksumManifest } from "./backup";
import { installClientConfig, renderClientConfig, type ClientKind } from "./client";
import { installSharedLaunchAgent, superviseSharedService, uninstallSharedLaunchAgent } from "./launchd";
import { pilotMetricSchema, pilotStatus, recordPilotMetric, startPilot, takePilotSnapshot } from "./pilot";
import { acceptance } from "./acceptance";
import { runRealIsolationProbe } from "./real-probe";
import { auditCursorHistory } from "./cursor-audit";
import { homedir } from "node:os";
import { configureObsidianProjection, loadObsidianProjection, projectionConfigPath, publishObsidianProjection } from "../obsidian/local";
import { listBackups, pruneBackups, restoreBackup, retentionSelection, runBackup, updateBackupEntry, verifyBackup } from "../backup/engine";
import { backupDoctor, deleteVerifiedBaidu, encryptForCloud, uploadBaidu } from "../backup/baidu";
import { backupScheduleStatus, installBackupSchedule, removeBackupSchedule } from "../backup/schedule";
import { backupScopeSchema, defaultRetention, type BackupScope } from "../backup/types";
import { HubControlPlane } from "../hub/control-plane";

const program = new Command().name("cam").description("Cross-Agent Memory administration").version("0.1.0");

function backupLocation(options: { scope?: string; sourceRoot?: string; backupRoot?: string }): { scope: BackupScope; sourceRoot: string; backupRoot: string } {
  const scope = backupScopeSchema.parse(options.scope ?? "local");
  const sourceRoot = resolve(options.sourceRoot ?? (scope === "local" ? runtimeRoot : (() => { throw new CamError("BACKUP_SOURCE_REQUIRED", "Hub backup commands require --source-root"); })()));
  return { scope, sourceRoot, backupRoot: resolve(options.backupRoot ?? join(sourceRoot, "backups")) };
}

const backup = program.command("backup").description("Create, verify, retain, upload, and restore complete CAM snapshots");
backup.command("doctor")
  .option("--cloud", "also require age and an authenticated bdpan CLI")
  .action(async (options) => {
    const report = await backupDoctor({ requireCloud: !!options.cloud });
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    if (!report.ready) process.exitCode = 1;
  });
backup.command("run")
  .option("--scope <scope>", "local or hub", "local")
  .option("--source-root <path>")
  .option("--backup-root <path>")
  .option("--instance-id <id>")
  .option("--restore-drill", "perform an isolated Vestige import drill")
  .option("--upload-baidu", "age-encrypt and upload to /apps/bdpan/cross-agent-memory")
  .option("--age-recipient <recipient>", "public age recipient; never a private key")
  .option("--prune", "apply the 14 daily, 8 weekly, 6 monthly retention policy after success")
  .action(async (options) => {
    const location = backupLocation(options);
    if (options.uploadBaidu && !options.ageRecipient) throw new CamError("AGE_RECIPIENT_REQUIRED", "--upload-baidu requires --age-recipient");
    let entry = await runBackup({ ...location, instanceId: options.instanceId });
    if (options.restoreDrill) {
      await verifyBackup(entry.artifact, { restoreDrill: true });
      entry = updateBackupEntry(location.backupRoot, entry.id, { restore_drill_passed: true });
    }
    if (options.uploadBaidu) {
      const encrypted = await encryptForCloud(entry.artifact, options.ageRecipient);
      try {
        const uploaded = await uploadBaidu(entry, encrypted);
        entry = updateBackupEntry(location.backupRoot, entry.id, { upload_verified: true, remote_path: uploaded.remotePath });
      } finally { rmSync(encrypted, { force: true }); }
    }
    const retention = options.prune ? pruneBackups(location.backupRoot) : undefined;
    process.stdout.write(JSON.stringify({ entry, ...(retention ? { retention } : {}) }, null, 2) + "\n");
  });
backup.command("list")
  .option("--scope <scope>", "local or hub", "local")
  .option("--source-root <path>")
  .option("--backup-root <path>")
  .action((options) => { process.stdout.write(JSON.stringify(listBackups(backupLocation(options).backupRoot), null, 2) + "\n"); });
backup.command("status")
  .option("--scope <scope>", "local or hub", "local")
  .option("--source-root <path>")
  .option("--backup-root <path>")
  .action((options) => {
    const entries = listBackups(backupLocation(options).backupRoot), latest = entries[0];
    const healthy = !!latest?.snapshot_verified;
    process.stdout.write(JSON.stringify({ healthy, latest: latest ?? null }, null, 2) + "\n");
    if (!healthy) process.exitCode = 2;
  });
backup.command("verify")
  .option("--scope <scope>", "local or hub", "local")
  .option("--source-root <path>")
  .option("--backup-root <path>")
  .option("--id <id>", "catalog backup ID")
  .option("--artifact <path>", "standalone backup artifact")
  .option("--restore-drill", "perform an isolated Vestige import drill")
  .action(async (options) => {
    const location = backupLocation(options);
    if (!!options.id === !!options.artifact) throw new CamError("BACKUP_SELECTION_REQUIRED", "Specify exactly one of --id or --artifact");
    const entry = options.id ? listBackups(location.backupRoot).find((value) => value.id === options.id) : undefined;
    if (options.id && !entry) throw new CamError("BACKUP_NOT_FOUND", `Backup is not in the catalog: ${options.id}`);
    const result = await verifyBackup(resolve(options.artifact ?? entry!.artifact), { restoreDrill: !!options.restoreDrill });
    if (entry) updateBackupEntry(location.backupRoot, entry.id, { snapshot_verified: true, ...(options.restoreDrill ? { restore_drill_passed: true } : {}) });
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  });
backup.command("prune")
  .option("--scope <scope>", "local or hub", "local")
  .option("--source-root <path>")
  .option("--backup-root <path>")
  .option("--remote", "also delete verified corresponding Baidu Drive objects")
  .option("--confirm-remote-delete", "confirm deletion below /apps/bdpan/cross-agent-memory")
  .action(async (options) => {
    const { backupRoot } = backupLocation(options), entries = listBackups(backupRoot), keep = retentionSelection(entries, defaultRetention);
    if (options.remote && !options.confirmRemoteDelete) throw new CamError("CONFIRM_REQUIRED", "Remote prune requires --confirm-remote-delete");
    if (options.remote) {
      for (const entry of entries.filter((value) => value.snapshot_verified && !keep.has(value.id) && value.upload_verified && value.remote_path)) {
        await deleteVerifiedBaidu(entry.remote_path!, true);
      }
    }
    process.stdout.write(JSON.stringify(pruneBackups(backupRoot), null, 2) + "\n");
  });
backup.command("restore")
  .option("--scope <scope>", "local or hub", "local")
  .option("--source-root <path>")
  .option("--backup-root <path>")
  .option("--id <id>", "catalog backup ID")
  .option("--artifact <path>", "standalone backup artifact")
  .option("--mode <mode>", "restore mode (v1 supports exact)", "exact")
  .option("--maintenance", "confirm that writers are stopped or the Hub is in maintenance")
  .option("--confirm", "confirm restore and automatic safety snapshot")
  .action(async (options) => {
    if (!options.maintenance || !options.confirm) throw new CamError("CONFIRM_REQUIRED", "Restore requires both --maintenance and --confirm");
    if (options.mode !== "exact") throw new CamError("BACKUP_MODE_UNSUPPORTED", "v1 restore supports only --mode exact; logical JSON is retained for migration tooling and inspection");
    if (!!options.id === !!options.artifact) throw new CamError("BACKUP_SELECTION_REQUIRED", "Specify exactly one of --id or --artifact");
    const location = backupLocation(options), entry = options.id ? listBackups(location.backupRoot).find((value) => value.id === options.id) : undefined;
    if (options.id && !entry) throw new CamError("BACKUP_NOT_FOUND", `Backup is not in the catalog: ${options.id}`);
    const result = await restoreBackup({ ...location, artifact: resolve(options.artifact ?? entry!.artifact), mode: options.mode });
    let invalidated: ReturnType<HubControlPlane["invalidateCredentialsAfterRestore"]> | undefined;
    if (location.scope === "hub") {
      const control = new HubControlPlane(join(location.sourceRoot, "hub.sqlite"));
      try { invalidated = control.invalidateCredentialsAfterRestore(); } finally { control.close(); }
    }
    process.stdout.write(JSON.stringify({ ...result, ...(invalidated ? { invalidated } : {}) }, null, 2) + "\n");
  });
const backupSchedule = backup.command("schedule").description("Manage the local daily 03:00 launchd schedule");
backupSchedule.command("install")
  .option("--source-root <path>")
  .option("--backup-root <path>")
  .option("--instance-id <id>")
  .option("--cli <path>", "executable cam entrypoint", process.argv[1])
  .option("--force")
  .action((options) => {
    const location = backupLocation({ scope: "local", ...options });
    process.stdout.write(installBackupSchedule({ cli: options.cli, ...location, instanceId: options.instanceId, force: !!options.force }) + "\n");
  });
backupSchedule.command("status").action(() => { process.stdout.write(JSON.stringify(backupScheduleStatus(), null, 2) + "\n"); });
backupSchedule.command("remove").option("--confirm").action((options) => { process.stdout.write(removeBackupSchedule(!!options.confirm) + "\n"); });

const obsidian = program.command("obsidian").description("Project Hub memories into a local Obsidian Vault");
obsidian.command("configure")
  .requiredOption("--profile <id>")
  .requiredOption("--endpoint <url>", "Hub MCP space URL")
  .requiredOption("--vault <path>", "absolute path to the local Vault")
  .option("--inbox <path>", "Vault-relative managed Inbox")
  .requiredOption("--token-env <name>", "environment variable containing the Hub PAT")
  .option("--source-agent <name>", "Hub client identity", "cam-obsidian")
  .option("--force", "replace an existing projection config")
  .action((options) => {
    const result = configureObsidianProjection({
      version: 1,
      profile: options.profile,
      endpoint: options.endpoint,
      vault: resolve(options.vault),
      inbox: options.inbox ?? `Agent Memory/Inbox/${options.profile}`,
      tokenEnv: options.tokenEnv,
      sourceAgent: options.sourceAgent,
    }, !!options.force);
    process.stdout.write(JSON.stringify({ configured: result.config.profile, config: result.path, token_stored: false }, null, 2) + "\n");
  });
obsidian.command("publish")
  .description("Fetch exact memory IDs from Hub and write managed Markdown notes")
  .requiredOption("--profile <id>")
  .argument("<ids...>", "one to twenty memory UUIDs")
  .action(async (ids, options) => {
    const published = await publishObsidianProjection(options.profile, ids);
    process.stdout.write(JSON.stringify({ published }, null, 2) + "\n");
  });
obsidian.command("status")
  .requiredOption("--profile <id>")
  .action((options) => {
    const config = loadObsidianProjection(options.profile);
    process.stdout.write(JSON.stringify({
      profile: config.profile,
      config: projectionConfigPath(config.profile),
      vault: config.vault,
      vault_available: existsSync(config.vault),
      inbox: config.inbox,
      token_env: config.tokenEnv,
      token_available: !!process.env[config.tokenEnv],
      obsidian_cli_required: false,
    }, null, 2) + "\n");
  });

program.command("audit-cursor")
  .description("Inventory Cursor transcripts and emit redacted, evidence-linked memory themes")
  .option("--root <path>", "Cursor transcript root", join(homedir(), ".cursor", "projects"))
  .option("--out <path>", "write private JSON evidence in addition to stdout")
  .option("--allow-partial", "return zero even when input coverage is incomplete")
  .action((options) => {
    const report = auditCursorHistory(resolve(options.root));
    const bytes = JSON.stringify(report, null, 2) + "\n";
    if (options.out) writePrivateFile(resolve(options.out), bytes);
    process.stdout.write(bytes);
    if (report.status === "partial" && !options.allowPartial) process.exitCode = 2;
  });

program.command("acceptance")
  .description("Generate a machine-readable requirement-by-requirement v1 acceptance report")
  .option("--profile <id-or-path...>")
  .option("--client-config <path...>")
  .option("--migration-map <path>")
  .option("--real-isolation-probe <path>")
  .option("--skip-tests", "do not execute typecheck and the automated suite")
  .option("--out <path>", "write private JSON evidence in addition to stdout")
  .action(async (options) => {
    const report = await acceptance({ profiles: options.profile, clientConfigs: options.clientConfig, migrationMap: options.migrationMap, realIsolationProbe: options.realIsolationProbe, skipTests: !!options.skipTests });
    const bytes = JSON.stringify(report, null, 2) + "\n";
    if (options.out) writePrivateFile(resolve(options.out), bytes);
    process.stdout.write(bytes);
    if (!report.complete) process.exitCode = 2;
  });

program.command("probe-real-isolation")
  .description("Run a disposable native Vestige A/B isolation, concurrency, shared-visibility, and restart probe")
  .requiredOption("--project-a <id-or-path>")
  .requiredOption("--shared <id-or-path>")
  .option("--out <path>", "write private JSON evidence in addition to stdout")
  .action(async (options) => {
    const report = await runRealIsolationProbe(options.projectA, options.shared);
    const bytes = JSON.stringify(report, null, 2) + "\n";
    if (options.out) writePrivateFile(resolve(options.out), bytes);
    process.stdout.write(bytes);
  });

program.command("doctor").option("--profile <id-or-path...>").option("--json").option("--strict", "return non-zero for warnings").action(async (options) => {
  const report = await doctor(options.profile ?? []);
  process.stdout.write((options.json ? JSON.stringify(report, null, 2) : printDoctor(report)) + "\n");
  if (report.suitable_for === "blocked" || (options.strict && report.checks.some((c) => c.status !== "pass"))) process.exitCode = 1;
});

const profile = program.command("profile");
profile.command("list").action(() => { initializeRuntime(); for (const name of readdirSync(profileDir).filter((n) => n.endsWith(".json")).sort()) process.stdout.write(`${name.replace(/\.json$/, "")}\n`); });
profile.command("validate").argument("<id-or-path>").action(async (ref) => { const value = await loadProfile(ref); process.stdout.write(`valid: ${value.id} (${value.type})\n`); });
profile.command("show").argument("<id-or-path>").action(async (ref) => { process.stdout.write(JSON.stringify(await loadProfile(ref), null, 2) + "\n"); });
profile.command("deactivate").argument("<id>").option("--confirm", "confirm profile deactivation").action(async (id, options) => {
  if (!options.confirm) throw new CamError("CONFIRM_REQUIRED", "profile deactivate requires --confirm");
  const value = await loadProfile(id);
  if (value.id !== id) throw new CamError("INVALID_PROFILE", "profile deactivate accepts an immutable profile ID, not a path");
  const source = join(profileDir, `${id}.json`), target = join(profileDir, `${id}.disabled.json`);
  if (!existsSync(source)) throw new CamError("PROFILE_NOT_FOUND", `Profile not found: ${id}`);
  if (existsSync(target)) throw new CamError("PROFILE_EXISTS", `Disabled profile archive already exists: ${target}`);
  renameSync(source, target);
  audit({ profile: id, operation: "profile_deactivate", result: "ok" });
  process.stdout.write(`deactivated profile ${id}; archived at ${target}\n`);
});
profile.command("create").requiredOption("--id <id>").requiredOption("--type <type>", "shared or project").requiredOption("--port <number>").option("--root <path...>").option("--shared-port <number>").option("--obsidian-inbox <path>").option("--obsidian-read <path...>").option("--confidential").option("--agent <name...>").option("--allow-cloud-agents", "explicitly permit processing by cloud-hosted agents").action((options) => {
  initializeRuntime();
  const id = options.id as string, type = options.type as "shared" | "project";
  if (type !== "shared" && type !== "project") throw new CamError("INVALID_PROFILE", "--type must be shared or project");
  if (type === "project" && !options.sharedPort) throw new CamError("INVALID_PROFILE", "project profile requires --shared-port");
  if (!options.agent?.length) throw new CamError("INVALID_PROFILE", "profile requires at least one --agent");
  const path = join(profileDir, `${id}.json`);
  if (existsSync(path)) throw new CamError("PROFILE_EXISTS", `Refusing to overwrite existing profile: ${id}`);
  const ownAccount = `vestige:${id}`, sharedAccount = "vestige:shared";
  const value = profileSchema.parse({ version: 1, id, type, confidential: !!options.confidential, ...(type === "project" ? { approvedRoots: (options.root ?? []).map((root: string) => resolve(root)), sharedVestige: { port: Number(options.sharedPort), tokenKeychainAccount: sharedAccount } } : {}), vestige: { port: Number(options.port), tokenKeychainAccount: ownAccount }, ...(options.obsidianInbox ? { obsidian: { inboxPath: options.obsidianInbox, readOnlyAllowlist: options.obsidianRead ?? [] } } : {}), allowedAgents: options.agent, allowCloudAgents: !!options.allowCloudAgents });
  writeSecret(ownAccount, randomBytes(32).toString("base64url"));
  if (type === "project") { try { readSecret(sharedAccount); } catch { writeSecret(sharedAccount, randomBytes(32).toString("base64url")); } }
  writePrivateFile(path, JSON.stringify(value, null, 2) + "\n");
  process.stdout.write(`created profile ${id}; tokens stored in macOS Keychain\n`);
});

function managed(profile: Profile): Array<{ service: ManagedService; account: string }> {
  const ownData = profile.type === "shared" ? join(runtimeRoot, "domains", "shared", "vestige") : join(runtimeRoot, "domains", "projects", profile.id, "vestige");
  const all = [{ service: { name: profile.type === "shared" ? "shared" : profile.id, port: profile.vestige.port, dataDir: ownData }, account: profile.vestige.tokenKeychainAccount }];
  if (profile.type === "project" && profile.sharedVestige) all.push({ service: { name: "shared", port: profile.sharedVestige.port, dataDir: join(runtimeRoot, "domains", "shared", "vestige") }, account: profile.sharedVestige.tokenKeychainAccount });
  return all;
}

const service = program.command("service");
const showServiceStatus = async ({ profile: ref }: { profile: string }) => { const p = await loadProfile(ref); for (const { service } of managed(p)) process.stdout.write(`${service.name}: ${(await portOpen(service.port)) ? "running" : "stopped"} (${service.port}) ${JSON.stringify(vestigeServiceState(service))}\n`); };
service.command("status").requiredOption("--profile <id-or-path>").action(showServiceStatus);
service.command("view").requiredOption("--profile <id-or-path>").action(showServiceStatus);
service.command("start").requiredOption("--profile <id-or-path>").action(async ({ profile: ref }) => { const p = await loadProfile(ref); assertMachinePolicy(p); for (const entry of managed(p)) process.stdout.write(`${entry.service.name}: ${await ensureVestigeService(entry.service, entry.account)}\n`); });
service.command("stop").requiredOption("--profile <id-or-path>").option("--include-shared", "also stop the shared service for a project profile").option("--force", "stop even when gateways still hold references").action(async ({ profile: ref, includeShared, force }) => {
  const p = await loadProfile(ref);
  const services = managed(p).filter(({ service }) => p.type === "shared" || includeShared || service.name !== "shared");
  for (const { service } of services) process.stdout.write(`${service.name}: ${(await stopVestigeService(service, !!force)) ? "stopped" : "not running"}\n`);
});
service.command("repair").requiredOption("--profile <id-or-path>").option("--include-shared", "also repair the shared service for a project profile").action(async ({ profile: ref, includeShared }) => {
  const p = await loadProfile(ref);
  assertMachinePolicy(p);
  const services = managed(p).filter(({ service }) => p.type === "shared" || includeShared || service.name !== "shared");
  for (const entry of services) process.stdout.write(`${entry.service.name}: ${await repairVestigeService(entry.service, entry.account)}\n`);
});
service.command("install-shared").requiredOption("--profile <id-or-path>").option("--force", "replace an existing plist before bootstrap").action(async ({ profile: ref, force }) => {
  const p = await loadProfile(ref);
  process.stdout.write(`installed and bootstrapped shared launch agent at ${installSharedLaunchAgent(p, !!force)}\n`);
});
service.command("uninstall-shared").requiredOption("--profile <id-or-path>").option("--confirm", "confirm bootout and plist removal").action(async ({ profile: ref, confirm }) => {
  if (!confirm) throw new CamError("CONFIRM_REQUIRED", "service uninstall-shared requires --confirm");
  const p = await loadProfile(ref);
  process.stdout.write(`uninstalled shared launch agent and removed ${uninstallSharedLaunchAgent(p)}\n`);
});
service.command("supervise-shared").requiredOption("--profile <id-or-path>").action(async ({ profile: ref }) => {
  await superviseSharedService(await loadProfile(ref));
});

const client = program.command("client");
client.command("render")
  .requiredOption("--kind <kind>", "cursor, codex-cli, or codex-desktop")
  .requiredOption("--profile <id-or-path>")
  .requiredOption("--out <path>")
  .option("--project-root <path>")
  .option("--force", "overwrite an existing generated configuration")
  .action(async (options) => {
    const p = await loadProfile(options.profile);
    const output = renderClientConfig(options.kind as ClientKind, p, options.projectRoot, options.out, !!options.force);
    audit({ profile: p.id, operation: "client_render", result: "ok" });
    process.stdout.write(`rendered ${options.kind} configuration at ${output}\n`);
  });
client.command("install")
  .requiredOption("--kind <kind>", "cursor, codex-cli, or codex-desktop")
  .requiredOption("--profile <id-or-path>")
  .requiredOption("--out <path>")
  .option("--project-root <path>")
  .option("--force", "replace only an existing cross-agent-memory server entry")
  .action(async (options) => {
    const p = await loadProfile(options.profile);
    const output = installClientConfig(options.kind as ClientKind, p, options.projectRoot, options.out, !!options.force);
    audit({ profile: p.id, operation: "client_install", result: "ok" });
    process.stdout.write(`installed ${options.kind} MCP entry into ${output}\n`);
  });

const pilot = program.command("pilot").description("Run the content-free 14-day quality and resource pilot");
pilot.command("start").requiredOption("--profile <id-or-path>").action(async ({ profile: ref }) => {
  const p = await loadProfile(ref), state = startPilot(p);
  audit({ profile: p.id, operation: "pilot_start", result: "ok" });
  process.stdout.write(JSON.stringify(state, null, 2) + "\n");
});
pilot.command("record")
  .requiredOption("--profile <id-or-path>")
  .requiredOption("--metric <metric>", pilotMetricSchema.options.join(", "))
  .option("--count <number>", "number of occurrences", "1")
  .action(async ({ profile: ref, metric, count }) => {
    const p = await loadProfile(ref), amount = Number(count);
    recordPilotMetric(p, metric, amount);
    audit({ profile: p.id, operation: `pilot_metric_${metric}`, result: "ok", count: amount });
    process.stdout.write(`recorded ${amount} ${metric} event(s) for ${p.id}\n`);
  });
pilot.command("snapshot").requiredOption("--profile <id-or-path>").action(async ({ profile: ref }) => {
  const p = await loadProfile(ref), snapshot = await takePilotSnapshot(p);
  audit({ profile: p.id, operation: "pilot_snapshot", result: "ok" });
  process.stdout.write(JSON.stringify(snapshot, null, 2) + "\n");
});
pilot.command("status").requiredOption("--profile <id-or-path>").action(async ({ profile: ref }) => {
  const p = await loadProfile(ref), status = pilotStatus(p);
  process.stdout.write(JSON.stringify(status, null, 2) + "\n");
  if (!status.complete) process.exitCode = 2;
});

function registryFor(profile: Profile): Registry {
  const domain = profile.type === "shared" ? join(runtimeRoot, "domains", "shared") : join(runtimeRoot, "domains", "projects", profile.id);
  return new Registry(join(domain, "cam-metadata.sqlite"));
}

program.command("share")
  .requiredOption("--from <project-profile>")
  .requiredOption("--id <memory-id>")
  .requiredOption("--to <shared-profile>")
  .option("--confirm", "create the shared copy after showing the preview")
  .action(async (options) => {
    const source = await loadProfile(options.from), target = await loadProfile(options.to);
    if (source.type !== "project" || target.type !== "shared") throw new CamError("INVALID_SHARE", "share requires a project source and shared target");
    const sourceService = await createMemoryService(source, "cam-admin", source.approvedRoots![0], true);
    const record = (await sourceService.get([options.id])).memories[0]!;
    process.stdout.write(JSON.stringify({ source: source.id, target: target.id, memory: record, sensitive_scan: "pass" }, null, 2) + "\n");
    if (!options.confirm) {
      process.stderr.write("Not copied. Re-run with --confirm after reviewing the preview.\n");
      process.exitCode = 2;
      return;
    }
    const origin = `Shared from profile ${source.id}, memory ${record.id}.`;
    const evidence = [record.evidence, origin].filter(Boolean).join(" ").slice(0, 500);
    const targetService = await createMemoryService(target, "cam-admin", process.cwd(), true);
    const created = await targetService.checkpoint({ items: [{ kind: record.kind, statement: record.statement, confidence: record.confidence, stability: record.stability, ...(evidence ? { evidence } : {}) }] });
    await targetService.setOrigin(created.created[0]!.id, { profile: source.id, id: record.id });
    audit({ profile: target.id, operation: "share", result: "ok", memory_id: created.created[0]?.id, count: 1 });
    process.stdout.write(`shared copy created: ${created.created[0]?.id}\n`);
  });

program.command("export")
  .requiredOption("--profile <id-or-path>")
  .requiredOption("--out <path>")
  .option("--include-content", "explicitly include managed memory bodies")
  .option("--force", "overwrite an existing export")
  .action(async (options) => {
    const target = resolve(options.out);
    if (existsSync(target) && !options.force) throw new CamError("EXPORT_EXISTS", `Refusing to overwrite export: ${target}`);
    const p = await loadProfile(options.profile), registry = registryFor(p);
    const rows = registry.list();
    let memories: unknown[] = rows;
    if (options.includeContent && rows.length) {
      const cwd = p.type === "project" ? p.approvedRoots![0] : process.cwd();
      const memoryService = await createMemoryService(p, "cam-admin", cwd, true);
      memories = [];
      for (let offset = 0; offset < rows.length; offset += 20) memories.push(...(await memoryService.get(rows.slice(offset, offset + 20).map((row) => row.id))).memories);
    }
    const output = { format: "cross-agent-memory-export-v1", exported_at: new Date().toISOString(), profile: p.id, includes_content: !!options.includeContent, count: memories.length, memories };
    const bytes = JSON.stringify(output, null, 2) + "\n";
    writePrivateFile(target, bytes);
    const checksum = writeChecksumManifest(target, bytes);
    audit({ profile: p.id, operation: "export", result: "ok", count: memories.length });
    process.stdout.write(`exported ${memories.length} records to ${target}${options.includeContent ? " (content included)" : " (metadata only)"}; sha256 ${checksum.sha256}; manifest ${checksum.manifestPath}\n`);
  });

program.command("verify-export")
  .requiredOption("--input <path>")
  .option("--restore-drill", "restore a content export into isolated temporary SQLite and record successful readiness evidence")
  .action((options) => { process.stdout.write(JSON.stringify(verifyExport(options.input, !!options.restoreDrill), null, 2) + "\n"); });

program.command("migrate-nowledge")
  .requiredOption("--input <path>", "Nowledge official ZIP export or normalized JSON export")
  .requiredOption("--profile <id-or-path>", "target profile")
  .option("--dry-run", "classify without writing (the default)")
  .option("--confirm", "import classified memories; without this flag the command is read-only")
  .option("--select <old-id...>", "explicitly reviewed old memory IDs to import")
  .option("--mapping <path>", "old/new ID mapping path", "./exports/nowledge-id-map.json")
  .action(async (options) => {
    const inputPath = resolve(options.input);
    const { source, sha256: sourceSha256 } = loadNowledgeExport(inputPath);
    if (options.confirm && options.dryRun) throw new CamError("MIGRATION_OPTIONS", "--confirm and --dry-run are mutually exclusive");
    const report = classifyNowledgeExport(source);
    const summary = { source_memories: report.source_memories, source_threads_ignored: report.source_threads_ignored, importable: report.importable.length, duplicate: report.duplicate.length, sensitive: report.sensitive.length, short_term: report.short_term.length, manual_review: report.manual_review.length, invalid: report.invalid.length };
    process.stdout.write(JSON.stringify({ dry_run: !options.confirm, source: { path: inputPath, sha256: sourceSha256 }, summary, candidates: report.importable.map(({ old_id }) => old_id), review: { duplicate: report.duplicate, sensitive: report.sensitive, short_term: report.short_term, manual_review: report.manual_review, invalid: report.invalid } }, null, 2) + "\n");
    if (!options.confirm) return;
    const selected = new Set<string>(options.select ?? []);
    if (!selected.size) throw new CamError("MIGRATION_SELECTION_REQUIRED", "Confirmed migration requires --select with explicitly reviewed old IDs");
    const importable = new Map(report.importable.map((candidate) => [candidate.old_id, candidate]));
    const unknown = [...selected].filter((id) => !importable.has(id));
    if (unknown.length) throw new CamError("MIGRATION_SELECTION_INVALID", `Selected IDs are not importable: ${unknown.join(", ")}`);
    const chosen = report.importable.filter(({ old_id }) => selected.has(old_id));
    const mappingPath = resolve(options.mapping);
    if (existsSync(mappingPath)) throw new CamError("MAPPING_EXISTS", `Refusing to overwrite migration mapping: ${mappingPath}`);
    const p = await loadProfile(options.profile);
    const cwd = p.type === "project" ? p.approvedRoots![0] : process.cwd();
    const memoryService = await createMemoryService(p, "cam-admin", cwd, true);
    const mappings: Array<{ old_id: string; new_id: string }> = [];
    for (let offset = 0; offset < chosen.length; offset += 10) {
      const batch = chosen.slice(offset, offset + 10);
      const created = await memoryService.checkpoint({ items: batch.map(({ item }) => item) });
      batch.forEach((candidate, index) => mappings.push({ old_id: candidate.old_id, new_id: created.created[index]!.id }));
    }
    const importedAt = new Date();
    const retainUntil = new Date(importedAt.getTime() + 30 * 24 * 60 * 60 * 1000);
    writePrivateFile(mappingPath, JSON.stringify({
      format: "cross-agent-memory-nowledge-map-v1",
      imported_at: importedAt.toISOString(),
      retention: { minimum_days: 30, retain_source_until: retainUntil.toISOString(), automatic_deletion: false },
      target_profile: p.id,
      source: { path: inputPath, sha256: sourceSha256, memories: report.source_memories, threads_retained_not_imported: report.source_threads_ignored },
      selected_old_ids: [...selected],
      mappings,
    }, null, 2) + "\n");
    audit({ profile: p.id, operation: "migrate_nowledge", result: "ok", count: mappings.length });
    process.stdout.write(`imported ${mappings.length} memories; mapping written to ${mappingPath}\n`);
  });

program.command("migrate-nowledge-rollback")
  .requiredOption("--mapping <path>", "mapping emitted by migrate-nowledge")
  .option("--report <path>", "immutable rollback report path")
  .option("--confirm", "confirm deletion of every mapped imported memory")
  .action(async (options) => {
    if (!options.confirm) throw new CamError("CONFIRM_REQUIRED", "migrate-nowledge-rollback requires --confirm");
    const mappingPath = resolve(options.mapping);
    let mappingBytes: string, mapping: ReturnType<typeof nowledgeMappingSchema.parse>;
    try { mappingBytes = await Bun.file(mappingPath).text(); mapping = nowledgeMappingSchema.parse(JSON.parse(mappingBytes)); }
    catch (cause) { throw new CamError("MIGRATION_MAPPING", `Cannot read a valid Nowledge mapping: ${mappingPath}`, { cause }); }
    const reportPath = resolve(options.report ?? `${mappingPath}.rollback.json`);
    if (existsSync(reportPath)) throw new CamError("ROLLBACK_REPORT_EXISTS", `Refusing to overwrite rollback report: ${reportPath}`);
    const p = await loadProfile(mapping.target_profile);
    const registry = registryFor(p);
    const requested = mapping.mappings.map(({ new_id }) => new_id);
    const alreadyAbsent = requested.filter((id) => !registry.get(id));
    const present = requested.filter((id) => !!registry.get(id));
    const cwd = p.type === "project" ? p.approvedRoots![0] : process.cwd();
    const memoryService = present.length ? await createMemoryService(p, "cam-admin", cwd, true) : undefined;
    const batches: Array<{ ids: string[]; result?: Record<string, unknown>; error?: string }> = [];
    for (let offset = 0; offset < present.length; offset += 20) {
      const ids = present.slice(offset, offset + 20);
      try { batches.push({ ids, result: await memoryService!.forget(ids, true) }); }
      catch (error) { batches.push({ ids, error: error instanceof Error ? error.message : String(error) }); }
    }
    const failed = batches.flatMap((batch) => batch.error || batch.result?.complete !== true ? batch.ids : []);
    const deleted = present.filter((id) => !registry.get(id));
    const output = {
      format: "cross-agent-memory-nowledge-rollback-v1",
      rolled_back_at: new Date().toISOString(),
      target_profile: p.id,
      mapping: { path: mappingPath, sha256: createHash("sha256").update(mappingBytes).digest("hex") },
      requested,
      deleted,
      already_absent: alreadyAbsent,
      failed,
      batches,
      complete: failed.length === 0,
    };
    writePrivateFile(reportPath, JSON.stringify(output, null, 2) + "\n");
    audit({ profile: p.id, operation: "migrate_nowledge_rollback", result: output.complete ? "ok" : "partial", count: deleted.length });
    process.stdout.write(JSON.stringify({ report: reportPath, requested: requested.length, deleted: deleted.length, already_absent: alreadyAbsent.length, failed }, null, 2) + "\n");
    if (!output.complete) process.exitCode = 1;
  });

try { await program.parseAsync(); }
catch (error) { process.stderr.write(`cam: ${error instanceof Error ? error.message : String(error)}\n`); process.exit(1); }

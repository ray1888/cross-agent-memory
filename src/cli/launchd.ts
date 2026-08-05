import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Profile } from "../config";
import { runtimeRoot } from "../config";
import { CamError } from "../errors";
import { writePrivateFile } from "../runtime/fs";
import { audit } from "../runtime/logger";
import { ensureVestigeService, portOpen, repairVestigeService, stopVestigeService, type ManagedService } from "../vestige/manager";

export const sharedLaunchAgentLabel = "com.cross-agent-memory.shared";

function requireShared(profile: Profile): void {
  if (profile.type !== "shared") throw new CamError("INVALID_PROFILE", "The shared launch agent requires a shared profile");
}

function sharedService(profile: Profile): ManagedService {
  requireShared(profile);
  return { name: "shared", port: profile.vestige.port, dataDir: join(runtimeRoot, "domains", "shared", "vestige") };
}

function xml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

function currentUid(): number {
  if (!process.getuid) throw new CamError("PLATFORM_UNSUPPORTED", "Shared launch-agent management requires macOS");
  return process.getuid();
}

export function defaultSharedLaunchAgentPath(): string {
  return join(homedir(), "Library", "LaunchAgents", `${sharedLaunchAgentLabel}.plist`);
}

export function renderSharedLaunchAgent(profile: Profile, output: string, force = false): string {
  requireShared(profile);
  const target = resolve(output);
  if (existsSync(target) && !force) throw new CamError("LAUNCH_AGENT_EXISTS", `Refusing to overwrite launch agent: ${target}`);
  const templatePath = resolve(import.meta.dir, "../../templates/com.cross-agent-memory.shared.plist");
  const template = readFileSync(templatePath, "utf8");
  const repoRoot = resolve(import.meta.dir, "../..");
  const logPath = join(runtimeRoot, "logs", "shared-supervisor.log");
  const rendered = template
    .replaceAll("__BUN_PATH__", xml(process.execPath))
    .replaceAll("__REPO_ROOT__", xml(repoRoot))
    .replaceAll("__PROFILE_ID__", xml(profile.id))
    .replaceAll("__RUNTIME_ROOT__", xml(runtimeRoot))
    .replaceAll("__LOG_PATH__", xml(logPath));
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  writePrivateFile(target, rendered);
  return target;
}

export function installSharedLaunchAgent(profile: Profile, force = false): string {
  const target = renderSharedLaunchAgent(profile, defaultSharedLaunchAgentPath(), force);
  const domain = `gui/${currentUid()}`;
  const result = Bun.spawnSync(["launchctl", "bootstrap", domain, target], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new CamError("LAUNCH_AGENT_INSTALL", `launchctl bootstrap failed; plist retained at ${target}: ${result.stderr.toString().trim() || result.stdout.toString().trim()}`);
  audit({ profile: profile.id, operation: "shared_launch_agent_install", result: "ok" });
  return target;
}

export function uninstallSharedLaunchAgent(profile: Profile): string {
  requireShared(profile);
  const target = defaultSharedLaunchAgentPath();
  if (!existsSync(target)) throw new CamError("LAUNCH_AGENT_NOT_FOUND", `Shared launch agent is not installed: ${target}`);
  const serviceTarget = `gui/${currentUid()}/${sharedLaunchAgentLabel}`;
  const result = Bun.spawnSync(["launchctl", "bootout", serviceTarget], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new CamError("LAUNCH_AGENT_UNINSTALL", `launchctl bootout failed; plist was not removed: ${result.stderr.toString().trim() || result.stdout.toString().trim()}`);
  unlinkSync(target);
  audit({ profile: profile.id, operation: "shared_launch_agent_uninstall", result: "ok" });
  return target;
}

export async function superviseSharedService(profile: Profile, intervalMs = 10_000): Promise<void> {
  const service = sharedService(profile);
  const account = profile.vestige.tokenKeychainAccount;
  let stopping = false;
  let signal!: () => void;
  const stopped = new Promise<void>((resolveStopped) => { signal = resolveStopped; });
  const requestStop = () => { stopping = true; signal(); };
  process.once("SIGTERM", requestStop);
  process.once("SIGINT", requestStop);
  try {
    await ensureVestigeService(service, account);
    audit({ profile: profile.id, operation: "shared_supervisor_start", result: "ok" });
    while (!stopping) {
      await Promise.race([Bun.sleep(intervalMs), stopped]);
      if (stopping) break;
      if (!(await portOpen(service.port))) await repairVestigeService(service, account);
    }
  } finally {
    await stopVestigeService(service, true);
    audit({ profile: profile.id, operation: "shared_supervisor_stop", result: "ok" });
  }
}

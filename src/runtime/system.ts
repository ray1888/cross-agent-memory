import { chmodSync, existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { Profile } from "../config";
import { modelCacheRoot, runtimeRoot } from "../config";
import { CamError } from "../errors";
import { ensurePrivateDir } from "./fs";
import { backupAttestation } from "../cli/backup";

export type CommandResult = { available: boolean; version?: string };

export function commandResult(command: string, args: string[] = ["--version"]): CommandResult {
  const result = Bun.spawnSync([command, ...args], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) return { available: false };
  const version = `${result.stdout.toString()}\n${result.stderr.toString()}`.trim().split("\n")[0];
  return { available: true, ...(version ? { version } : {}) };
}

export function fileVaultEnabled(): boolean {
  if (process.platform !== "darwin") return false;
  const result = Bun.spawnSync(["fdesetup", "status"], { stdout: "pipe", stderr: "pipe" });
  return result.exitCode === 0 && /FileVault is On/i.test(result.stdout.toString());
}

export function timeMachineConfigured(): boolean {
  if (process.platform !== "darwin") return false;
  const result = Bun.spawnSync(["tmutil", "destinationinfo"], { stdout: "pipe", stderr: "pipe" });
  return result.exitCode === 0 && /Name\s*:/i.test(result.stdout.toString());
}

export function assertMachinePolicy(profile: Profile): void {
  if (profile.type === "project" && profile.confidential) {
    const readiness = confidentialReadiness();
    if (!readiness.ready) throw new CamError("CONFIDENTIAL_PROFILE_BLOCKED", `Confidential profile ${profile.id} cannot start: ${readiness.missing.join("; ")}`);
  }
}

export function confidentialReadiness(): { ready: boolean; filevault: boolean; backup: boolean; restoreDrill: boolean; missing: string[] } {
  const filevault = fileVaultEnabled(), backup = timeMachineConfigured(), restoreDrill = backupAttestation().valid;
  const missing = [!filevault && "FileVault is disabled", !backup && "no Time Machine destination is configured", !restoreDrill && "no successful export/restore drill is recorded"].filter((value): value is string => !!value);
  return { ready: missing.length === 0, filevault, backup, restoreDrill, missing };
}

export function initializeRuntime(): void {
  for (const relative of ["bin", "config/profiles", "domains/shared", "domains/projects", "run/locks", "run/pids", "run/activity", "run/watchers", "run/references", "spool", "logs"]) {
    ensurePrivateDir(join(runtimeRoot, relative));
  }
  ensurePrivateDir(modelCacheRoot);
}

export function permissionMode(path: string): number | undefined {
  if (!existsSync(path)) return undefined;
  return statSync(path).mode & 0o777;
}

export type PermissionProblem = { path: string; expected: "700" | "600" | "not-a-symlink" | "contained-symlink"; actual: string };

/** Audit the complete private runtime tree without following symlinks. */
export function runtimePermissionProblems(root = runtimeRoot, allowContainedSymlinks = false): PermissionProblem[] {
  if (!existsSync(root)) return [{ path: root, expected: "700", actual: "missing" }];
  const problems: PermissionProblem[] = [];
  const resolvedRoot = realpathSync(resolve(root));
  const visit = (path: string): void => {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) {
      if (!allowContainedSymlinks) problems.push({ path, expected: "not-a-symlink", actual: "symlink" });
      else {
        try {
          const target = realpathSync(path);
          if (target !== resolvedRoot && !target.startsWith(`${resolvedRoot}${sep}`)) {
            problems.push({ path, expected: "contained-symlink", actual: `escapes to ${target}` });
          }
        } catch {
          problems.push({ path, expected: "contained-symlink", actual: "dangling symlink" });
        }
      }
      return;
    }
    if (stat.isDirectory()) {
      const actual = (stat.mode & 0o777).toString(8);
      if (actual !== "700") problems.push({ path, expected: "700", actual });
      for (const entry of readdirSync(path)) visit(join(path, entry));
      return;
    }
    if (stat.isFile()) {
      const actual = (stat.mode & 0o777).toString(8);
      if (actual !== "600") problems.push({ path, expected: "600", actual });
    }
  };
  visit(root);
  return problems;
}

/** Tighten a private tree without following symlinks. Symlinks remain visible to the audit. */
export function repairPrivateTree(root: string): void {
  if (!existsSync(root)) return;
  const visit = (path: string): void => {
    let stat: ReturnType<typeof lstatSync>;
    try { stat = lstatSync(path); } catch { return; }
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      chmodSync(path, 0o700);
      let entries: string[];
      try { entries = readdirSync(path); } catch { return; }
      for (const entry of entries) visit(join(path, entry));
    } else if (stat.isFile()) {
      chmodSync(path, 0o600);
    }
  };
  visit(root);
}

export type ListenerAudit = { available: boolean; addresses: string[]; loopbackOnly: boolean; detail: string };

/** Resolve actual TCP listeners, so a reachable loopback socket cannot hide a wildcard bind. */
export function listeningAddresses(port: number): ListenerAudit {
  const result = Bun.spawnSync(["lsof", "-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fn"], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) {
    const detail = result.stderr.toString().trim();
    return { available: result.exitCode === 1 && !detail, addresses: [], loopbackOnly: true, detail: detail || "no TCP listener" };
  }
  const addresses = [...new Set(result.stdout.toString().split("\n").filter((line) => line.startsWith("n")).map((line) => line.slice(1)).filter(Boolean))];
  const loopbackOnly = addresses.length > 0 && addresses.every((address) => /(?:^|->)(?:127\.0\.0\.1|\[::1\]|::1):\d+$/.test(address));
  return { available: true, addresses, loopbackOnly, detail: addresses.join(", ") || "listener address unavailable" };
}

export function repairRuntimePermissions(): void {
  initializeRuntime();
  repairPrivateTree(runtimeRoot);
  repairPrivateTree(modelCacheRoot);
}

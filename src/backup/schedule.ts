import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { CamError } from "../errors";
import { ensurePrivateDir, writePrivateFile } from "../runtime/fs";

export const backupLaunchAgentLabel = "com.cross-agent-memory.backup";
export const backupLaunchAgentPath = join(homedir(), "Library", "LaunchAgents", `${backupLaunchAgentLabel}.plist`);

function xml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function plist(options: { runtime: string; cli: string; sourceRoot: string; backupRoot: string; instanceId?: string }): string {
  const args = [resolve(options.runtime), resolve(options.cli), "backup", "run", "--scope", "local", "--source-root", resolve(options.sourceRoot), "--backup-root", resolve(options.backupRoot)];
  if (options.instanceId) args.push("--instance-id", options.instanceId);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${backupLaunchAgentLabel}</string>
<key>ProgramArguments</key><array>${args.map((arg) => `<string>${xml(arg)}</string>`).join("")}</array>
<key>StartCalendarInterval</key><dict><key>Hour</key><integer>3</integer><key>Minute</key><integer>0</integer></dict>
<key>ProcessType</key><string>Background</string>
<key>StandardOutPath</key><string>${xml(join(options.sourceRoot, "logs", "backup.log"))}</string>
<key>StandardErrorPath</key><string>${xml(join(options.sourceRoot, "logs", "backup-error.log"))}</string>
</dict></plist>\n`;
}

function launchctl(args: string[], tolerateMissing = false): void {
  const result = Bun.spawnSync(["/bin/launchctl", ...args], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0 && !tolerateMissing) throw new CamError("BACKUP_SCHEDULE_FAILED", new TextDecoder().decode(result.stderr).trim());
}

export function installBackupSchedule(options: { runtime?: string; cli: string; sourceRoot: string; backupRoot: string; instanceId?: string; force?: boolean }): string {
  if (process.platform !== "darwin") throw new CamError("BACKUP_SCHEDULE_UNSUPPORTED", "Local schedule installation currently supports macOS launchd");
  if (existsSync(backupLaunchAgentPath) && !options.force) throw new CamError("BACKUP_SCHEDULE_EXISTS", `Schedule already exists: ${backupLaunchAgentPath}`);
  launchctl(["bootout", `gui/${process.getuid?.() ?? 0}`, backupLaunchAgentPath], true);
  ensurePrivateDir(join(options.sourceRoot, "logs"));
  writePrivateFile(backupLaunchAgentPath, plist({ ...options, runtime: options.runtime ?? process.execPath }));
  launchctl(["bootstrap", `gui/${process.getuid?.() ?? 0}`, backupLaunchAgentPath]);
  return backupLaunchAgentPath;
}

export function backupScheduleStatus(): { installed: boolean; path: string; hour: number; minute: number } {
  return { installed: existsSync(backupLaunchAgentPath), path: backupLaunchAgentPath, hour: 3, minute: 0 };
}

export function removeBackupSchedule(confirmed: boolean): string {
  if (!confirmed) throw new CamError("CONFIRM_REQUIRED", "Removing the backup schedule requires --confirm");
  launchctl(["bootout", `gui/${process.getuid?.() ?? 0}`, backupLaunchAgentPath], true);
  rmSync(backupLaunchAgentPath, { force: true });
  return backupLaunchAgentPath;
}

export class DailyBackupScheduler {
  private timer?: ReturnType<typeof setTimeout>;
  constructor(private readonly task: () => Promise<void>, private readonly hour = 3, private readonly minute = 0) {}
  start(): void { this.schedule(); }
  stop(): void { if (this.timer) clearTimeout(this.timer); this.timer = undefined; }
  private schedule(): void {
    const now = new Date(), next = new Date(now); next.setHours(this.hour, this.minute, 0, 0);
    if (next <= now) next.setDate(next.getDate() + 1);
    this.timer = setTimeout(async () => { try { await this.task(); } finally { this.schedule(); } }, next.getTime() - now.getTime());
    this.timer.unref?.();
  }
}

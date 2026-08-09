import { closeSync, existsSync, openSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join, resolve } from "node:path";
import { modelCacheRoot, runtimeRoot } from "../config";
import { CamError } from "../errors";
import { ensurePrivateDir, writePrivateFile } from "../runtime/fs";
import { repairPrivateTree } from "../runtime/system";

const binary = resolve(import.meta.dir, "../../node_modules/vestige-mcp-server/bin/vestige-mcp");
const runner = resolve(import.meta.dir, "runner.ts");

export type ManagedService = { name: string; port: number; dataDir: string };

function statePath(kind: "pids" | "locks" | "activity" | "watchers", name: string): string {
  const suffix = kind === "pids" || kind === "watchers" ? "pid" : kind === "locks" ? "lock" : "timestamp";
  return join(runtimeRoot, "run", kind, `${name}.${suffix}`);
}

function referenceDir(name: string): string { return join(runtimeRoot, "run", "references", name); }

export function acquireVestigeReference(name: string, pid = process.pid): void {
  if (name === "shared") return;
  const dir = referenceDir(name);
  ensurePrivateDir(dir);
  writePrivateFile(join(dir, `${pid}.ref`), JSON.stringify({ pid, acquired_at: new Date().toISOString() }) + "\n");
  touchVestigeService(name);
}

export function releaseVestigeReference(name: string, pid = process.pid): void {
  if (name === "shared") return;
  try { unlinkSync(join(referenceDir(name), `${pid}.ref`)); } catch {}
  touchVestigeService(name);
}

export function activeVestigeReferences(name: string): number {
  if (name === "shared") return 0;
  let files: string[];
  try { files = readdirSync(referenceDir(name)).filter((file) => file.endsWith(".ref")); } catch { return 0; }
  let active = 0;
  for (const file of files) {
    const path = join(referenceDir(name), file);
    const pid = Number(file.replace(/\.ref$/, ""));
    try { if (!Number.isInteger(pid) || pid <= 1) throw new Error("invalid"); process.kill(pid, 0); active++; }
    catch { try { unlinkSync(path); } catch {} }
  }
  return active;
}

export function touchVestigeService(name: string): void {
  const path = statePath("activity", name);
  ensurePrivateDir(dirname(path));
  writePrivateFile(path, new Date().toISOString());
}

export function vestigeLastActivity(name: string): number | undefined {
  try {
    const value = Date.parse(readFileSync(statePath("activity", name), "utf8"));
    return Number.isFinite(value) ? value : undefined;
  } catch { return undefined; }
}

export function portOpen(port: number, timeout = 500): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ host: "127.0.0.1", port });
    const finish = (value: boolean) => { socket.destroy(); done(value); };
    socket.setTimeout(timeout, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

function livePid(path: string): number | undefined {
  try {
    const pid = Number(readFileSync(path, "utf8"));
    if (!Number.isInteger(pid) || pid <= 1) return undefined;
    process.kill(pid, 0);
    if (process.platform === "linux") {
      const status = readFileSync(`/proc/${pid}/stat`, "utf8");
      const state = status.slice(status.lastIndexOf(")") + 2).split(" ", 1)[0];
      if (state === "Z") return undefined;
    }
    return pid;
  } catch { return undefined; }
}

function processCommand(pid: number): string {
  if (process.platform === "linux") {
    try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " "); }
    catch {}
  }
  const ps = Bun.spawnSync(["ps", "-p", String(pid), "-o", "command="], { stdout: "pipe", stderr: "pipe" });
  return ps.exitCode === 0 ? ps.stdout.toString() : "";
}

function managedPid(path: string, service: ManagedService): number | undefined {
  const pid = livePid(path);
  if (!pid) return undefined;
  const command = processCommand(pid);
  return command.includes(runner) && command.includes(service.dataDir) ? pid : undefined;
}

function launchLabel(kind: "service" | "watcher", name: string): string {
  return `com.crossagentmemory.${kind}.${name.replace(/[^a-zA-Z0-9.-]/g, "-")}`;
}

function launchDetached(label: string, script: string, args: string[]): number {
  if (process.platform === "darwin") {
    Bun.spawnSync(["launchctl", "remove", label], { stdout: "ignore", stderr: "ignore" });
    const submitted = Bun.spawnSync(["launchctl", "submit", "-l", label, "--", process.execPath, script, ...args], { stdout: "pipe", stderr: "pipe" });
    if (submitted.exitCode !== 0) throw new CamError("SERVICE_LAUNCH_FAILED", `launchctl submit failed for ${label}: ${submitted.stderr.toString().trim() || submitted.stdout.toString().trim()}`);
    for (let attempt = 0; attempt < 50; attempt++) {
      const printed = Bun.spawnSync(["launchctl", "print", `gui/${process.getuid?.() ?? 0}/${label}`], { stdout: "pipe", stderr: "pipe" });
      const pid = Number(printed.stdout.toString().match(/\bpid\s*=\s*(\d+)/)?.[1]);
      if (printed.exitCode === 0 && Number.isInteger(pid) && pid > 1) return pid;
      Bun.sleepSync(20);
    }
    throw new CamError("SERVICE_LAUNCH_FAILED", `launchd accepted ${label} but did not publish its PID`);
  }
  try {
    const launched = Bun.spawn([process.execPath, script, ...args], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    if (!Number.isInteger(launched.pid) || launched.pid <= 1) throw new Error("launcher returned no PID");
    // Avoid a shell/nohup wrapper: Bun's synchronous process wait may retain a
    // background descendant inside a container and block namespace startup.
    launched.unref();
    return launched.pid;
  } catch (error) {
    throw new CamError("SERVICE_LAUNCH_FAILED", `Could not detach ${script}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function ensureIdleWatcher(service: ManagedService): void {
  if (service.name === "shared") return;
  const path = statePath("watchers", service.name);
  if (livePid(path)) return;
  try { unlinkSync(path); } catch {}
  ensurePrivateDir(dirname(path));
  const pid = launchDetached(launchLabel("watcher", service.name), resolve(import.meta.dir, "idle-watcher.ts"), [JSON.stringify(service)]);
  writePrivateFile(path, String(pid));
}

export async function ensureVestigeService(service: ManagedService, tokenKeychainAccount: string): Promise<"running" | "started"> {
  const pidPath = statePath("pids", service.name), lockPath = statePath("locks", service.name);
  if (await portOpen(service.port)) {
    if (!managedPid(pidPath, service)) throw new CamError("PORT_IN_USE", `Loopback port ${service.port} is occupied by an unmanaged process`);
    if (service.name !== "shared") { touchVestigeService(service.name); ensureIdleWatcher(service); }
    return "running";
  }
  if (!existsSync(binary)) throw new CamError("VESTIGE_NOT_INSTALLED", "Pinned Vestige 2.3.0 binary for this platform is missing; run bun install and approve its official postinstall");
  ensurePrivateDir(service.dataDir);
  ensurePrivateDir(join(runtimeRoot, "logs"));
  ensurePrivateDir(dirname(pidPath)); ensurePrivateDir(dirname(lockPath));
  if (managedPid(pidPath, service)) {
    for (let i = 0; i < 25; i++) { await Bun.sleep(200); if (await portOpen(service.port)) { if (service.name !== "shared") touchVestigeService(service.name); return "running"; } }
    throw new CamError("VESTIGE_START_TIMEOUT", `Vestige ${service.name} has a live PID but port ${service.port} is unavailable`);
  }
  try { unlinkSync(pidPath); } catch {}
  try { unlinkSync(lockPath); } catch {}
  let lock: number;
  try { lock = openSync(lockPath, "wx", 0o600); }
  catch { throw new CamError("VESTIGE_LOCKED", `Vestige domain ${service.name} is locked by another starter`); }
  closeSync(lock);
  const config = { binary, dataDir: service.dataDir, port: service.port, logPath: join(runtimeRoot, "logs", `vestige-${service.name}.log`), tokenKeychainAccount, modelCachePath: modelCacheRoot };
  const pid = launchDetached(launchLabel("service", service.name), runner, [JSON.stringify(config)]);
  writePrivateFile(pidPath, String(pid));
  for (let i = 0; i < 300; i++) {
    await Bun.sleep(200);
    if (await portOpen(service.port)) {
      repairPrivateTree(service.dataDir);
      repairPrivateTree(modelCacheRoot);
      if (service.name !== "shared") {
        touchVestigeService(service.name);
        ensureIdleWatcher(service);
      }
      return "started";
    }
  }
  try { process.kill(pid, "SIGTERM"); } catch {}
  for (const path of [pidPath, lockPath]) { try { unlinkSync(path); } catch {} }
  throw new CamError("VESTIGE_START_TIMEOUT", `Vestige ${service.name} did not open loopback port ${service.port}`);
}

export async function stopVestigeService(service: ManagedService, force = false): Promise<boolean> {
  const pidPath = statePath("pids", service.name), lockPath = statePath("locks", service.name);
  const references = activeVestigeReferences(service.name);
  if (!force && references > 0) throw new CamError("SERVICE_IN_USE", `Refusing to stop ${service.name}: ${references} active gateway reference(s)`);
  const pid = managedPid(pidPath, service);
  if (!pid) {
    for (const path of [pidPath, lockPath, statePath("activity", service.name), statePath("watchers", service.name)]) { try { unlinkSync(path); } catch {} }
    return false;
  }
  process.kill(pid, "SIGTERM");
  for (let i = 0; i < 50; i++) {
    try { process.kill(pid, 0); await Bun.sleep(100); }
    catch { break; }
  }
  const watcherPid = livePid(statePath("watchers", service.name));
  if (process.platform === "darwin") {
    Bun.spawnSync(["launchctl", "remove", launchLabel("service", service.name)], { stdout: "ignore", stderr: "ignore" });
    Bun.spawnSync(["launchctl", "remove", launchLabel("watcher", service.name)], { stdout: "ignore", stderr: "ignore" });
  } else if (watcherPid && watcherPid !== process.pid) { try { process.kill(watcherPid, "SIGTERM"); } catch {} }
  for (const path of [pidPath, lockPath, statePath("activity", service.name), statePath("watchers", service.name)]) { try { unlinkSync(path); } catch {} }
  return true;
}

export async function repairVestigeService(service: ManagedService, tokenKeychainAccount: string): Promise<"running" | "started"> {
  const pidPath = statePath("pids", service.name);
  const open = await portOpen(service.port);
  const pid = managedPid(pidPath, service);
  if (open && pid) return ensureVestigeService(service, tokenKeychainAccount);
  if (open && !pid) throw new CamError("PORT_IN_USE", `Loopback port ${service.port} is occupied by an unmanaged process`);
  if (pid) await stopVestigeService(service, true);
  else {
    for (const path of [pidPath, statePath("locks", service.name), statePath("activity", service.name), statePath("watchers", service.name)]) {
      try { unlinkSync(path); } catch {}
    }
  }
  return ensureVestigeService(service, tokenKeychainAccount);
}

export function vestigeServiceState(service: ManagedService): { pid?: number; references: number; last_activity?: string } {
  const pid = livePid(statePath("pids", service.name));
  const last = vestigeLastActivity(service.name);
  return { ...(pid ? { pid } : {}), references: activeVestigeReferences(service.name), ...(last ? { last_activity: new Date(last).toISOString() } : {}) };
}

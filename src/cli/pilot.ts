import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { modelCacheRoot, runtimeRoot, type Profile } from "../config";
import { CamError } from "../errors";
import { appendPrivateFile, ensurePrivateDir, writePrivateFile } from "../runtime/fs";
import { Registry } from "../runtime/registry";
import { listeningAddresses, runtimePermissionProblems } from "../runtime/system";
import { portOpen, vestigeServiceState, type ManagedService } from "../vestige/manager";

export const pilotMetricSchema = z.enum([
  "recall_hit",
  "recall_miss",
  "incorrect_memory",
  "false_rejection",
  "obsidian_replay",
  "obsidian_duplicate",
  "unauthorized_read",
  "secret_persistence",
  "unrecoverable_data_corruption",
  "availability_failure",
  "correction",
]);
export type PilotMetric = z.infer<typeof pilotMetricSchema>;

const pilotStateSchema = z.object({
  format: z.literal("cross-agent-memory-pilot-v1"),
  profile: z.string(),
  started_at: z.string().datetime(),
  target_end_at: z.string().datetime(),
  required_days: z.literal(14),
}).strict();

type PilotPaths = { state: string; events: string; snapshots: string };
const criticalMetrics = new Set<PilotMetric>(["unauthorized_read", "secret_persistence", "obsidian_duplicate", "unrecoverable_data_corruption"]);

function paths(profileId: string, root: string): PilotPaths {
  const base = join(root, "pilot", profileId);
  return { state: `${base}.json`, events: `${base}.events.jsonl`, snapshots: `${base}.snapshots.jsonl` };
}

function parseJsonLines(path: string): unknown[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line, index) => {
    try { return JSON.parse(line); }
    catch (cause) { throw new CamError("PILOT_CORRUPT", `Invalid JSON at ${path}:${index + 1}`, { cause }); }
  });
}

function loadState(profileId: string, root: string) {
  const path = paths(profileId, root).state;
  if (!existsSync(path)) throw new CamError("PILOT_NOT_STARTED", `Pilot is not started for profile ${profileId}`);
  try { return pilotStateSchema.parse(JSON.parse(readFileSync(path, "utf8"))); }
  catch (cause) { throw new CamError("PILOT_CORRUPT", `Invalid pilot state: ${path}`, { cause }); }
}

export function startPilot(profile: Profile, root = runtimeRoot, now = new Date()): ReturnType<typeof pilotStateSchema.parse> {
  const target = paths(profile.id, root);
  if (existsSync(target.state) || existsSync(target.events) || existsSync(target.snapshots)) throw new CamError("PILOT_EXISTS", `Pilot evidence already exists for profile ${profile.id}`);
  const state = pilotStateSchema.parse({
    format: "cross-agent-memory-pilot-v1",
    profile: profile.id,
    started_at: now.toISOString(),
    target_end_at: new Date(now.getTime() + 14 * 86_400_000).toISOString(),
    required_days: 14,
  });
  writePrivateFile(target.state, JSON.stringify(state, null, 2) + "\n");
  return state;
}

export function recordPilotMetric(profile: Profile, metricInput: string, count = 1, root = runtimeRoot, now = new Date()): void {
  loadState(profile.id, root);
  const metric = pilotMetricSchema.parse(metricInput);
  if (!Number.isInteger(count) || count < 1 || count > 10_000) throw new CamError("PILOT_COUNT", "Pilot metric count must be an integer from 1 to 10000");
  appendPrivateFile(paths(profile.id, root).events, JSON.stringify({ timestamp: now.toISOString(), profile: profile.id, metric, count }) + "\n");
}

function directoryBytes(path: string): number {
  if (!existsSync(path)) return 0;
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) return 0;
  if (stat.isFile()) return stat.size;
  if (!stat.isDirectory()) return 0;
  return readdirSync(path).reduce((total, entry) => total + directoryBytes(join(path, entry)), 0);
}

function managedService(profile: Profile, root: string): ManagedService {
  return {
    name: profile.type === "shared" ? "shared" : profile.id,
    port: profile.vestige.port,
    dataDir: profile.type === "shared" ? join(root, "domains", "shared", "vestige") : join(root, "domains", "projects", profile.id, "vestige"),
  };
}

function processResources(pid?: number): { cpu_percent?: number; rss_bytes?: number } {
  if (!pid) return {};
  const result = Bun.spawnSync(["ps", "-p", String(pid), "-o", "%cpu=,rss="], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) return {};
  const [cpu, rss] = result.stdout.toString().trim().split(/\s+/).map(Number);
  return { ...(Number.isFinite(cpu) ? { cpu_percent: cpu } : {}), ...(Number.isFinite(rss) ? { rss_bytes: rss! * 1024 } : {}) };
}

export async function takePilotSnapshot(profile: Profile, root = runtimeRoot, cacheRoot = modelCacheRoot, now = new Date()) {
  loadState(profile.id, root);
  const domain = profile.type === "shared" ? join(root, "domains", "shared") : join(root, "domains", "projects", profile.id);
  ensurePrivateDir(domain);
  ensurePrivateDir(cacheRoot);
  const database = join(domain, "cam-metadata.sqlite");
  let memoryCount = 0, sqlite = { ok: true, detail: "metadata registry not created yet" };
  if (existsSync(database)) {
    const registry = new Registry(database);
    try { memoryCount = registry.count(); sqlite = registry.integrityCheck(); }
    finally { registry.close(); }
  }
  const service = managedService(profile, root), state = vestigeServiceState(service), listening = await portOpen(service.port);
  const listener = listening ? listeningAddresses(service.port) : undefined;
  const snapshot = {
    timestamp: now.toISOString(),
    profile: profile.id,
    service: { listening, loopback_only: listener?.loopbackOnly ?? null, ...state, ...processResources(state.pid) },
    storage: { domain_bytes: directoryBytes(domain), model_cache_bytes: directoryBytes(cacheRoot), memory_count: memoryCount },
    integrity: { sqlite, runtime_permission_problems: runtimePermissionProblems(domain).length, model_cache_permission_problems: runtimePermissionProblems(cacheRoot, true).length },
  };
  appendPrivateFile(paths(profile.id, root).snapshots, JSON.stringify(snapshot) + "\n");
  return snapshot;
}

function longestConsecutiveDays(timestamps: string[]): number {
  const days = [...new Set(timestamps.map((timestamp) => timestamp.slice(0, 10)))].sort();
  let best = 0, current = 0, previous: number | undefined;
  for (const day of days) {
    const value = Date.parse(`${day}T00:00:00.000Z`);
    current = previous !== undefined && value - previous === 86_400_000 ? current + 1 : 1;
    best = Math.max(best, current); previous = value;
  }
  return best;
}

export function pilotStatus(profile: Profile, root = runtimeRoot, now = new Date()) {
  const state = loadState(profile.id, root);
  const events = parseJsonLines(paths(profile.id, root).events).map((raw) => z.object({ timestamp: z.string().datetime(), profile: z.literal(profile.id), metric: pilotMetricSchema, count: z.number().int().positive() }).strict().parse(raw));
  const snapshots = parseJsonLines(paths(profile.id, root).snapshots).map((raw) => z.object({ timestamp: z.string().datetime(), profile: z.literal(profile.id), service: z.object({ listening: z.boolean(), loopback_only: z.boolean().nullable() }).passthrough(), integrity: z.object({ sqlite: z.object({ ok: z.boolean() }).passthrough(), runtime_permission_problems: z.number().int(), model_cache_permission_problems: z.number().int() }).passthrough() }).passthrough().parse(raw));
  const metrics = Object.fromEntries(pilotMetricSchema.options.map((metric) => [metric, 0])) as Record<PilotMetric, number>;
  for (const event of events) metrics[event.metric] += event.count;
  const critical_incidents = [...criticalMetrics].reduce((total, metric) => total + metrics[metric], 0);
  // Keep every immutable observation, but use the final observation of each UTC
  // day as that day's gate. This makes remediation auditable instead of forcing
  // operators to delete an early failed check or restart a 14-day run.
  const latestByDay = new Map<string, (typeof snapshots)[number]>();
  for (const snapshot of snapshots) latestByDay.set(snapshot.timestamp.slice(0, 10), snapshot);
  const dailySnapshots = [...latestByDay.values()];
  const consecutive_snapshot_days = longestConsecutiveDays(dailySnapshots.map(({ timestamp }) => timestamp));
  const unsafe = ({ service, integrity }: (typeof snapshots)[number]) => !service.listening || service.loopback_only !== true || !integrity.sqlite.ok || integrity.runtime_permission_problems > 0 || integrity.model_cache_permission_problems > 0;
  const badSnapshots = dailySnapshots.filter(unsafe).length;
  const remediatedSnapshots = snapshots.filter(unsafe).length - badSnapshots;
  const gates = {
    elapsed_14_days: now.getTime() >= Date.parse(state.target_end_at),
    consecutive_14_day_evidence: consecutive_snapshot_days >= state.required_days,
    no_critical_incidents: critical_incidents === 0,
    all_snapshots_safe: dailySnapshots.length > 0 && badSnapshots === 0,
  };
  return { ...state, status_at: now.toISOString(), complete: Object.values(gates).every(Boolean), gates, consecutive_snapshot_days, snapshot_count: snapshots.length, snapshot_day_count: dailySnapshots.length, bad_snapshot_count: badSnapshots, remediated_snapshot_count: remediatedSnapshots, critical_incidents, metrics };
}

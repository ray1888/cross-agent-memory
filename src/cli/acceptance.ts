import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, resolve } from "node:path";
import { z } from "zod";
import { loadProfile, profileDir, type Profile } from "../config";
import { backupAttestation } from "./backup";
import { doctor } from "./doctor";
import { nowledgeMappingSchema } from "./migrate";
import { pilotStatus } from "./pilot";
import { realIsolationProbeSchema } from "./real-probe";
import { assertProfileBinding } from "../config";

export type AcceptanceStatus = "pass" | "fail" | "blocked" | "not_run";
export type AcceptanceControl = { id: string; area: string; requirement: string; status: AcceptanceStatus; evidence: string };

function command(command: string[]): { ok: boolean; evidence: string } {
  const result = Bun.spawnSync(command, { cwd: resolve(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe", env: process.env });
  const text = `${result.stdout.toString()}\n${result.stderr.toString()}`.trim();
  const summary = text.split("\n").filter((line) => /pass|fail|error|Ran \d+ tests|tsc/i.test(line)).slice(-8).join("; ");
  return { ok: result.exitCode === 0, evidence: summary || `${command.join(" ")} exited ${result.exitCode}` };
}

function profileRefs(refs: string[]): string[] {
  if (refs.length) return refs;
  try {
    return Array.from(new Bun.Glob("*.json").scanSync(profileDir))
      .filter((name) => !name.endsWith(".disabled.json"))
      .map((name) => resolve(profileDir, name));
  } catch { return []; }
}

function stringArgument(body: string, name: string): string | undefined {
  const match = body.match(new RegExp(`(?:^|\\n)${name}\\s*=\\s*("(?:[^"\\\\]|\\\\.)*")`, "m"));
  if (!match?.[1]) return undefined;
  try { return JSON.parse(match[1]); } catch { return undefined; }
}

function clientInvocation(path: string): { command?: string; args?: string[] } | undefined {
  const body = readFileSync(path, "utf8");
  if (body.trimStart().startsWith("{")) {
    const parsed = JSON.parse(body) as { mcpServers?: Record<string, { command?: string; args?: unknown[] }> };
    const entry = parsed.mcpServers?.["cross-agent-memory"];
    return entry && Array.isArray(entry.args) ? { command: entry.command, args: entry.args.filter((value): value is string => typeof value === "string") } : undefined;
  }
  const table = body.match(/\[mcp_servers\.(cross_agent_memory(?:_shared)?)\]([\s\S]*?)(?=\n\s*\[[^[]|$)/);
  if (!table?.[2]) return undefined;
  const array = table[2].match(/(?:^|\n)args\s*=\s*(\[[\s\S]*?\])/m)?.[1];
  const args = array ? Array.from(array.matchAll(/"(?:[^"\\]|\\.)*"/g), (match) => JSON.parse(match[0]) as string) : undefined;
  return { command: stringArgument(table[2], "command"), args };
}

function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function clientEvidence(paths: string[], profiles: Profile[]): AcceptanceControl {
  if (!paths.length) return { id: "CLIENT-1", area: "client", requirement: "Cursor/Codex clients are installed with profile-bound Gateway entries", status: "not_run", evidence: "No --client-config paths supplied" };
  const missing = paths.map((path) => resolve(path)).filter((path) => !existsSync(path));
  if (missing.length) return { id: "CLIENT-1", area: "client", requirement: "Cursor/Codex clients are installed with profile-bound Gateway entries", status: "fail", evidence: `Missing: ${missing.join(", ")}` };
  const expectedGateway = resolve(import.meta.dir, "../gateway/main.ts");
  const invalid: string[] = [];
  for (const supplied of paths) {
    const path = resolve(supplied);
    try {
      const invocation = clientInvocation(path), args = invocation?.args;
      if (invocation?.command !== "bun" || !args || resolve(args[0] ?? "") !== expectedGateway) throw new Error("invalid Gateway command");
      const profileId = valueAfter(args, "--profile"), sourceAgent = valueAfter(args, "--source-agent"), cwd = valueAfter(args, "--cwd");
      const profile = profiles.find((item) => item.id === profileId);
      if (!profile || !sourceAgent || !profile.allowedAgents.includes(sourceAgent)) throw new Error("unknown profile or disallowed source agent");
      if (sourceAgent === "codex-desktop") {
        if (profile.type !== "shared" || cwd !== undefined) throw new Error("Desktop is not bound exclusively to shared");
      } else {
        if (profile.type !== "project" || !cwd) throw new Error("project client lacks an immutable project binding");
        assertProfileBinding(profile, cwd);
      }
    } catch (error) {
      invalid.push(`${path} (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  return { id: "CLIENT-1", area: "client", requirement: "Cursor/Codex clients are installed with profile-bound Gateway entries", status: invalid.length ? "fail" : "pass", evidence: invalid.length ? `Invalid: ${invalid.join(", ")}` : paths.map((path) => basename(path)).join(", ") };
}

function migrationEvidence(path?: string): AcceptanceControl {
  if (!path) return { id: "MIGRATE-1", area: "migration", requirement: "Nowledge import has reviewed IDs, checksum mapping, 30-day retention, and no thread import", status: "not_run", evidence: "No --migration-map supplied" };
  try {
    const mapping = nowledgeMappingSchema.parse(JSON.parse(readFileSync(resolve(path), "utf8")));
    const selected = new Set(mapping.selected_old_ids);
    const mapped = new Set(mapping.mappings.map((item) => item.old_id));
    const sourcePath = resolve(mapping.source.path);
    const checksum = createHash("sha256").update(readFileSync(sourcePath)).digest("hex");
    const explicit = selected.size === mapped.size
      && [...selected].every((id) => mapped.has(id))
      && checksum === mapping.source.sha256
      && new Date(mapping.retention.retain_source_until).getTime() >= Date.now();
    return { id: "MIGRATE-1", area: "migration", requirement: "Nowledge import has reviewed IDs, checksum mapping, 30-day retention, and no thread import", status: explicit ? "pass" : "fail", evidence: `${mapping.mappings.length} mapped memories; ${mapping.source.threads_retained_not_imported} threads retained, not imported; source ${mapping.source.sha256.slice(0, 12)}…` };
  } catch (error) {
    return { id: "MIGRATE-1", area: "migration", requirement: "Nowledge import has reviewed IDs, checksum mapping, 30-day retention, and no thread import", status: "fail", evidence: error instanceof Error ? error.message : String(error) };
  }
}

function realIsolationEvidence(path: string | undefined, profiles: Profile[]): Pick<AcceptanceControl, "status" | "evidence"> {
  if (!path) return { status: "not_run", evidence: "No --real-isolation-probe artifact supplied" };
  try {
    const probe = realIsolationProbeSchema.parse(JSON.parse(readFileSync(resolve(path), "utf8")));
    const projectBound = profiles.some((profile) => profile.type === "project" && profile.id === probe.project_a);
    const sharedBound = profiles.some((profile) => profile.type === "shared" && profile.id === probe.shared);
    if (!projectBound || !sharedBound) throw new Error("probe project_a/shared do not match the profiles under acceptance");
    if (probe.temporary_project_b === probe.project_a || probe.temporary_project_b === probe.shared) throw new Error("temporary project B is not a distinct domain");
    return {
      status: "pass",
      evidence: `${basename(path)}: native Vestige ${probe.project_a}/${probe.temporary_project_b}/${probe.shared}; cross-domain rejection, concurrent writes, restart persistence, and cleanup verified at ${probe.completed_at}`,
    };
  } catch (error) {
    return { status: "fail", evidence: `Invalid real isolation probe: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export async function acceptance(options: { profiles?: string[]; clientConfigs?: string[]; migrationMap?: string; realIsolationProbe?: string; skipTests?: boolean } = {}) {
  const controls: AcceptanceControl[] = [];
  const refs = profileRefs(options.profiles ?? []);
  const loaded: Profile[] = [];
  for (const ref of refs) { try { loaded.push(await loadProfile(ref)); } catch {} }
  if (options.skipTests) {
    controls.push({ id: "REPO-1", area: "repository", requirement: "Typecheck and complete automated test suite pass", status: "not_run", evidence: "Skipped by --skip-tests" });
  } else {
    const typecheck = command(["bun", "run", "typecheck"]), tests = command(["bun", "test"]);
    const isolation = command(["bun", "test", "tests/integration/service.test.ts", "--test-name-pattern", "proves A/B physical isolation"]);
    const mcp = command(["bun", "test", "tests/unit/server.test.ts"]);
    const recall = command(["bun", "test", "tests/integration/service.test.ts", "--test-name-pattern", "bounds recall content|deduplicates identical conclusions|merges read-only knowledge"]);
    const consistency = command(["bun", "test", "tests/integration/service.test.ts", "--test-name-pattern", "incorrect feedback|replacement of a promoted|replays an offline|forget removes|retains registry state"]);
    const security = command(["bun", "test", "tests/integration/service.test.ts", "tests/unit/persistence.test.ts", "--test-name-pattern", "rejects sensitive content|spool stores|audit log cannot|registry stores"]);
    const lifecycle = command(["bun", "test", "tests/unit/idle-policy.test.ts"]);
    const nativeIsolation = realIsolationEvidence(options.realIsolationProbe, loaded);
    controls.push({ id: "REPO-1", area: "repository", requirement: "Typecheck and complete automated test suite pass", status: typecheck.ok && tests.ok ? "pass" : "fail", evidence: `typecheck: ${typecheck.evidence}; tests: ${tests.evidence}` });
    controls.push({ id: "ISOLATION-1", area: "functional", requirement: "Project A/B physical isolation, shared visibility, concurrent writes, and restart persistence", status: isolation.ok ? nativeIsolation.status : "fail", evidence: isolation.ok ? `Named integration acceptance passed; ${nativeIsolation.evidence}` : isolation.evidence });
    controls.push({ id: "MCP-1", area: "functional", requirement: "Gateway exposes exactly seven public MCP tools", status: mcp.ok ? "pass" : "fail", evidence: mcp.ok ? "SDK listTools exact-set acceptance passed" : mcp.evidence });
    controls.push({ id: "RECALL-1", area: "functional", requirement: "Recall is bounded, project-first, deduplicated, and returns full managed content only through get", status: recall.ok ? "pass" : "fail", evidence: recall.ok ? "Named bounded/deduplicated/merged recall acceptances passed" : recall.evidence });
    controls.push({ id: "CONSISTENCY-1", area: "consistency", requirement: "Correction, forget verification, offline replay exactly once, and promoted replacement semantics", status: consistency.ok ? "pass" : "fail", evidence: consistency.ok ? "Five named consistency acceptances passed" : consistency.evidence });
    controls.push({ id: "SECURITY-1", area: "security", requirement: "Sensitive input is rejected before backend, registry, spool, publisher, and audit persistence", status: security.ok ? "pass" : "fail", evidence: security.ok ? "Named negative persistence-path acceptances passed" : security.evidence });
    controls.push({ id: "LIFECYCLE-1", area: "lifecycle", requirement: "Zero-reference project services stop after 20 minutes while shared and active services remain", status: lifecycle.ok ? "pass" : "fail", evidence: lifecycle.ok ? "Exact-boundary idle lifecycle acceptance passed" : lifecycle.evidence });
  }

  const doctorReport = await doctor(refs);
  const blocks = doctorReport.checks.filter((check) => check.status === "block");
  const warnings = doctorReport.checks.filter((check) => check.status === "warn");
  controls.push({ id: "MACHINE-1", area: "security", requirement: "Loopback/auth/version/permissions/SQLite machine checks have no blocking result", status: blocks.length ? "blocked" : "pass", evidence: blocks.length ? blocks.map((item) => `${item.name}: ${item.detail}`).join("; ") : `${doctorReport.checks.filter((item) => item.status === "pass").length} checks passed; ${warnings.length} warning(s)` });
  controls.push({ id: "CONFIDENTIAL-1", area: "security", requirement: "FileVault, backup, and restore drill gates permit confidential data", status: doctorReport.suitable_for === "confidential" ? "pass" : "blocked", evidence: `doctor suitability: ${doctorReport.suitable_for}` });
  const obsidianChecks = doctorReport.checks.filter((check) => check.name.startsWith("obsidian-rest:"));
  controls.push({ id: "OBSIDIAN-1", area: "obsidian", requirement: "Obsidian Local REST is loopback-only, Keychain-authenticated, and rejects bad auth", status: !obsidianChecks.length ? "not_run" : obsidianChecks.every((item) => item.status === "pass") ? "pass" : obsidianChecks.some((item) => item.status === "block") ? "blocked" : "not_run", evidence: obsidianChecks.length ? obsidianChecks.map((item) => `${item.name}: ${item.detail}`).join("; ") : "No profile with Obsidian publishing configured" });

  if (!loaded.length) controls.push({ id: "PILOT-1", area: "pilot", requirement: "14 consecutive days of safe non-confidential pilot evidence", status: "not_run", evidence: "No profiles configured" });
  for (const profile of loaded) {
    try {
      const status = pilotStatus(profile);
      controls.push({ id: `PILOT-1:${profile.id}`, area: "pilot", requirement: "14 consecutive days of safe non-confidential pilot evidence", status: status.complete ? "pass" : "blocked", evidence: `${status.consecutive_snapshot_days}/14 consecutive days; ${status.critical_incidents} critical incidents` });
    } catch (error) {
      controls.push({ id: `PILOT-1:${profile.id}`, area: "pilot", requirement: "14 consecutive days of safe non-confidential pilot evidence", status: "not_run", evidence: error instanceof Error ? error.message : String(error) });
    }
  }
  controls.push(clientEvidence(options.clientConfigs ?? [], loaded));
  controls.push(migrationEvidence(options.migrationMap));
  const backup = backupAttestation();
  controls.push({ id: "BACKUP-1", area: "recovery", requirement: "Checksum-verified readable export completes an isolated restore drill", status: backup.valid ? "pass" : "not_run", evidence: backup.detail });
  const summary = Object.fromEntries((["pass", "fail", "blocked", "not_run"] as const).map((status) => [status, controls.filter((item) => item.status === status).length]));
  return { format: "cross-agent-memory-acceptance-v1", generated_at: new Date().toISOString(), design: "docs/cross-agent-memory-v1-design.md", complete: summary.fail === 0 && summary.blocked === 0 && summary.not_run === 0, summary, controls };
}

export const acceptanceReportSchema = z.object({ format: z.literal("cross-agent-memory-acceptance-v1"), generated_at: z.string(), complete: z.boolean(), controls: z.array(z.object({ id: z.string(), status: z.enum(["pass", "fail", "blocked", "not_run"]) }).passthrough()) }).passthrough();

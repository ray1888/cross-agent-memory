import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { z } from "zod";
import { runtimeRoot } from "../config";
import { CamError } from "../errors";
import { ensurePrivateDir, writePrivateFile } from "../runtime/fs";

export const backupAttestationPath = join(runtimeRoot, "run", "backup-restore-attestation.json");

const contentRecordSchema = z.object({
  id: z.string().min(1),
  profile: z.string().min(1),
  kind: z.enum(["decision", "preference", "fact", "pitfall", "todo", "correction"]),
  statement: z.string().min(8).max(1200),
  confidence: z.enum(["low", "medium", "high"]),
  stability: z.enum(["transient", "stable"]),
  evidence: z.string().max(500).optional(),
  replaces_id: z.string().optional(),
  source_agent: z.string().min(1),
  status: z.enum(["active", "superseded"]),
  created_at: z.string().min(1),
  updated_at: z.string().min(1),
  origin: z.object({ profile: z.string().min(1), id: z.string().min(1) }).optional(),
}).passthrough();

const exportSchema = z.object({
  format: z.literal("cross-agent-memory-export-v1"),
  exported_at: z.string().min(1),
  profile: z.string().min(1),
  includes_content: z.boolean(),
  count: z.number().int().nonnegative(),
  memories: z.array(z.unknown()),
}).strict();

const manifestSchema = z.object({
  format: z.literal("cross-agent-memory-checksum-v1"),
  file: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.number().int().nonnegative(),
}).strict();

export function checksumManifestPath(exportPath: string): string { return `${exportPath}.sha256.json`; }

export function writeChecksumManifest(exportPath: string, bytes: string): { sha256: string; manifestPath: string } {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const manifestPath = checksumManifestPath(exportPath);
  writePrivateFile(manifestPath, JSON.stringify({ format: "cross-agent-memory-checksum-v1", file: basename(exportPath), sha256, bytes: Buffer.byteLength(bytes) }, null, 2) + "\n");
  return { sha256, manifestPath };
}

export type VerifiedExport = { path: string; profile: string; count: number; sha256: string; includes_content: boolean; restore_drill: boolean };

export function verifyExport(input: string, restoreDrill = false): VerifiedExport {
  const path = resolve(input);
  let bytes: string, manifestValue: unknown, exportValue: unknown;
  try {
    bytes = readFileSync(path, "utf8");
    manifestValue = JSON.parse(readFileSync(checksumManifestPath(path), "utf8"));
    exportValue = JSON.parse(bytes);
  } catch (cause) {
    throw new CamError("EXPORT_VERIFY_READ", `Cannot read export and checksum manifest for ${path}`, { cause });
  }
  const manifest = manifestSchema.parse(manifestValue);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (manifest.file !== basename(path) || manifest.bytes !== Buffer.byteLength(bytes) || manifest.sha256 !== sha256) {
    throw new CamError("EXPORT_CHECKSUM_MISMATCH", `Checksum or byte count does not match ${path}`);
  }
  const payload = exportSchema.parse(exportValue);
  if (payload.count !== payload.memories.length) throw new CamError("EXPORT_COUNT_MISMATCH", `Export declares ${payload.count} records but contains ${payload.memories.length}`);
  if (payload.includes_content) payload.memories.forEach((record, index) => {
    try { contentRecordSchema.parse(record); }
    catch (cause) { throw new CamError("EXPORT_RECORD_INVALID", `Content record ${index} is not restorable`, { cause }); }
  });
  if (restoreDrill) {
    if (!payload.includes_content) throw new CamError("RESTORE_DRILL_NEEDS_CONTENT", "Restore drill requires an export created with --include-content");
    runIsolatedRestoreDrill(payload.memories);
    writePrivateFile(backupAttestationPath, JSON.stringify({ format: "cross-agent-memory-backup-attestation-v1", verified_at: new Date().toISOString(), export_path: path, profile: payload.profile, count: payload.count, sha256 }, null, 2) + "\n");
  }
  return { path, profile: payload.profile, count: payload.count, sha256, includes_content: payload.includes_content, restore_drill: restoreDrill };
}

function runIsolatedRestoreDrill(memories: unknown[]): void {
  ensurePrivateDir(join(runtimeRoot, "run"));
  const directory = mkdtempSync(join(runtimeRoot, "run", "restore-drill-"));
  chmodSync(directory, 0o700);
  const databasePath = join(directory, "restore.sqlite");
  try {
    const db = new Database(databasePath, { create: true, strict: true });
    chmodSync(databasePath, 0o600);
    db.exec("CREATE TABLE restored (ordinal INTEGER PRIMARY KEY, payload TEXT NOT NULL)");
    const insert = db.query("INSERT INTO restored (ordinal, payload) VALUES (?, ?)");
    db.transaction(() => memories.forEach((memory, index) => insert.run(index, JSON.stringify(memory))))();
    const restored = (db.query("SELECT payload FROM restored ORDER BY ordinal").all() as Array<{ payload: string }>).map(({ payload }) => JSON.parse(payload));
    const integrity = db.query("PRAGMA quick_check").get() as Record<string, string>;
    db.close();
    if (!Object.values(integrity).some((value) => value.toLowerCase() === "ok") || JSON.stringify(restored) !== JSON.stringify(memories)) {
      throw new CamError("RESTORE_DRILL_FAILED", "Isolated SQLite restore did not round-trip all records");
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function backupAttestation(): { valid: boolean; detail: string } {
  try {
    const value = JSON.parse(readFileSync(backupAttestationPath, "utf8")) as Record<string, unknown>;
    if (value.format !== "cross-agent-memory-backup-attestation-v1" || typeof value.verified_at !== "string" || typeof value.sha256 !== "string") throw new Error("invalid attestation");
    return { valid: true, detail: `restore drill verified at ${value.verified_at} (${String(value.sha256).slice(0, 12)}…)` };
  } catch { return { valid: false, detail: "no successful export verification and isolated restore drill recorded" }; }
}

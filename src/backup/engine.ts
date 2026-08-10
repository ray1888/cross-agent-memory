import { createHash, randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { CamError } from "../errors";
import { ensurePrivateDir, writePrivateFile } from "../runtime/fs";
import {
  backupCatalogSchema, backupManifestSchema, defaultRetention, type BackupCatalog,
  type BackupCatalogEntry, type BackupManifest, type BackupResource, type BackupScope,
  type RetentionPolicy,
} from "./types";

const EXCLUDES = [
  "macOS Keychain credentials", "CAM_SECRET_DIR", "age private keys", "Baidu Drive credentials",
  "model cache", "logs", "PID and lock files",
];
const SKIP_DIRS = new Set(["backups", "logs", "run", "node_modules", ".git"]);

export type BackupOptions = {
  scope: BackupScope;
  sourceRoot: string;
  backupRoot?: string;
  instanceId?: string;
  vestigeBinary?: string;
  now?: Date;
};

export type VerifyOptions = { restoreDrill?: boolean; vestigeBinary?: string };

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function safeRelative(root: string, path: string): string {
  const value = relative(root, path).split(sep).join("/");
  if (!value || value === ".." || value.startsWith("../")) throw new CamError("BACKUP_PATH_INVALID", `Path escapes source root: ${path}`);
  return value;
}

function safeJoin(root: string, value: string): string {
  if (value.startsWith("/") || value.split("/").includes("..")) throw new CamError("BACKUP_PATH_INVALID", `Unsafe archive path: ${value}`);
  const target = resolve(root, value);
  if (target !== resolve(root) && !target.startsWith(resolve(root) + sep)) throw new CamError("BACKUP_PATH_INVALID", `Unsafe archive path: ${value}`);
  return target;
}

function idFor(date: Date): string {
  return `${date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")}-${randomUUID().slice(0, 8)}`;
}

function defaultInstanceId(scope: BackupScope, sourceRoot: string): string {
  return `${scope}-${createHash("sha256").update(resolve(sourceRoot)).digest("hex").slice(0, 16)}`;
}

function resolveVestigeBinary(explicit?: string): string {
  if (explicit) return resolve(explicit);
  const candidate = resolve(import.meta.dir, "../../node_modules/.bin/vestige");
  if (!existsSync(candidate)) throw new CamError("VESTIGE_CLI_MISSING", `Vestige CLI is required: ${candidate}`);
  return candidate;
}

async function command(args: string[], code = "BACKUP_COMMAND_FAILED"): Promise<void> {
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe", env: process.env });
  const [exit, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  if (exit !== 0) throw new CamError(code, `${basename(args[0] ?? "command")} failed (${exit}): ${stderr.trim().slice(0, 600)}`);
}

async function commandOutput(args: string[], code = "BACKUP_COMMAND_FAILED"): Promise<string> {
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe", env: process.env });
  const [exit, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (exit !== 0) throw new CamError(code, `${basename(args[0] ?? "command")} failed (${exit}): ${stderr.trim().slice(0, 600)}`);
  return stdout;
}

function vacuumInto(source: string, target: string): void {
  ensurePrivateDir(dirname(target));
  const db = new Database(source, { strict: true });
  try {
    const escaped = target.replaceAll("'", "''");
    db.exec(`VACUUM INTO '${escaped}'`);
  } finally { db.close(); }
  chmodSync(target, 0o600);
}

function walk(root: string, visit: (path: string) => void): void {
  if (!existsSync(root)) return;
  for (const name of readdirSync(root)) {
    if (SKIP_DIRS.has(name)) continue;
    const path = join(root, name), stat = lstatSync(path);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) walk(path, visit);
    else if (stat.isFile()) visit(path);
  }
}

function discover(sourceRoot: string, scope: BackupScope): { vestige: string[]; sqlite: string[]; files: string[] } {
  const vestige = new Set<string>(), sqlite: string[] = [], files: string[] = [];
  walk(sourceRoot, (path) => {
    const rel = safeRelative(sourceRoot, path), name = basename(path);
    const parts = rel.split("/"), vestigeIndex = parts.lastIndexOf("vestige");
    if (vestigeIndex >= 0 && vestigeIndex < parts.length - 1) vestige.add(join(sourceRoot, ...parts.slice(0, vestigeIndex + 1)));
    else if (name === "cam-metadata.sqlite" || (scope === "hub" && rel === "hub.sqlite")) sqlite.push(path);
    else if (rel.startsWith("config/") || rel.includes("/spool/") || rel.startsWith("spool/")) files.push(path);
  });
  return { vestige: [...vestige].sort(), sqlite: sqlite.sort(), files: files.sort() };
}

function readCatalog(root: string): BackupCatalog {
  const path = join(root, "catalog.json");
  if (!existsSync(path)) return { format: "cross-agent-memory-backup-catalog-v1", entries: [] };
  try { return backupCatalogSchema.parse(JSON.parse(readFileSync(path, "utf8"))); }
  catch (cause) { throw new CamError("BACKUP_CATALOG_INVALID", `Cannot read backup catalog: ${path}`, { cause }); }
}

function writeCatalog(root: string, catalog: BackupCatalog): void {
  ensurePrivateDir(root);
  const target = join(root, "catalog.json"), temporary = `${target}.${process.pid}.tmp`;
  writePrivateFile(temporary, JSON.stringify(catalog, null, 2) + "\n");
  renameSync(temporary, target);
}

function stageFiles(stage: string): Array<{ path: string; sha256: string; bytes: number }> {
  const result: Array<{ path: string; sha256: string; bytes: number }> = [];
  walk(stage, (path) => {
    const rel = safeRelative(stage, path);
    if (rel === "manifest.json") return;
    result.push({ path: rel, sha256: sha256File(path), bytes: statSync(path).size });
  });
  return result.sort((a, b) => a.path.localeCompare(b.path));
}

export async function runBackup(options: BackupOptions): Promise<BackupCatalogEntry> {
  const sourceRoot = resolve(options.sourceRoot);
  if (!existsSync(sourceRoot)) throw new CamError("BACKUP_SOURCE_MISSING", `Backup source does not exist: ${sourceRoot}`);
  const backupRoot = resolve(options.backupRoot ?? join(sourceRoot, "backups"));
  ensurePrivateDir(backupRoot);
  const now = options.now ?? new Date(), id = idFor(now), stage = mkdtempSync(join(tmpdir(), "cam-backup-stage-"));
  chmodSync(stage, 0o700);
  const resources: BackupResource[] = [];
  try {
    const discovered = discover(sourceRoot, options.scope);
    const vestige = discovered.vestige.length ? resolveVestigeBinary(options.vestigeBinary) : undefined;
    for (const dataDir of discovered.vestige) {
      const source = safeRelative(sourceRoot, dataDir);
      const key = createHash("sha256").update(source).digest("hex").slice(0, 16);
      const exact = `exact/vestige/${key}.tar`, logical = `logical/vestige/${key}.json`;
      ensurePrivateDir(dirname(safeJoin(stage, exact)));
      ensurePrivateDir(dirname(safeJoin(stage, logical)));
      await command([vestige!, "portable-export", "--data-dir", dataDir, safeJoin(stage, exact)], "VESTIGE_BACKUP_FAILED");
      await command([vestige!, "export", "--data-dir", dataDir, "--format", "json", safeJoin(stage, logical)], "VESTIGE_EXPORT_FAILED");
      resources.push({ kind: "vestige", source, exact, logical });
    }
    for (const sourcePath of discovered.sqlite) {
      const source = safeRelative(sourceRoot, sourcePath), exact = `exact/sqlite/${source}`;
      vacuumInto(sourcePath, safeJoin(stage, exact));
      resources.push({ kind: "sqlite", source, exact });
    }
    for (const sourcePath of discovered.files) {
      const source = safeRelative(sourceRoot, sourcePath), exact = `exact/files/${source}`;
      ensurePrivateDir(dirname(safeJoin(stage, exact)));
      copyFileSync(sourcePath, safeJoin(stage, exact)); chmodSync(safeJoin(stage, exact), 0o600);
      resources.push({ kind: "file", source, exact });
    }
    const manifest: BackupManifest = {
      format: "cross-agent-memory-backup-v1", id, created_at: now.toISOString(), scope: options.scope,
      instance_id: options.instanceId ?? defaultInstanceId(options.scope, sourceRoot),
      consistency: "sqlite-online-snapshot", contents: { exact: true, logical: true },
      resources, files: stageFiles(stage), excludes: EXCLUDES,
      hub_restore_invalidates: options.scope === "hub" ? ["sessions", "pats", "unused_invites"] : [],
    };
    writePrivateFile(join(stage, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
    const artifact = join(backupRoot, `${id}.tar.gz`), temporary = `${artifact}.partial`;
    await command(["/usr/bin/tar", "-czf", temporary, "-C", stage, "."], "BACKUP_ARCHIVE_FAILED");
    chmodSync(temporary, 0o600); renameSync(temporary, artifact);
    const entry: BackupCatalogEntry = {
      id, created_at: manifest.created_at, scope: options.scope, instance_id: manifest.instance_id,
      artifact, sha256: sha256File(artifact), bytes: statSync(artifact).size, snapshot_verified: false,
    };
    await verifyBackup(artifact, { vestigeBinary: vestige });
    entry.snapshot_verified = true;
    const catalog = readCatalog(backupRoot); catalog.entries.unshift(entry); writeCatalog(backupRoot, catalog);
    return entry;
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

export function listBackups(backupRoot: string): BackupCatalogEntry[] {
  return readCatalog(resolve(backupRoot)).entries.slice().sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export function updateBackupEntry(backupRoot: string, id: string, update: Partial<BackupCatalogEntry>): BackupCatalogEntry {
  const root = resolve(backupRoot), catalog = readCatalog(root), index = catalog.entries.findIndex((entry) => entry.id === id);
  if (index < 0) throw new CamError("BACKUP_NOT_FOUND", `Backup is not in the catalog: ${id}`);
  catalog.entries[index] = { ...catalog.entries[index]!, ...update };
  writeCatalog(root, catalog);
  return catalog.entries[index]!;
}

async function extractArtifact(artifact: string): Promise<{ directory: string; manifest: BackupManifest }> {
  const directory = mkdtempSync(join(tmpdir(), "cam-backup-verify-")); chmodSync(directory, 0o700);
  try {
    const archive = resolve(artifact);
    const [namesOutput, verboseOutput] = await Promise.all([
      commandOutput(["/usr/bin/tar", "-tzf", archive], "BACKUP_ARCHIVE_INVALID"),
      commandOutput(["/usr/bin/tar", "-tvzf", archive], "BACKUP_ARCHIVE_INVALID"),
    ]);
    const names = namesOutput.split(/\r?\n/).filter(Boolean);
    const entries = verboseOutput.split(/\r?\n/).filter(Boolean);
    if (!names.length || names.length !== entries.length) throw new CamError("BACKUP_ARCHIVE_INVALID", "Backup archive member listing is inconsistent");
    for (let index = 0; index < names.length; index++) {
      const name = names[index]!.replace(/^\.\//, "");
      safeJoin(directory, name || ".");
      const type = entries[index]![0];
      if (type !== "-" && type !== "d") throw new CamError("BACKUP_ARCHIVE_INVALID", `Backup archive contains an unsupported link or special member: ${name}`);
    }
    await command(["/usr/bin/tar", "-xzf", archive, "-C", directory], "BACKUP_EXTRACT_FAILED");
    const manifest = backupManifestSchema.parse(JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8")));
    return { directory, manifest };
  } catch (error) { rmSync(directory, { recursive: true, force: true }); throw error; }
}

function sqliteIntegrity(path: string): void {
  const db = new Database(path, { readonly: true, strict: true });
  try {
    const rows = db.query("PRAGMA integrity_check").all() as Array<Record<string, string>>;
    if (!rows.length || rows.some((row) => !Object.values(row).some((value) => value === "ok"))) throw new CamError("BACKUP_SQLITE_INVALID", `SQLite integrity check failed: ${path}`);
  } finally { db.close(); }
}

async function vestigeDrill(binary: string, directory: string, resource: BackupResource): Promise<void> {
  const target = mkdtempSync(join(tmpdir(), "cam-vestige-drill-")); chmodSync(target, 0o700);
  try {
    await command([binary, "portable-import", "--data-dir", target, safeJoin(directory, resource.exact)], "BACKUP_RESTORE_DRILL_FAILED");
    for (const file of ["vestige.db", "vestige.sqlite", "memory.db"]) if (existsSync(join(target, file))) sqliteIntegrity(join(target, file));
  } finally { rmSync(target, { recursive: true, force: true }); }
}

export async function verifyBackup(artifact: string, options: VerifyOptions = {}): Promise<{ manifest: BackupManifest; restore_drill_passed: boolean }> {
  if (!existsSync(artifact)) throw new CamError("BACKUP_NOT_FOUND", `Backup artifact does not exist: ${artifact}`);
  const { directory, manifest } = await extractArtifact(artifact);
  try {
    const declared = new Set(manifest.files.map((file) => file.path));
    const actual = new Set<string>();
    walk(directory, (path) => {
      const rel = safeRelative(directory, path);
      if (rel !== "manifest.json") actual.add(rel);
    });
    if (declared.size !== manifest.files.length || actual.size !== declared.size || [...actual].some((path) => !declared.has(path))) {
      throw new CamError("BACKUP_MANIFEST_MISMATCH", "Backup archive members do not exactly match the manifest");
    }
    for (const resource of manifest.resources) {
      if (!declared.has(resource.exact) || (resource.logical && !declared.has(resource.logical))) {
        throw new CamError("BACKUP_MANIFEST_MISMATCH", `Backup resource is not covered by the manifest: ${resource.source}`);
      }
    }
    for (const file of manifest.files) {
      const path = safeJoin(directory, file.path);
      if (!existsSync(path) || statSync(path).size !== file.bytes || sha256File(path) !== file.sha256) throw new CamError("BACKUP_CHECKSUM_MISMATCH", `Backup member failed verification: ${file.path}`);
    }
    for (const resource of manifest.resources.filter((value) => value.kind === "sqlite")) sqliteIntegrity(safeJoin(directory, resource.exact));
    if (options.restoreDrill) {
      const vestigeResources = manifest.resources.filter((value) => value.kind === "vestige");
      const vestige = vestigeResources.length ? resolveVestigeBinary(options.vestigeBinary) : undefined;
      for (const resource of vestigeResources) await vestigeDrill(vestige!, directory, resource);
    }
    return { manifest, restore_drill_passed: !!options.restoreDrill };
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

function replaceFile(source: string, target: string, restoreId: string): void {
  ensurePrivateDir(dirname(target));
  const temporary = `${target}.cam-new-${restoreId}`, old = `${target}.cam-old-${restoreId}`;
  copyFileSync(source, temporary); chmodSync(temporary, 0o600);
  if (existsSync(target)) renameSync(target, old);
  for (const suffix of ["-wal", "-shm"]) rmSync(`${target}${suffix}`, { force: true });
  try { renameSync(temporary, target); rmSync(old, { force: true }); }
  catch (error) { if (existsSync(old) && !existsSync(target)) renameSync(old, target); throw error; }
}

async function replaceVestige(binary: string, archive: string, target: string, restoreId: string): Promise<void> {
  ensurePrivateDir(dirname(target));
  const temporary = `${target}.cam-new-${restoreId}`, old = `${target}.cam-old-${restoreId}`;
  rmSync(temporary, { recursive: true, force: true }); ensurePrivateDir(temporary);
  await command([binary, "portable-import", "--data-dir", temporary, archive], "BACKUP_RESTORE_FAILED");
  if (existsSync(target)) renameSync(target, old);
  try { renameSync(temporary, target); rmSync(old, { recursive: true, force: true }); }
  catch (error) { if (existsSync(old) && !existsSync(target)) renameSync(old, target); throw error; }
}

export async function restoreBackup(options: BackupOptions & { artifact: string; mode: "exact"; safetySnapshot?: boolean }): Promise<{ restored: string; safety_backup?: string; manifest: BackupManifest }> {
  const sourceRoot = resolve(options.sourceRoot), artifact = resolve(options.artifact);
  const verified = await verifyBackup(artifact, { restoreDrill: true, vestigeBinary: options.vestigeBinary });
  if (verified.manifest.scope !== options.scope) throw new CamError("BACKUP_SCOPE_MISMATCH", `Backup is ${verified.manifest.scope}, requested restore is ${options.scope}`);
  let safety: BackupCatalogEntry | undefined;
  if (options.safetySnapshot !== false) safety = await runBackup({ ...options, now: new Date() });
  const { directory, manifest } = await extractArtifact(artifact), restoreId = manifest.id.replace(/[^a-zA-Z0-9]/g, "");
  try {
    const vestigeResources = manifest.resources.filter((resource) => resource.kind === "vestige");
    const vestige = vestigeResources.length ? resolveVestigeBinary(options.vestigeBinary) : undefined;
    for (const resource of manifest.resources) {
      const target = safeJoin(sourceRoot, resource.source);
      if (resource.kind === "vestige") await replaceVestige(vestige!, safeJoin(directory, resource.exact), target, restoreId);
      else replaceFile(safeJoin(directory, resource.exact), target, restoreId);
    }
    return { restored: manifest.id, ...(safety ? { safety_backup: safety.id } : {}), manifest };
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

function retentionKeys(date: Date): { day: string; week: string; month: string } {
  const local = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const thursday = new Date(local); thursday.setDate(local.getDate() + 3 - ((local.getDay() + 6) % 7));
  const firstThursday = new Date(thursday.getFullYear(), 0, 4);
  const week = 1 + Math.round(((thursday.getTime() - firstThursday.getTime()) / 86_400_000 - 3 + ((firstThursday.getDay() + 6) % 7)) / 7);
  return { day: `${local.getFullYear()}-${local.getMonth() + 1}-${local.getDate()}`, week: `${thursday.getFullYear()}-W${week}`, month: `${local.getFullYear()}-${local.getMonth() + 1}` };
}

export function retentionSelection(entries: BackupCatalogEntry[], policy: RetentionPolicy = defaultRetention): Set<string> {
  const verified = entries.filter((entry) => entry.snapshot_verified).sort((a, b) => b.created_at.localeCompare(a.created_at));
  const keep = new Set<string>(), buckets = { day: new Set<string>(), week: new Set<string>(), month: new Set<string>() };
  for (const entry of verified) {
    const keys = retentionKeys(new Date(entry.created_at));
    if (buckets.day.size < policy.daily && !buckets.day.has(keys.day)) { buckets.day.add(keys.day); keep.add(entry.id); }
    if (buckets.week.size < policy.weekly && !buckets.week.has(keys.week)) { buckets.week.add(keys.week); keep.add(entry.id); }
    if (buckets.month.size < policy.monthly && !buckets.month.has(keys.month)) { buckets.month.add(keys.month); keep.add(entry.id); }
  }
  if (verified[0]) keep.add(verified[0].id);
  return keep;
}

export function pruneBackups(backupRoot: string, policy: RetentionPolicy = defaultRetention): { kept: string[]; removed: string[] } {
  const root = resolve(backupRoot), catalog = readCatalog(root), keep = retentionSelection(catalog.entries, policy), removed: string[] = [];
  catalog.entries = catalog.entries.filter((entry) => {
    if (!entry.snapshot_verified || keep.has(entry.id)) return true;
    if (existsSync(entry.artifact)) rmSync(entry.artifact);
    removed.push(entry.id); return false;
  });
  writeCatalog(root, catalog);
  return { kept: [...keep], removed };
}

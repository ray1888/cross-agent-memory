import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listBackups, restoreBackup, retentionSelection, runBackup, verifyBackup } from "../../src/backup/engine";
import type { BackupCatalogEntry } from "../../src/backup/types";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function value(path: string): string {
  const db = new Database(path, { readonly: true });
  try { return (db.query("SELECT value FROM state WHERE id = 1").get() as { value: string }).value; }
  finally { db.close(); }
}

describe("backup engine", () => {
  test("creates a verified portable artifact and restores through a safety snapshot", async () => {
    const sourceRoot = mkdtempSync(join(tmpdir(), "cam-backup-source-"));
    const backupRoot = mkdtempSync(join(tmpdir(), "cam-backup-artifacts-"));
    roots.push(sourceRoot, backupRoot);
    const database = join(sourceRoot, "cam-metadata.sqlite");
    const db = new Database(database);
    db.exec("CREATE TABLE state (id INTEGER PRIMARY KEY, value TEXT NOT NULL); INSERT INTO state VALUES (1, 'before')");
    db.close();
    writeFileSync(join(sourceRoot, "config.json"), "ignored");

    const entry = await runBackup({ scope: "local", sourceRoot, backupRoot, now: new Date("2026-08-09T03:00:00.000Z") });
    expect(entry.snapshot_verified).toBe(true);
    expect((await verifyBackup(entry.artifact)).manifest.resources).toHaveLength(1);

    const changed = new Database(database);
    changed.exec("UPDATE state SET value = 'after' WHERE id = 1");
    changed.close();
    const restored = await restoreBackup({ scope: "local", sourceRoot, backupRoot, artifact: entry.artifact, mode: "exact" });

    expect(value(database)).toBe("before");
    expect(typeof restored.safety_backup).toBe("string");
    expect(listBackups(backupRoot)).toHaveLength(2);
    expect(readFileSync(join(backupRoot, "catalog.json"), "utf8")).not.toContain("correct-horse");
  });

  test("keeps the newest verified generations across daily, weekly, and monthly buckets", () => {
    const entries = [0, 1, 2, 8, 40].map((days, index): BackupCatalogEntry => ({
      id: `backup-${index}`,
      created_at: new Date(Date.UTC(2026, 7, 9 - days)).toISOString(),
      scope: "local",
      instance_id: "test",
      artifact: `/tmp/backup-${index}.tar.gz`,
      sha256: "0".repeat(64),
      bytes: 1,
      snapshot_verified: true,
    }));
    const keep = retentionSelection(entries, { daily: 2, weekly: 2, monthly: 2 });
    expect(keep.has("backup-0")).toBe(true);
    expect(keep.has("backup-1")).toBe(true);
    expect(keep.has("backup-4")).toBe(true);
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyExport, writeChecksumManifest } from "../../src/cli/backup";

const directories: string[] = [];

function exportPayload(includesContent = true): Record<string, unknown> {
  return {
    format: "cross-agent-memory-export-v1",
    exported_at: "2026-08-05T00:00:00.000Z",
    profile: "project-a",
    includes_content: includesContent,
    count: 1,
    memories: includesContent ? [{
      id: "mem-1", profile: "project-a", kind: "decision", statement: "Use SQLite for the local metadata registry.",
      confidence: "high", stability: "stable", source_agent: "codex-cli", status: "active",
      created_at: "2026-08-05T00:00:00.000Z", updated_at: "2026-08-05T00:00:00.000Z",
    }] : [{ id: "mem-1", profile: "project-a" }],
  };
}

function writeExport(payload = exportPayload()): { path: string; bytes: string } {
  const directory = mkdtempSync(join(tmpdir(), "cam-backup-test-"));
  directories.push(directory);
  const path = join(directory, "export.json"), bytes = JSON.stringify(payload, null, 2) + "\n";
  writeFileSync(path, bytes);
  writeChecksumManifest(path, bytes);
  return { path, bytes };
}

afterEach(() => { while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true }); });

describe("verified exports", () => {
  test("accepts a checksum-matched, restorable content export", () => {
    const { path } = writeExport();
    expect(verifyExport(path)).toMatchObject({ profile: "project-a", count: 1, includes_content: true, restore_drill: false });
  });

  test("rejects an export changed after its checksum manifest was written", () => {
    const { path, bytes } = writeExport();
    writeFileSync(path, bytes.replace("SQLite", "Postgres"));
    expect(() => verifyExport(path)).toThrow("Checksum or byte count does not match");
  });

  test("requires content when an isolated restore drill is requested", () => {
    const { path } = writeExport(exportPayload(false));
    expect(() => verifyExport(path, true)).toThrow("Restore drill requires an export created with --include-content");
  });
});

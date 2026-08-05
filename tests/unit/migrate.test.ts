import { describe, expect, test } from "bun:test";
import { classifyNowledgeExport, normalizeNowledgeJsonl, nowledgeMappingSchema } from "../../src/cli/migrate";

describe("Nowledge migration classifier", () => {
  test("normalizes official Memory/Thread JSONL without importing thread content", () => {
    const normalized = normalizeNowledgeJsonl('{"id":"m1","content":"A durable fact"}\n', '{"id":"t1"}\n{"id":"t2"}\n');
    expect(normalized.memories).toEqual([{ id: "m1", content: "A durable fact" }]);
    expect(normalized.threads).toEqual([null, null]);
  });

  test("imports memories, ignores threads, and classifies unsafe or duplicate values", () => {
    const report = classifyNowledgeExport({
      memories: [
        { id: "a", content: "Use an isolated database for every project domain." },
        { id: "b", statement: "Use an isolated database for every project domain." },
        { id: "c", content: "password: correct-horse-battery-staple" },
        { id: "d", content: "short" },
        { id: "e", content: "Temporary migration task for today only.", kind: "todo", stability: "transient" },
        { id: "f", content: "Maybe this integration should use another endpoint?", confidence: "low" },
      ],
      threads: [{ id: "never-import" }, { id: "also-never-import" }],
    });
    expect(report.source_threads_ignored).toBe(2);
    expect(report.importable.map((value) => value.old_id)).toEqual(["a"]);
    expect(report.duplicate.map((value) => value.old_id)).toEqual(["b"]);
    expect(report.sensitive.map((value) => value.old_id)).toEqual(["c"]);
    expect(report.invalid.map((value) => value.old_id)).toEqual(["d"]);
    expect(report.short_term.map((value) => value.old_id)).toEqual(["e"]);
    expect(report.manual_review.map((value) => value.old_id)).toEqual(["f"]);
  });

  test("requires explicit non-destructive source retention for at least 30 days", () => {
    const imported = new Date("2026-01-01T00:00:00.000Z");
    const base = {
      format: "cross-agent-memory-nowledge-map-v1",
      imported_at: imported.toISOString(),
      target_profile: "project-a",
      source: { path: "/tmp/export.json", sha256: "a".repeat(64), memories: 11, threads_retained_not_imported: 245 },
      selected_old_ids: ["old-1"],
      mappings: [{ old_id: "old-1", new_id: "11111111-1111-4111-8111-111111111111" }],
    };
    expect(nowledgeMappingSchema.safeParse({ ...base, retention: { minimum_days: 30, retain_source_until: "2026-01-31T00:00:00.000Z", automatic_deletion: false } }).success).toBeTrue();
    expect(nowledgeMappingSchema.safeParse({ ...base, retention: { minimum_days: 30, retain_source_until: "2026-01-30T23:59:59.000Z", automatic_deletion: false } }).success).toBeFalse();
    expect(nowledgeMappingSchema.safeParse({ ...base, selected_old_ids: ["old-1", "old-1"], retention: { minimum_days: 30, retain_source_until: "2026-01-31T00:00:00.000Z", automatic_deletion: false } }).success).toBeFalse();
  });
});

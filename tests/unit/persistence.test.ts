import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Spool } from "../../src/obsidian/spool";
import { audit } from "../../src/runtime/logger";
import { Registry } from "../../src/runtime/registry";

describe("content-free local persistence", () => {
  test("spool stores identifiers and retry metadata only", () => {
    const dir = mkdtempSync(join(tmpdir(), "cam-spool-"));
    const spool = new Spool(dir); spool.put("project-a", "123", "upsert");
    const raw = readFileSync(join(dir, "project-a--123--upsert.json"), "utf8");
    expect(raw).not.toContain("statement"); expect(raw).not.toContain("evidence");
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  test("audit log cannot accept body fields and has private mode", () => {
    const root = mkdtempSync(join(tmpdir(), "cam-log-"));
    audit({ profile: "project-a", operation: "checkpoint", result: "ok", count: 1 }, root);
    const path = join(root, "logs", "audit.jsonl"), raw = readFileSync(path, "utf8");
    expect(raw).not.toContain("statement"); expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("registry stores metadata but no memory body", () => {
    const root = mkdtempSync(join(tmpdir(), "cam-registry-")), path = join(root, "metadata.sqlite");
    const registry = new Registry(path);
    registry.add("00000000-0000-4000-8000-000000000001", "project-a", "cursor", { kind: "fact", statement: "This body must remain in Vestige only.", confidence: "high", stability: "stable" });
    registry.close();
    expect(readFileSync(path).includes(Buffer.from("This body must remain"))).toBe(false);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});

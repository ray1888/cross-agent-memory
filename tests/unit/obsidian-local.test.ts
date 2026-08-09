import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { obsidianProjectionSchema, parseMemoryGetResult, writeObsidianProjection, type ObsidianProjection } from "../../src/obsidian/local";
import type { MemoryRecord } from "../../src/policy/memory";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function record(id = randomUUID()): MemoryRecord {
  return {
    id,
    profile: "project-a",
    source_agent: "codex",
    status: "active",
    kind: "decision",
    statement: "Project exact Hub memories into the local Obsidian Vault.",
    confidence: "high",
    stability: "stable",
    created_at: "2026-08-09T00:00:00.000Z",
    updated_at: "2026-08-09T00:00:00.000Z",
  };
}

function config(vault: string): ObsidianProjection {
  return obsidianProjectionSchema.parse({
    version: 1,
    profile: "project-a",
    endpoint: `http://192.168.1.10:8787/mcp/v1/spaces/${"a".repeat(64)}`,
    vault,
    inbox: "Agent Memory/Inbox/project-a",
    tokenEnv: "CAM_HUB_PAT_CODEX",
    sourceAgent: "cam-obsidian",
  });
}

describe("local Obsidian projection", () => {
  test("stores only a token environment-variable name in projection configuration", () => {
    const parsed = config("/tmp/example-vault");
    expect(parsed.tokenEnv).toBe("CAM_HUB_PAT_CODEX");
    expect(JSON.stringify(parsed)).not.toContain("Bearer");
    expect(() => obsidianProjectionSchema.parse({ ...parsed, token: "secret" })).toThrow();
  });

  test("accepts only an exact, structured memory_get response", () => {
    const item = record();
    const response = { content: [{ type: "text", text: JSON.stringify({ memories: [item] }) }] };
    expect(parseMemoryGetResult(response, [item.id])).toEqual([item]);
    expect(() => parseMemoryGetResult(response, [randomUUID()])).toThrow("exactly match");
  });

  test("atomically writes a managed Markdown note inside the Vault", () => {
    const vault = mkdtempSync(join(tmpdir(), "cam-obsidian-vault-")); roots.push(vault);
    const item = record();
    const path = writeObsidianProjection(config(vault), item);
    const note = readFileSync(path, "utf8");

    expect(path).toBe(join(realpathSync(vault), "Agent Memory", "Inbox", "project-a", `${item.id}.md`));
    expect(note).toContain(`id: "${item.id}"`);
    expect(note).toContain(item.statement);
    expect(existsSync(join(vault, "Agent Memory", "Inbox", "project-a"))).toBeTrue();
  });

  test("rejects endpoint and inbox traversal outside the managed boundary", () => {
    const valid = config("/tmp/example-vault");
    expect(() => obsidianProjectionSchema.parse({ ...valid, endpoint: "http://server:8787/mcp/shared" })).toThrow();
    expect(() => obsidianProjectionSchema.parse({ ...valid, inbox: "Agent Memory/Inbox/../escape" })).toThrow();
  });
});

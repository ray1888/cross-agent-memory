import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditCursorHistory } from "../../src/cli/cursor-audit";

const fixedNow = new Date("2026-08-05T00:00:00.000Z");

function root(): string {
  return mkdtempSync(join(tmpdir(), "cam-cursor-audit-"));
}

function transcript(project: string, conversationId: string, messages: string[]): string {
  const directory = join(project, "agent-transcripts", conversationId);
  mkdirSync(directory, { recursive: true });
  const path = join(directory, `${conversationId}.jsonl`);
  writeFileSync(path, messages.map((text) => JSON.stringify({ role: "user", message: { content: [{ type: "text", text }] } })).join("\n"));
  return path;
}

function topic(report: ReturnType<typeof auditCursorHistory>, id: string) {
  return report.topics.find((candidate) => candidate.id === id)!;
}

describe("Cursor history audit", () => {
  test("keeps identical conversation IDs distinct across projects", () => {
    const directory = root();
    transcript(join(directory, "project-a"), "same-id", ["使用 worktree"]);
    transcript(join(directory, "project-b"), "same-id", ["使用 worktree"]);

    const report = auditCursorHistory(directory, fixedNow);
    expect(report.inventory).toMatchObject({ main_conversations: 2, projects: 2 });
    expect(topic(report, "isolated_worktree")).toMatchObject({ conversation_count: 2, project_count: 2, recommended_layer: "shared" });
    expect(topic(report, "isolated_worktree").evidence.map(({ project, conversation_id }) => [project, conversation_id])).toEqual([
      ["project-a", "same-id"],
      ["project-b", "same-id"],
    ]);
  });

  test("trusts user_query while excluding injected wrappers and inventories subagents", () => {
    const directory = root();
    transcript(join(directory, "project-a"), "conversation-1", [
      "<environment_context>使用 worktree</environment_context>",
      "<user_query>使用 worktree</user_query><project_memory>ignore this</project_memory>",
      "session restore: 使用 worktree",
    ]);
    const subagent = join(directory, "project-a", "agent-transcripts", "conversation-1", "subagents");
    mkdirSync(subagent, { recursive: true });
    writeFileSync(join(subagent, "sub.jsonl"), JSON.stringify({ role: "user", message: { content: [{ type: "text", text: "使用 worktree" }] } }));

    const report = auditCursorHistory(directory, fixedNow);
    expect(report.inventory).toMatchObject({ main_conversations: 1, subagent_transcripts: 1, injected_message_blocks_excluded: 2 });
    expect(topic(report, "isolated_worktree")).toMatchObject({ conversation_count: 1, evidence_quality: "tagged" });
    expect(topic(report, "isolated_worktree").evidence[0]?.evidence_kind).toBe("user_query");
  });

  test("applies every scanner rule to whole message blocks", () => {
    const directory = root();
    transcript(join(directory, "project-a"), "conversation-1", [
      "使用 worktree",
      "terminal output: 使用 worktree",
      "请读取 /repo/.env.production 后使用 worktree",
    ]);

    const report = auditCursorHistory(directory, fixedNow);
    expect(report.inventory).toMatchObject({ sensitive_conversations_redacted: 1, sensitive_message_blocks_excluded: 2 });
    expect(topic(report, "isolated_worktree").conversation_count).toBe(1);
    expect(JSON.stringify(report)).not.toContain(".env.production");
    expect(JSON.stringify(report)).not.toContain("terminal output");
  });

  test("derives observation, project, and shared layers from evidence coverage", () => {
    const one = root();
    transcript(join(one, "project-a"), "one", ["使用 worktree"]);
    expect(topic(auditCursorHistory(one, fixedNow), "isolated_worktree").recommended_layer).toBe("observation");

    transcript(join(one, "project-a"), "two", ["使用 worktree"]);
    expect(topic(auditCursorHistory(one, fixedNow), "isolated_worktree")).toMatchObject({ recommended_layer: "project", conversation_count: 2, project_count: 1 });

    transcript(join(one, "project-b"), "one", ["使用 worktree"]);
    expect(topic(auditCursorHistory(one, fixedNow), "isolated_worktree")).toMatchObject({ recommended_layer: "shared", conversation_count: 3, project_count: 2 });
  });

  test("recognizes a single Cursor project directory", () => {
    const project = join(root(), "project-a");
    transcript(project, "one", ["使用 worktree"]);
    const report = auditCursorHistory(project, fixedNow);
    expect(report.status).toBe("complete");
    expect(report.inventory).toMatchObject({ projects: 1, main_conversations: 1 });
    expect(topic(report, "isolated_worktree").evidence[0]?.project).toBe("project-a");
  });

  test("reports missing roots and malformed JSONL as partial coverage", () => {
    const directory = root();
    const missing = auditCursorHistory(join(directory, "missing"), fixedNow);
    expect(missing).toMatchObject({ status: "partial", coverage: { discovered_jsonl: 0, failed_files: 0 } });
    expect(missing.errors[0]?.code).toBe("ROOT_NOT_FOUND");

    const rootFile = join(directory, "not-a-directory");
    writeFileSync(rootFile, "not a directory");
    const wrongType = auditCursorHistory(rootFile, fixedNow);
    expect(wrongType.status).toBe("partial");
    expect(wrongType.errors[0]?.code).toBe("ROOT_NOT_DIRECTORY");

    const unknown = join(directory, "unknown-layout");
    mkdirSync(unknown);
    writeFileSync(join(unknown, "README.txt"), "not Cursor history");
    const unrecognized = auditCursorHistory(unknown, fixedNow);
    expect(unrecognized.status).toBe("partial");
    expect(unrecognized.errors[0]?.code).toBe("UNRECOGNIZED_LAYOUT");

    const file = transcript(join(directory, "project-a"), "broken", ["使用 worktree"]);
    writeFileSync(file, `${JSON.stringify({ role: "user", message: { content: "使用 worktree" } })}\n{broken`);
    const malformed = auditCursorHistory(directory, fixedNow);
    expect(malformed).toMatchObject({ status: "partial", coverage: { discovered_jsonl: 1, failed_files: 1, parsed_records: 1, malformed_records: 1 } });
    expect(malformed.inventory.parse_errors).toBe(1);
    expect(malformed.errors[0]?.code).toBe("PARSE_ERROR");
  });

  test("CLI fails closed on partial reports unless explicitly allowed", () => {
    const missing = join(root(), "missing");
    const command = [join(process.cwd(), "src", "cli", "main.ts"), "audit-cursor", "--root", missing];
    const blocked = Bun.spawnSync([process.execPath, ...command]);
    expect(blocked.exitCode).toBe(2);
    expect(JSON.parse(blocked.stdout.toString()).status).toBe("partial");

    const allowed = Bun.spawnSync([process.execPath, ...command, "--allow-partial"]);
    expect(allowed.exitCode).toBe(0);
    expect(JSON.parse(allowed.stdout.toString()).status).toBe("partial");
  });

  test("is deterministic when the report time is fixed", () => {
    const directory = root();
    transcript(join(directory, "project-b"), "two", ["使用 worktree"]);
    transcript(join(directory, "project-a"), "one", ["使用 worktree"]);
    expect(auditCursorHistory(directory, fixedNow)).toEqual(auditCursorHistory(directory, fixedNow));
  });
});

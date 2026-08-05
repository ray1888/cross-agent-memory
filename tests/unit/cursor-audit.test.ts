import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditCursorHistory } from "../../src/cli/cursor-audit";

function transcript(path: string, messages: string[]): void {
  mkdirSync(join(path, "agent-transcripts", "conversation-1"), { recursive: true });
  writeFileSync(join(path, "agent-transcripts", "conversation-1", "conversation-1.jsonl"), messages.map((text) => JSON.stringify({ role: "user", message: { content: [{ type: "text", text }] } })).join("\n"));
}

describe("Cursor history audit", () => {
  test("uses main user messages as evidence and only inventories subagents", () => {
    const root = mkdtempSync(join(tmpdir(), "cam-cursor-audit-"));
    transcript(join(root, "project-a"), ["单独开一个 worktree，之后通过 Docker 容器让我手动回归整套服务。"]);
    const subagent = join(root, "project-a", "agent-transcripts", "conversation-1", "subagents");
    mkdirSync(subagent, { recursive: true });
    writeFileSync(join(subagent, "sub.jsonl"), JSON.stringify({ role: "user", message: { content: [{ type: "text", text: "worktree" }] } }));

    const report = auditCursorHistory(root, new Date("2026-08-05T00:00:00.000Z"));
    expect(report.inventory).toMatchObject({ main_conversations: 1, subagent_transcripts: 1, projects: 1, sensitive_conversations_redacted: 0 });
    expect(report.topics.find(({ id }) => id === "isolated_worktree")?.conversation_count).toBe(1);
    expect(report.topics.find(({ id }) => id === "real_environment_acceptance")?.conversation_count).toBe(1);
    expect(report.policy.output_contains_raw_messages).toBe(false);
  });

  test("excludes only credential-like message blocks", () => {
    const root = mkdtempSync(join(tmpdir(), "cam-cursor-audit-"));
    transcript(join(root, "project-secret"), ["使用 worktree", "password: correct-horse-battery-staple"]);
    const report = auditCursorHistory(root);
    expect(report.inventory.sensitive_conversations_redacted).toBe(1);
    expect(report.inventory.sensitive_message_blocks_excluded).toBe(1);
    expect(report.topics.find(({ id }) => id === "isolated_worktree")?.conversation_count).toBe(1);
    expect(JSON.stringify(report)).not.toContain("correct-horse");
  });
});

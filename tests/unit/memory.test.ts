import { describe, expect, test } from "bun:test";
import { checkpointSchema, memoryItemSchema, shouldAutoPromote } from "../../src/policy/memory";

const item = { kind: "decision" as const, statement: "Keep each project in a physically separate memory database.", confidence: "high" as const, stability: "stable" as const };

describe("memory policy", () => {
  test("auto-promotes only stable high-value kinds", () => {
    expect(shouldAutoPromote(item)).toBe(true);
    expect(shouldAutoPromote({ ...item, kind: "fact" })).toBe(false);
    expect(shouldAutoPromote({ ...item, confidence: "medium" })).toBe(false);
  });

  test("rejects unknown fields and oversized batches", () => {
    expect(memoryItemSchema.safeParse({ ...item, secret: "x" }).success).toBe(false);
    expect(checkpointSchema.safeParse({ items: Array.from({ length: 11 }, () => item) }).success).toBe(false);
  });
});

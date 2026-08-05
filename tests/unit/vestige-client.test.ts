import { describe, expect, test } from "bun:test";
import { normalizeVestigeMemories } from "../../src/vestige/client";

describe("Vestige client response normalization", () => {
  test("drops get_batch placeholders for deleted or missing IDs", () => {
    expect(normalizeVestigeMemories({
      results: [
        { id: "deleted", found: false },
        { id: "present", found: true, content: "kept", createdAt: "2026-08-05T00:00:00Z" },
      ],
    })).toEqual([{
      id: "present",
      content: "kept",
      score: undefined,
      createdAt: "2026-08-05T00:00:00Z",
      updatedAt: undefined,
    }]);
  });

  test("rejects malformed records instead of manufacturing partial memories", () => {
    expect(normalizeVestigeMemories({ results: [
      { id: "no-content", found: true },
      { content: "no-id", found: true },
      { id: "valid", content: "body", combinedScore: 0.75 },
    ] })).toEqual([{
      id: "valid",
      content: "body",
      score: 0.75,
      createdAt: undefined,
      updatedAt: undefined,
    }]);
  });
});

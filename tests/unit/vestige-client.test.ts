import { describe, expect, test } from "bun:test";
import { CamError } from "../../src/errors";
import { normalizeVestigeMemories, VestigeClient } from "../../src/vestige/client";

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

describe("Vestige client recovery", () => {
  test("restarts and reconnects once after an established connection is lost", async () => {
    let connectCount = 0, ensureCount = 0, activityCount = 0, closeCount = 0;
    const client = new VestigeClient(43111, "test-token", {
      onActivity: () => { activityCount++; },
      ensureAvailable: async () => { ensureCount++; },
      connect: async () => {
        connectCount++;
        const attempt = connectCount;
        return {
          callTool: async () => {
            if (attempt === 1) throw new Error("socket closed");
            return { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
          },
          close: async () => { closeCount++; },
        };
      },
    });

    expect(await client.status()).toEqual({ ok: true });
    expect({ connectCount, ensureCount, activityCount, closeCount }).toEqual({ connectCount: 2, ensureCount: 1, activityCount: 2, closeCount: 1 });
    await client.close();
  });

  test("retries an initial connection failure but not a Vestige tool error", async () => {
    let connectCount = 0, ensureCount = 0;
    const client = new VestigeClient(43111, "test-token", {
      ensureAvailable: async () => { ensureCount++; },
      connect: async () => {
        connectCount++;
        if (connectCount === 1) throw new Error("connection refused");
        return {
          callTool: async () => ({ isError: true, content: [{ type: "text", text: JSON.stringify({ success: false, error: "invalid request" }) }] }),
          close: async () => {},
        };
      },
    });

    await expect(client.status()).rejects.toMatchObject({ code: "VESTIGE_ERROR" } satisfies Partial<CamError>);
    expect({ connectCount, ensureCount }).toEqual({ connectCount: 2, ensureCount: 1 });
    await client.close();
  });
});

import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { profileSchema } from "../../src/config";
import { pilotStatus, recordPilotMetric, startPilot, takePilotSnapshot } from "../../src/cli/pilot";

function testProfile(port = 45991) {
  return profileSchema.parse({
    version: 1,
    id: "pilot-project",
    type: "project",
    confidential: false,
    approvedRoots: [process.cwd()],
    vestige: { port, tokenKeychainAccount: "pilot-project" },
    sharedVestige: { port: 45992, tokenKeychainAccount: "shared" },
    allowedAgents: ["test"],
    allowCloudAgents: false,
  });
}

describe("14-day pilot evidence", () => {
  test("records only fixed content-free metrics and refuses a second start", () => {
    const profile = testProfile();
    const root = mkdtempSync(join(tmpdir(), "cam-pilot-"));
    startPilot(profile, root, new Date("2026-01-01T00:00:00.000Z"));
    recordPilotMetric(profile, "recall_hit", 2, root, new Date("2026-01-01T01:00:00.000Z"));
    expect(pilotStatus(profile, root, new Date("2026-01-02T00:00:00.000Z")).metrics.recall_hit).toBe(2);
    expect(() => recordPilotMetric(profile, "free-form body", 1, root)).toThrow();
    expect(() => startPilot(profile, root)).toThrow();
  });

  test("requires 14 consecutive safe snapshots, elapsed time, and no critical incident", async () => {
    const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const profile = testProfile(server.port);
    const root = mkdtempSync(join(tmpdir(), "cam-pilot-"));
    const cache = join(root, "cache");
    startPilot(profile, root, new Date("2026-01-01T00:00:00.000Z"));
    try {
      for (let day = 1; day <= 14; day++) {
        await takePilotSnapshot(profile, root, cache, new Date(`2026-01-${String(day).padStart(2, "0")}T12:00:00.000Z`));
      }
    } finally { server.stop(true); }
    const before = pilotStatus(profile, root, new Date("2026-01-14T23:59:59.000Z"));
    expect(before.gates.consecutive_14_day_evidence).toBeTrue();
    expect(before.complete).toBeFalse();
    const ready = pilotStatus(profile, root, new Date("2026-01-15T00:00:01.000Z"));
    expect(ready.complete).toBeTrue();
    recordPilotMetric(profile, "secret_persistence", 1, root, new Date("2026-01-15T01:00:00.000Z"));
    expect(pilotStatus(profile, root, new Date("2026-01-16T00:00:00.000Z")).complete).toBeFalse();
  });

  test("retains failed observations while the final same-day recheck controls the gate", async () => {
    const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const port = probe.port;
    probe.stop(true);
    const profile = testProfile(port);
    const root = mkdtempSync(join(tmpdir(), "cam-pilot-"));
    const cache = join(root, "cache");
    startPilot(profile, root, new Date("2026-01-01T00:00:00.000Z"));
    await takePilotSnapshot(profile, root, cache, new Date("2026-01-01T08:00:00.000Z"));
    const first = pilotStatus(profile, root, new Date("2026-01-01T09:00:00.000Z"));
    expect(first.bad_snapshot_count).toBe(1);
    const server = Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } });
    try { await takePilotSnapshot(profile, root, cache, new Date("2026-01-01T10:00:00.000Z")); }
    finally { server.stop(true); }
    const remediated = pilotStatus(profile, root, new Date("2026-01-01T11:00:00.000Z"));
    expect(remediated.snapshot_count).toBe(2);
    expect(remediated.snapshot_day_count).toBe(1);
    expect(remediated.bad_snapshot_count).toBe(0);
    expect(remediated.remediated_snapshot_count).toBe(1);
  });
});

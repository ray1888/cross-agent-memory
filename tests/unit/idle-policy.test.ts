import { describe, expect, test } from "bun:test";
import { PROJECT_IDLE_TIMEOUT_MS, shouldStopIdleProject } from "../../src/vestige/idle-policy";

describe("project service idle lifecycle", () => {
  const now = 1_000_000_000;

  test("stops a zero-reference project at the exact 20-minute boundary", () => {
    expect(shouldStopIdleProject({ serviceName: "project-a", references: 0, lastActivity: now - PROJECT_IDLE_TIMEOUT_MS, now })).toBeTrue();
  });

  test("keeps active, recently used, uninitialized, and shared services running", () => {
    expect(shouldStopIdleProject({ serviceName: "project-a", references: 1, lastActivity: 0, now })).toBeFalse();
    expect(shouldStopIdleProject({ serviceName: "project-a", references: 0, lastActivity: now - PROJECT_IDLE_TIMEOUT_MS + 1, now })).toBeFalse();
    expect(shouldStopIdleProject({ serviceName: "project-a", references: 0, now })).toBeFalse();
    expect(shouldStopIdleProject({ serviceName: "shared", references: 0, lastActivity: 0, now })).toBeFalse();
  });
});

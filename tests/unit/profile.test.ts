import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertProfileBinding, profileSchema } from "../../src/config";
import { assertAgentAllowed } from "../../src/gateway/bootstrap";

describe("profile binding", () => {
  test("rejects confidential classification on the shared domain", () => {
    const result = profileSchema.safeParse({ version: 1, id: "shared-secret", type: "shared", confidential: true, vestige: { port: 4100, tokenKeychainAccount: "shared" }, allowedAgents: ["test"], allowCloudAgents: false });
    expect(result.success).toBe(false);
  });

  test("requires an explicit non-empty agent allowlist", () => {
    const result = profileSchema.safeParse({ version: 1, id: "shared-test", type: "shared", confidential: false, vestige: { port: 4100, tokenKeychainAccount: "shared" }, allowedAgents: [], allowCloudAgents: false });
    expect(result.success).toBe(false);
  });

  test("enforces the agent allowlist except for explicit administrative operations", () => {
    const profile = profileSchema.parse({ version: 1, id: "shared-test", type: "shared", confidential: false, vestige: { port: 4100, tokenKeychainAccount: "shared" }, allowedAgents: ["cursor"], allowCloudAgents: false });
    expect(() => assertAgentAllowed(profile, "codex-desktop")).toThrow(/not allowed/);
    expect(() => assertAgentAllowed(profile, "cam-admin", true)).not.toThrow();
  });

  test("allows descendants and rejects another project", () => {
    const base = mkdtempSync(join(tmpdir(), "cam-profile-"));
    const approved = join(base, "approved"), child = join(approved, "child"), other = join(base, "other");
    mkdirSync(child, { recursive: true }); mkdirSync(other);
    const profile = profileSchema.parse({ version: 1, id: "project-a", type: "project", confidential: false, approvedRoots: [approved], vestige: { port: 4101, tokenKeychainAccount: "a" }, sharedVestige: { port: 4100, tokenKeychainAccount: "shared" }, allowedAgents: ["test"], allowCloudAgents: false });
    expect(() => assertProfileBinding(profile, child)).not.toThrow();
    expect(() => assertProfileBinding(profile, other)).toThrow(/outside approved roots/);
  });

  test("resolves symlinks before checking containment", () => {
    const base = mkdtempSync(join(tmpdir(), "cam-symlink-"));
    const approved = join(base, "approved"), outside = join(base, "outside"), link = join(approved, "escape");
    mkdirSync(approved); mkdirSync(outside); symlinkSync(outside, link);
    const profile = profileSchema.parse({ version: 1, id: "project-b", type: "project", confidential: false, approvedRoots: [realpathSync(approved)], vestige: { port: 4201, tokenKeychainAccount: "b" }, sharedVestige: { port: 4200, tokenKeychainAccount: "shared" }, allowedAgents: ["test"], allowCloudAgents: false });
    expect(() => assertProfileBinding(profile, link)).toThrow(/outside approved roots/);
  });
});

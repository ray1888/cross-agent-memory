import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Profile } from "../../src/config";
import { renderSharedLaunchAgent } from "../../src/cli/launchd";

const directories: string[] = [];
const shared: Profile = { version: 1, id: "shared-main", type: "shared", confidential: false, vestige: { port: 43110, tokenKeychainAccount: "vestige:shared" }, allowedAgents: ["codex-desktop"], allowCloudAgents: false };
const project = (root: string): Profile => ({ version: 1, id: "project-a", type: "project", confidential: false, approvedRoots: [root], vestige: { port: 43111, tokenKeychainAccount: "vestige:project-a" }, sharedVestige: { port: 43110, tokenKeychainAccount: "vestige:shared" }, allowedAgents: ["cursor"], allowCloudAgents: false });

function directory(): string { const value = mkdtempSync(join(tmpdir(), "cam-launchd-test-")); directories.push(value); return value; }
afterEach(() => { while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true }); });

describe("shared launch agent rendering", () => {
  test("renders an immutable shared supervisor configuration with private permissions", () => {
    const root = directory(), output = join(root, "agent.plist");
    renderSharedLaunchAgent(shared, output);
    const rendered = readFileSync(output, "utf8");
    expect(rendered).toContain("supervise-shared");
    expect(rendered).toContain("shared-main");
    expect(rendered).toContain("<key>KeepAlive</key>");
    expect(rendered).toContain("<key>Umask</key>\n  <integer>63</integer>");
    expect(rendered).not.toContain("__PROFILE_ID__");
    expect(statSync(output).mode & 0o777).toBe(0o600);
  });

  test("rejects project profiles", () => {
    const root = directory();
    expect(() => renderSharedLaunchAgent(project(root), join(root, "agent.plist"))).toThrow("requires a shared profile");
  });
});

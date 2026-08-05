import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Profile } from "../../src/config";
import { installClientConfig, renderClientConfig } from "../../src/cli/client";
import { writeFileSync } from "node:fs";

const directories: string[] = [];
const project = (root: string): Profile => ({ version: 1, id: "project-a", type: "project", confidential: false, approvedRoots: [root], vestige: { port: 43111, tokenKeychainAccount: "vestige:project-a" }, sharedVestige: { port: 43110, tokenKeychainAccount: "vestige:shared" }, allowedAgents: ["cursor", "codex-cli"], allowCloudAgents: false });
const shared: Profile = { version: 1, id: "shared", type: "shared", confidential: false, vestige: { port: 43110, tokenKeychainAccount: "vestige:shared" }, allowedAgents: ["codex-desktop"], allowCloudAgents: false };

function directory(): string { const value = mkdtempSync(join(tmpdir(), "cam-client-test-")); directories.push(value); return value; }
afterEach(() => { while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true }); });

describe("client configuration rendering", () => {
  test("binds Cursor to an approved project root and immutable profile", () => {
    const root = directory(), output = join(root, ".cursor", "mcp.json");
    renderClientConfig("cursor", project(root), root, output);
    const rendered = readFileSync(output, "utf8");
    expect(rendered).toContain('"project-a"');
    expect(rendered).toContain(root);
    expect(rendered).toContain("CAM_OBSIDIAN_CA_CERT_PATH");
    expect(rendered).not.toContain("__RUNTIME_ROOT__");
    expect(rendered).not.toContain("__PROFILE__");
  });

  test("refuses to grant Codex Desktop a project profile", () => {
    const root = directory();
    expect(() => renderClientConfig("codex-desktop", project(root), undefined, join(root, "desktop.json"))).toThrow("only be rendered for a shared profile");
  });

  test("renders Codex Desktop only against shared", () => {
    const root = directory(), output = join(root, "config.toml");
    renderClientConfig("codex-desktop", shared, undefined, output);
    const value = readFileSync(output, "utf8");
    expect(value).toContain("[mcp_servers.cross_agent_memory_shared]");
    expect(value).toContain('"shared"');
  });

  test("installs JSON without discarding unrelated settings or servers", () => {
    const root = directory(), output = join(root, "mcp.json");
    writeFileSync(output, JSON.stringify({ theme: "dark", mcpServers: { existing: { command: "other" } } }));
    installClientConfig("cursor", project(root), root, output);
    const value = JSON.parse(readFileSync(output, "utf8"));
    expect(value.theme).toBe("dark");
    expect(value.mcpServers.existing).toEqual({ command: "other" });
    expect(value.mcpServers["cross-agent-memory"].args).toContain("project-a");
  });

  test("refuses a same-name JSON server unless force is explicit", () => {
    const root = directory(), output = join(root, "mcp.json");
    writeFileSync(output, JSON.stringify({ mcpServers: { "cross-agent-memory": { command: "old" } } }));
    expect(() => installClientConfig("cursor", project(root), root, output)).toThrow("Refusing to replace");
    installClientConfig("cursor", project(root), root, output, true);
    expect(JSON.parse(readFileSync(output, "utf8")).mcpServers["cross-agent-memory"].command).toBe("bun");
  });

  test("installs TOML while preserving unrelated sections", () => {
    const root = directory(), output = join(root, "config.toml");
    writeFileSync(output, 'model = "gpt"\n\n[mcp_servers.other]\ncommand = "other"\n');
    installClientConfig("codex-cli", project(root), root, output);
    const value = readFileSync(output, "utf8");
    expect(value).toContain('model = "gpt"');
    expect(value).toContain("[mcp_servers.other]");
    expect(value).toContain("[mcp_servers.cross_agent_memory]");
  });

  test("force replaces only the managed TOML section", () => {
    const root = directory(), output = join(root, "config.toml");
    writeFileSync(output, '[mcp_servers.cross_agent_memory]\ncommand = "old"\n\n[mcp_servers.cross_agent_memory.env]\nOLD = "value"\n\n[features]\nweb = true\n');
    installClientConfig("codex-cli", project(root), root, output, true);
    const value = readFileSync(output, "utf8");
    expect(value).not.toContain('command = "old"');
    expect(value).not.toContain('OLD = "value"');
    expect(value).toContain("[features]\nweb = true");
  });

  test("safely merges the shared Desktop server into Codex TOML", () => {
    const output = join(directory(), "config.toml");
    writeFileSync(output, '[mcp_servers.nowledge-mem]\nurl = "http://127.0.0.1:14242/mcp"\n');
    installClientConfig("codex-desktop", shared, undefined, output);
    const value = readFileSync(output, "utf8");
    expect(value).toContain("[mcp_servers.nowledge-mem]");
    expect(value).toContain("[mcp_servers.cross_agent_memory_shared]");
  });
});

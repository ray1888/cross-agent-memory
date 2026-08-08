import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadServerConfig } from "../../src/server/config";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("remote server configuration", () => {
  test("resolves profile and cwd paths relative to the server config", async () => {
    const root = mkdtempSync(join(tmpdir(), "cam-server-config-"));
    roots.push(root);
    const path = join(root, "server.json");
    await Bun.write(path, JSON.stringify({
      version: 1,
      routes: [{
        path: "/mcp/project",
        profile: "profiles/project.json",
        sourceAgent: "remote-project",
        cwd: "workspace",
        tokenAccount: "gateway-project",
      }],
    }));

    const config = await loadServerConfig(path);
    expect(config.host).toBe("0.0.0.0");
    expect(config.port).toBe(8787);
    expect(config.routes[0]?.profile).toBe(join(root, "profiles/project.json"));
    expect(config.routes[0]?.cwd).toBe(join(root, "workspace"));
  });

  test("rejects duplicate MCP paths", async () => {
    const root = mkdtempSync(join(tmpdir(), "cam-server-config-"));
    roots.push(root);
    const path = join(root, "server.json");
    const route = {
      path: "/mcp/project",
      profile: "/config/project.json",
      sourceAgent: "remote-project",
      cwd: "/app",
      tokenAccount: "gateway-project",
    };
    await Bun.write(path, JSON.stringify({ version: 1, routes: [route, route] }));
    expect(loadServerConfig(path)).rejects.toThrow("route paths must be unique");
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { HubControlPlane } from "../../src/hub/control-plane";
import { startHub } from "../../src/hub/http";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

async function request(base: string, path: string, init: RequestInit = {}) {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...init.headers },
  });
  return { response, value: response.status === 204 ? {} : await response.json() as Record<string, any> };
}

describe("Hub control API", () => {
  test("creates an isolated MCP Space and regenerates client onboarding", async () => {
    const root = mkdtempSync(join(tmpdir(), "cam-hub-http-"));
    roots.push(root);
    const database = join(root, "hub.sqlite");
    const setup = new HubControlPlane(database);
    const invite = setup.createInvite();
    setup.close();

    const hub = await startHub({
      host: "127.0.0.1",
      port: 0,
      publicUrl: "https://memory.example.test",
      dataRoot: root,
      database,
      runtimeRoot: join(root, "runtime"),
    });
    const base = `http://127.0.0.1:${hub.port}`;
    try {
      expect((await request(base, "/api/v1/register", { method: "POST", body: JSON.stringify({ inviteToken: invite.token, username: "alice", password: "a-long-test-passphrase" }) })).response.status).toBe(201);
      const login = await request(base, "/api/v1/login", { method: "POST", body: JSON.stringify({ username: "alice", password: "a-long-test-passphrase" }) });
      const session = login.value.token as string;
      const auth = { authorization: `Bearer ${session}` };
      const pat = await request(base, "/api/v1/pats", { method: "POST", headers: auth, body: JSON.stringify({ name: "codex" }) });
      expect(pat.value.token).toStartWith("cam_pat_");
      const client = await request(base, "/api/v1/clients", { method: "POST", headers: auth, body: JSON.stringify({ slug: "codex", name: "Codex" }) });
      const project = await request(base, "/api/v1/projects", { method: "POST", headers: auth, body: JSON.stringify({ clientId: client.value.id, slug: "cam", name: "Cross-Agent Memory" }) });
      const space = await request(base, "/api/v1/spaces", { method: "POST", headers: auth, body: JSON.stringify({ projectId: project.value.id }) });
      expect(space.value.spaceId).toMatch(/^[a-f0-9]{64}$/);
      expect(space.value.onboarding.endpoint).toBe(`https://memory.example.test/mcp/v1/spaces/${space.value.spaceId}`);

      const regenerated = await request(base, `/api/v1/onboarding/${space.value.spaceId}`, { headers: auth });
      expect(regenerated.value.onboarding.codexToml).toContain("bearer_token_env_var = \"CAM_HUB_PAT\"");
      const rejected = await request(base, "/api/v1/clients", { method: "POST", headers: { authorization: `Bearer ${pat.value.token}` }, body: JSON.stringify({ slug: "cursor", name: "Cursor" }) });
      expect(rejected.response.status).toBe(401);
    } finally {
      await hub.stop();
    }
  });
});

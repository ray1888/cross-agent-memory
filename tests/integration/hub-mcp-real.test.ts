import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubControlPlane, type SpaceBinding } from "../../src/hub/control-plane";
import { startHub } from "../../src/hub/http";
import { HubMemoryRuntime } from "../../src/hub/namespaces";
import { fetchHubMemories, writeObsidianProjection, type ObsidianProjection } from "../../src/obsidian/local";

type ToolResult = { content?: Array<{ type: string; text?: string }>; isError?: boolean };
type McpPeer = {
  call: (name: string, args?: Record<string, unknown>) => Promise<{ value: any; isError: boolean }>;
  listTools: () => Promise<string[]>;
  close: () => Promise<void>;
};

const realTest = process.env.CAM_REAL_HUB_E2E === "1" ? test : test.skip;
const root = mkdtempSync(join(tmpdir(), "cam-hub-mcp-real-"));
const database = join(root, "hub.sqlite");
const dataRoot = join(root, "data");
let hub: Awaited<ReturnType<typeof startHub>> | undefined;
let base = "";

let alicePat = "";
let bobPat = "";
let expiredPat = "";
let revokedPat = "";
let revokedPatId = "";
let aliceSpace!: SpaceBinding;
let aliceOtherSpace!: SpaceBinding;
let bobSpace!: SpaceBinding;

function resultJson(result: ToolResult): { value: any; isError: boolean } {
  const text = result.content?.find((part) => part.type === "text")?.text;
  if (!text) throw new Error("MCP tool returned no JSON text");
  return { value: JSON.parse(text), isError: result.isError === true };
}

async function peer(space: SpaceBinding, pat: string, agent: string): Promise<McpPeer> {
  const client = new Client({ name: `hub-real-${agent}`, version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp/v1/spaces/${space.spaceId}`), {
    requestInit: { headers: { authorization: `Bearer ${pat}`, "x-cam-client": agent } },
  });
  await client.connect(transport);
  return {
    call: async (name, args = {}) => resultJson(await client.callTool({ name, arguments: args }) as ToolResult),
    listTools: async () => (await client.listTools()).tools.map((tool) => tool.name).sort(),
    close: async () => { await client.close(); },
  };
}

async function checkpoint(connection: McpPeer, statement: string, target: "project" | "shared" = "project") {
  const result = await connection.call("memory_checkpoint", {
    target,
    items: [{ kind: "fact", statement, confidence: "medium", stability: "stable", evidence: "Real Hub acceptance test" }],
  });
  expect(result.isError).toBe(false);
  return result.value.created[0].id as string;
}

beforeAll(async () => {
  if (process.env.CAM_REAL_HUB_E2E !== "1") return;
  const control = new HubControlPlane(database);
  const aliceInvite = control.createInvite();
  const bobInvite = control.createInvite();
  const alice = await control.register({ inviteToken: aliceInvite.token, username: "alice", password: "alice-real-test-passphrase" });
  const bob = await control.register({ inviteToken: bobInvite.token, username: "bob", password: "bob-real-test-passphrase" });

  alicePat = control.createPat(alice.userId, "acceptance").token;
  bobPat = control.createPat(bob.userId, "acceptance").token;
  expiredPat = control.createPat(alice.userId, "expired", { expiresInDays: 1 }, new Date("2000-01-01T00:00:00Z")).token;
  const revoked = control.createPat(alice.userId, "revoked");
  revokedPat = revoked.token;
  revokedPatId = revoked.id;
  expect(control.revokePat(alice.userId, revokedPatId)).toBe(true);

  const cursor = control.createClient(alice.userId, { slug: "cursor", name: "Cursor" });
  const codex = control.createClient(alice.userId, { slug: "codex", name: "Codex" });
  const bobClient = control.createClient(bob.userId, { slug: "cursor", name: "Cursor" });
  aliceSpace = control.createSpace(alice.userId, control.createProject(alice.userId, cursor.id, { slug: "alpha", name: "Alpha" }).id);
  aliceOtherSpace = control.createSpace(alice.userId, control.createProject(alice.userId, codex.id, { slug: "alpha", name: "Alpha" }).id);
  bobSpace = control.createSpace(bob.userId, control.createProject(bob.userId, bobClient.id, { slug: "alpha", name: "Alpha" }).id);
  control.close();

  hub = await startHub({ host: "127.0.0.1", port: 0, publicUrl: "http://127.0.0.1", dataRoot, database, runtimeRoot: dataRoot });
  base = `http://127.0.0.1:${hub.port}`;
}, 120_000);

afterAll(async () => {
  if (hub) await hub.stop();
  rmSync(root, { recursive: true, force: true });
});

describe("real multi-tenant Hub over MCP", () => {
  realTest("serves the hosted tool surface and rejects invalid credentials and paths", async () => {
    const connection = await peer(aliceSpace, alicePat, "cursor");
    try {
      expect(await connection.listTools()).toEqual([
        "memory_checkpoint",
        "memory_feedback",
        "memory_forget",
        "memory_get",
        "memory_recall",
        "memory_status",
      ]);
      const status = await connection.call("memory_status");
      expect(status.isError).toBe(false);
    } finally { await connection.close(); }

    for (const token of ["not-a-pat", expiredPat, revokedPat]) {
      const response = await fetch(`${base}/mcp/v1/spaces/${aliceSpace.spaceId}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" });
      expect(response.status).toBe(401);
    }
    const wrongOwner = await fetch(`${base}/mcp/v1/spaces/${bobSpace.spaceId}`, { method: "POST", headers: { authorization: `Bearer ${alicePat}`, "content-type": "application/json" }, body: "{}" });
    expect(wrongOwner.status).toBe(404);
    for (const path of ["../hub.sqlite", "%2e%2e%2fhub.sqlite", `${aliceSpace.spaceId}/../../hub.sqlite`, "a".repeat(64)]) {
      const response = await fetch(`${base}/mcp/v1/spaces/${path}`, { method: "POST", headers: { authorization: `Bearer ${alicePat}`, "content-type": "application/json" }, body: "{}" });
      expect(response.status).toBe(404);
    }
  }, 120_000);

  realTest("isolates users and client projects while sharing only the owner's shared domain", async () => {
    const [alice, aliceOther, bob] = await Promise.all([
      peer(aliceSpace, alicePat, "cursor"),
      peer(aliceOtherSpace, alicePat, "codex"),
      peer(bobSpace, bobPat, "cursor"),
    ]);
    try {
      const projectId = await checkpoint(alice, "Alice cursor-only project memory for the cobalt telescope acceptance probe.");
      const sharedId = await checkpoint(alice, "Alice shared preference for the amber compass acceptance probe.", "shared");
      const bobId = await checkpoint(bob, "Bob private project memory for the violet sextant acceptance probe.");

      expect((await alice.call("memory_get", { ids: [projectId, sharedId] })).isError).toBe(false);
      expect((await aliceOther.call("memory_get", { ids: [sharedId] })).isError).toBe(false);
      expect((await aliceOther.call("memory_get", { ids: [projectId] })).value.error).toBe("MEMORY_NOT_FOUND");
      expect((await bob.call("memory_get", { ids: [projectId] })).value.error).toBe("MEMORY_NOT_FOUND");
      expect((await bob.call("memory_get", { ids: [sharedId] })).value.error).toBe("MEMORY_NOT_FOUND");
      expect((await alice.call("memory_get", { ids: [bobId] })).value.error).toBe("MEMORY_NOT_FOUND");

      const sharedRecall = await aliceOther.call("memory_recall", { query: "amber compass", limit: 5, detail: "summary" });
      expect(sharedRecall.value.memories.some((memory: any) => memory.id === sharedId && memory.scope === "shared")).toBe(true);
      const projectRecall = await aliceOther.call("memory_recall", { query: "cobalt telescope", limit: 5, detail: "summary" });
      expect(projectRecall.value.memories.some((memory: any) => memory.id === projectId)).toBe(false);
    } finally { await Promise.all([alice.close(), aliceOther.close(), bob.close()]); }
  }, 180_000);

  realTest("projects an exact Hub memory into a local Obsidian Vault over MCP", async () => {
    const connection = await peer(aliceSpace, alicePat, "cursor");
    let id = "";
    try {
      const result = await connection.call("memory_checkpoint", {
        items: [{
          kind: "decision",
          statement: "The local Obsidian projection writes only explicitly selected Hub memories.",
          confidence: "high",
          stability: "stable",
          evidence: "Real Hub-to-Vault acceptance test",
        }],
      });
      expect(result.isError).toBe(false);
      expect(result.value.created[0]).toMatchObject({ promoted: false, publish_recommended: true });
      id = result.value.created[0].id;
    } finally { await connection.close(); }

    const vault = join(root, "obsidian-vault");
    mkdirSync(vault);
    const config: ObsidianProjection = {
      version: 1,
      profile: "acceptance",
      endpoint: `${base}/mcp/v1/spaces/${aliceSpace.spaceId}`,
      vault,
      inbox: "Agent Memory/Inbox/acceptance",
      tokenEnv: "CAM_HUB_REAL_OBSIDIAN_PAT",
      sourceAgent: "cam-obsidian-real-test",
    };
    const records = await fetchHubMemories(config, [id], { CAM_HUB_REAL_OBSIDIAN_PAT: alicePat });
    expect(records.map((record) => record.id)).toEqual([id]);
    const record = records[0];
    if (!record) throw new Error("Hub projection returned no memory");
    const note = writeObsidianProjection(config, record);
    expect(existsSync(note)).toBe(true);
    expect(readFileSync(note, "utf8")).toContain("The local Obsidian projection writes only explicitly selected Hub memories.");
    expect(note.startsWith(realpathSync(vault))).toBe(true);
  }, 180_000);

  realTest("supports feedback, replacement, verified forgetting, safety rejection, and restart persistence", async () => {
    const first = await peer(aliceSpace, alicePat, "cursor");
    const persistentId = await checkpoint(first, "Persistent silver lighthouse memory survives a full Hub restart.");
    expect((await first.call("memory_feedback", { id: persistentId, verdict: "helpful" })).isError).toBe(false);
    const incorrect = await first.call("memory_feedback", {
      id: persistentId,
      verdict: "incorrect",
      replacement: { kind: "correction", statement: "Corrected silver lighthouse memory survives a full Hub restart.", confidence: "high", stability: "stable", evidence: "Verified correction" },
    });
    expect(incorrect.isError).toBe(false);
    const replacementId = incorrect.value.created[0].id as string;

    const disposableId = await checkpoint(first, "Disposable turquoise anchor memory is removed during acceptance.");
    const forgotten = await first.call("memory_forget", { ids: [disposableId], confirm: true });
    expect(forgotten.value.complete).toBe(true);
    expect((await first.call("memory_get", { ids: [disposableId] })).value.error).toBe("MEMORY_NOT_FOUND");

    const unsafe = await first.call("memory_checkpoint", {
      items: [{ kind: "fact", statement: "Never store AWS key AKIAABCDEFGHIJKLMNOP in durable memory.", confidence: "high", stability: "stable" }],
    });
    expect(unsafe.isError).toBe(true);
    expect(unsafe.value.error).toBe("SENSITIVE_CONTENT");
    await first.close();

    await hub!.stop();
    hub = await startHub({ host: "127.0.0.1", port: 0, publicUrl: "http://127.0.0.1", dataRoot, database, runtimeRoot: dataRoot });
    base = `http://127.0.0.1:${hub.port}`;
    const afterRestart = await peer(aliceSpace, alicePat, "cursor");
    try {
      const persisted = await afterRestart.call("memory_get", { ids: [replacementId] });
      expect(persisted.isError).toBe(false);
      expect(persisted.value.memories[0].statement).toContain("Corrected silver lighthouse");
      const recalled = await afterRestart.call("memory_recall", { query: "silver lighthouse", limit: 5, detail: "summary" });
      expect(recalled.value.memories.some((memory: any) => memory.id === replacementId)).toBe(true);
      expect(recalled.value.memories.some((memory: any) => memory.id === persistentId)).toBe(false);
    } finally { await afterRestart.close(); }

    const controlBytes = readFileSync(database);
    for (const plaintext of [alicePat, bobPat, expiredPat, revokedPat, "alice-real-test-passphrase", "bob-real-test-passphrase", "AKIAABCDEFGHIJKLMNOP"])
      expect(controlBytes.includes(Buffer.from(plaintext))).toBe(false);
  }, 240_000);

  realTest("enforces real namespace capacity and evicts idle Vestige processes without data loss", async () => {
    await hub!.stop();
    hub = undefined;
    const runtime = new HubMemoryRuntime(join(root, "capacity-runtime"), { maxActive: 2, idleMs: 0 });
    const lease = await runtime.service(aliceSpace, "capacity-test");
    try {
      expect(((await lease.value.status()).profile as { id: string }).id).toContain("hub-");
      await expect(runtime.service(bobSpace, "capacity-test")).rejects.toMatchObject({ code: "NAMESPACE_CAPACITY" });
    } finally { lease.release(); }
    await Bun.sleep(5);
    expect(await runtime.evictIdle()).toBe(2);
    expect(runtime.stats().active).toBe(0);
    await runtime.close();
  }, 180_000);
});

import { afterEach, describe, expect, test } from "bun:test";
import { profileSchema } from "../../src/config";
import { NoopPublisher, normalizeLoopbackRestUrl, ObsidianRestPublisher, probeObsidianRest, UnavailablePublisher } from "../../src/obsidian/publisher";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

describe("Obsidian read-only knowledge", () => {
  test("treats an unconfigured Obsidian sink as disabled, not offline", async () => {
    const publisher = new NoopPublisher();
    await expect(publisher.delete("project-without-obsidian", "memory-id")).resolves.toBeUndefined();
    expect(await publisher.recall("query", 5, "brief")).toEqual([]);
  });

  test("keeps a configured but unavailable Obsidian sink retryable", async () => {
    const publisher = new UnavailablePublisher();
    await expect(publisher.delete("project-with-obsidian", "memory-id")).rejects.toMatchObject({ code: "OBSIDIAN_UNAVAILABLE" });
  });

  test("rejects non-loopback REST endpoints before any request", () => {
    expect(() => normalizeLoopbackRestUrl("https://example.com:27124")).toThrow();
    expect(() => normalizeLoopbackRestUrl("http://0.0.0.0:27124")).toThrow();
    expect(() => normalizeLoopbackRestUrl("https://127.0.0.1:27124/vault")).toThrow();
    expect(normalizeLoopbackRestUrl("https://localhost:27124/")).toBe("https://localhost:27124");
  });

  test("proves configured auth succeeds and an invalid token is rejected", async () => {
    globalThis.fetch = (async (_input, init) => {
      const auth = new Headers(init?.headers).get("authorization");
      return Response.json({ authenticated: auth === "Bearer secret-token" });
    }) as typeof fetch;
    expect(await probeObsidianRest("https://127.0.0.1:27124", "secret-token")).toEqual({ goodAuth: true, badRejected: true });
  });

  test("passes a private CA only to the Obsidian request", async () => {
    let observed: unknown;
    globalThis.fetch = (async (_input, init) => {
      observed = init;
      return Response.json({ authenticated: true });
    }) as typeof fetch;
    await probeObsidianRest("https://127.0.0.1:27124", "secret-token", "test-ca");
    expect((observed as RequestInit & { tls?: { ca?: string } }).tls?.ca).toBe("test-ca");
  });

  test("recursively reads only allowlisted directories without using vault-wide search", async () => {
    const profile = profileSchema.parse({
      version: 1,
      id: "project-notes",
      type: "project",
      confidential: false,
      approvedRoots: [process.cwd()],
      vestige: { port: 4311, tokenKeychainAccount: "project-notes" },
      sharedVestige: { port: 4312, tokenKeychainAccount: "shared" },
      obsidian: { inboxPath: "Agent Memory/Inbox/project-notes", readOnlyAllowlist: ["Engineering/Curated"] },
      allowedAgents: ["test"],
      allowCloudAgents: false,
    });
    const calls: string[] = [];
    globalThis.fetch = (async (input) => {
      const url = String(input); calls.push(url);
      const path = new URL(url).pathname;
      if (path === "/vault/Engineering/Curated/") return Response.json({ files: ["architecture.md", "nested/", "image.png", "../escape.md"] });
      if (path === "/vault/Engineering/Curated/nested/") return Response.json({ files: ["decision.md"] });
      if (path === "/vault/Engineering/Curated/architecture.md") return new Response("The gateway owns durable structured memory and project isolation.");
      if (path === "/vault/Engineering/Curated/nested/decision.md") return new Response("Use an allowlist for project knowledge.");
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const publisher = new ObsidianRestPublisher(profile, "https://127.0.0.1:27124", "secret-token");
    const result = await publisher.recall("gateway memory", 5, "brief");
    expect(result).toHaveLength(1);
    expect(result[0]?.path).toBe("Engineering/Curated/architecture.md");
    expect(calls.every((url) => !url.includes("/search"))).toBeTrue();
    expect(calls.every((url) => !new URL(url).pathname.startsWith("/vault/Agent%20Memory/Inbox"))).toBeTrue();
    expect(calls.some((url) => new URL(url).pathname === "/vault/")).toBeFalse();
    expect(calls.some((url) => url.includes("escape"))).toBeFalse();
  });

  test("treats a missing allowlisted directory as empty knowledge", async () => {
    const profile = profileSchema.parse({
      version: 1,
      id: "project-empty-notes",
      type: "project",
      confidential: false,
      approvedRoots: [process.cwd()],
      vestige: { port: 4331, tokenKeychainAccount: "project-empty-notes" },
      sharedVestige: { port: 4332, tokenKeychainAccount: "shared" },
      obsidian: { inboxPath: "Agent Memory/Inbox/project-empty-notes", readOnlyAllowlist: ["Curated/Not-Created-Yet"] },
      allowedAgents: ["test"],
      allowCloudAgents: false,
    });
    globalThis.fetch = (async (_input) => new Response("not found", { status: 404 })) as typeof fetch;

    const publisher = new ObsidianRestPublisher(profile, "https://127.0.0.1:27124", "secret-token");
    expect(await publisher.recall("gateway", 5, "summary")).toEqual([]);
  });

  test("skips an unsafe allowlisted note instead of returning its contents", async () => {
    const profile = profileSchema.parse({
      version: 1,
      id: "project-safe",
      type: "project",
      confidential: false,
      approvedRoots: [process.cwd()],
      vestige: { port: 4321, tokenKeychainAccount: "project-safe" },
      sharedVestige: { port: 4322, tokenKeychainAccount: "shared" },
      obsidian: { inboxPath: "Agent Memory/Inbox/project-safe", readOnlyAllowlist: ["Curated/Safe"] },
      allowedAgents: ["test"],
      allowCloudAgents: false,
    });
    globalThis.fetch = (async (input) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/")) return Response.json({ files: ["leak.md"] });
      return new Response("gateway api_key: abcdefghijklmnopqrstuvwxyz123456");
    }) as typeof fetch;
    const publisher = new ObsidianRestPublisher(profile, "https://127.0.0.1:27124", "secret-token");
    expect(await publisher.recall("gateway", 5, "summary")).toEqual([]);
  });
});

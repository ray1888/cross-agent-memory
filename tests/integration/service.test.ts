import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { profileSchema, type Profile } from "../../src/config";
import { MemoryService } from "../../src/gateway/service";
import type { KnowledgePublisher, KnowledgeResult } from "../../src/obsidian/publisher";
import { Spool, type SpoolOperation } from "../../src/obsidian/spool";
import type { MemoryRecord } from "../../src/policy/memory";
import { Registry } from "../../src/runtime/registry";
import type { AuditEvent } from "../../src/runtime/logger";
import type { MemoryBackend, VestigeMemory } from "../../src/vestige/types";

class FakeBackend implements MemoryBackend {
  readonly memories = new Map<string, string>();
  async ingest(content: string, _metadata?: { kind: string; profile: string; sourceAgent: string }): Promise<string> { const id = randomUUID(); this.memories.set(id, content); return id; }
  async recall(query: string, limit: number): Promise<VestigeMemory[]> {
    return [...this.memories].filter(([, body]) => body.toLowerCase().includes(query.toLowerCase())).slice(0, limit).map(([id, content]) => ({ id, content, score: 0.8 }));
  }
  async get(ids: string[]): Promise<VestigeMemory[]> { return ids.flatMap((id) => this.memories.has(id) ? [{ id, content: this.memories.get(id) }] : []); }
  async delete(ids: string[]): Promise<{ deleted: string[]; failed: string[] }> { const deleted = ids.filter((id) => this.memories.delete(id)); return { deleted, failed: ids.filter((id) => !deleted.includes(id)) }; }
  async feedback(): Promise<void> {}
  async status(): Promise<Record<string, unknown>> { return { ok: true }; }
}

class FakePublisher implements KnowledgePublisher {
  readonly applied: Array<{ operation: SpoolOperation; id: string; origin?: MemoryRecord["origin"] }> = [];
  readonly deleted: string[] = [];
  constructor(private fail = false) {}
  setOnline(): void { this.fail = false; }
  async apply(operation: SpoolOperation, record: MemoryRecord): Promise<void> { if (this.fail) throw new Error("offline"); this.applied.push({ operation, id: record.id, ...(record.origin ? { origin: record.origin } : {}) }); }
  async delete(_profile: string, id: string): Promise<void> { if (this.fail) throw new Error("offline"); this.deleted.push(id); }
}

class KnowledgeFakePublisher extends FakePublisher {
  async recall(): Promise<KnowledgeResult[]> {
    return [{ source: "obsidian", path: "Engineering/decisions.md", excerpt: "Durable memory belongs behind the gateway.", score: 0.7 }];
  }
}

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(profileId = "project-a", publisher = new FakePublisher()) {
  const root = mkdtempSync(join(tmpdir(), "cam-service-")); roots.push(root);
  const backend = new FakeBackend();
  const registry = new Registry(join(root, `${profileId}.sqlite`));
  const spool = new Spool(join(root, "spool"));
  const profile = profileSchema.parse({ version: 1, id: profileId, type: "project", confidential: false, approvedRoots: [root], vestige: { port: 4111, tokenKeychainAccount: profileId }, sharedVestige: { port: 4112, tokenKeychainAccount: "shared" }, allowedAgents: ["test"], allowCloudAgents: false }) as Profile;
  const service = new MemoryService(profile, [{ name: profileId, backend, registry, writable: true, priority: 0.1 }], publisher, spool, "test", () => {});
  return { root, backend, registry, spool, publisher, profile, service };
}

const stableDecision = { kind: "decision" as const, statement: "Use the gateway boundary for every durable memory write.", confidence: "high" as const, stability: "stable" as const };

describe("memory service boundaries", () => {
  test("proves A/B physical isolation, shared visibility, concurrency, and restart persistence", async () => {
    const a = fixture("project-a-isolation");
    const b = fixture("project-b-isolation");
    const sharedBackend = new FakeBackend();
    const sharedRegistry = new Registry(join(a.root, "shared-isolation.sqlite"));
    const sharedStatement = "Shared isolation marker is visible to both approved projects.";
    const sharedId = await sharedBackend.ingest(sharedStatement, { kind: "fact", profile: "shared", sourceAgent: "test" });
    sharedRegistry.add(sharedId, "shared", "test", { kind: "fact", statement: sharedStatement, confidence: "high", stability: "stable" });
    const makeService = (own: ReturnType<typeof fixture>) => new MemoryService(own.profile, [
      { name: own.profile.id, backend: own.backend, registry: own.registry, writable: true, priority: 0.1 },
      { name: "shared", backend: sharedBackend, registry: sharedRegistry, writable: false, priority: 0 },
    ], own.publisher, own.spool, "test", () => {});
    const serviceA = makeService(a), serviceB = makeService(b);
    const aId = (await serviceA.checkpoint({ items: [{ kind: "fact", statement: "Project Alpha isolation marker alpha-only.", confidence: "high", stability: "transient" }] })).created[0]!.id;
    const bId = (await serviceB.checkpoint({ items: [{ kind: "fact", statement: "Project Beta isolation marker beta-only.", confidence: "high", stability: "transient" }] })).created[0]!.id;

    expect(a.registry.get(aId)).toBeDefined();
    expect(b.registry.get(aId)).toBeUndefined();
    expect(b.registry.get(bId)).toBeDefined();
    expect(a.registry.get(bId)).toBeUndefined();
    expect((await serviceA.recall("alpha-only", 10)).memories.map((item) => item.id)).toEqual([aId]);
    expect((await serviceA.recall("beta-only", 10)).memories).toEqual([]);
    expect((await serviceB.recall("beta-only", 10)).memories.map((item) => item.id)).toEqual([bId]);
    expect((await serviceB.recall("alpha-only", 10)).memories).toEqual([]);
    expect((await serviceA.recall("Shared isolation marker", 10)).memories.map((item) => item.id)).toContain(sharedId);
    expect((await serviceB.recall("Shared isolation marker", 10)).memories.map((item) => item.id)).toContain(sharedId);
    await expect(serviceA.get([bId])).rejects.toThrow("not available");
    await expect(serviceA.forget([bId], true)).rejects.toThrow("not available in the writable domain");

    const concurrent = await Promise.all(Array.from({ length: 40 }, (_, index) => serviceA.checkpoint({ items: [{ kind: "fact", statement: `Concurrent Alpha record ${index}.`, confidence: "medium", stability: "transient" }] })));
    const concurrentIds = concurrent.map((result) => result.created[0]!.id);
    expect(new Set(concurrentIds).size).toBe(40);
    expect(concurrentIds.every((id) => a.registry.get(id) && !b.registry.get(id))).toBeTrue();

    const restartedA = makeService(a);
    expect((await restartedA.get([aId])).memories[0]?.statement).toContain("alpha-only");
    expect((await restartedA.recall("Concurrent Alpha record 39", 10)).memories.map((item) => item.id)).toContain(concurrentIds[39]!);
  });

  test("writes only to the project domain and recalls approved shared memory", async () => {
    const own = fixture();
    const sharedBackend = new FakeBackend();
    const sharedRegistry = new Registry(join(own.root, "shared.sqlite"));
    const sharedId = await sharedBackend.ingest("Shared engineering convention for durable memory.", { kind: "fact", profile: "shared", sourceAgent: "test" });
    sharedRegistry.add(sharedId, "shared", "test", { kind: "fact", statement: "Shared engineering convention for durable memory.", confidence: "high", stability: "stable" });
    const service = new MemoryService(own.profile, [
      { name: "project-a", backend: own.backend, registry: own.registry, writable: true, priority: 0.1 },
      { name: "shared", backend: sharedBackend, registry: sharedRegistry, writable: false, priority: 0 },
    ], own.publisher, own.spool, "test", () => {});
    const created = await service.checkpoint({ items: [{ ...stableDecision, stability: "transient" }] });
    expect(own.backend.memories.has(created.created[0]!.id)).toBeTrue();
    expect(sharedBackend.memories.has(created.created[0]!.id)).toBeFalse();
    expect((await service.recall("durable memory", 10)).memories.map((m) => m.profile).sort()).toEqual(["project-a", "shared"]);
    expect(service.forget([sharedId], true)).rejects.toThrow("not available in the writable domain");
  });

  test("bounds recall content and leaves full managed content to memory_get", async () => {
    const f = fixture("project-recall-boundary");
    const statement = `recall-boundary ${"x".repeat(900)}`;
    const id = (await f.service.checkpoint({ items: [{ kind: "decision", statement, confidence: "high", stability: "transient" }] })).created[0]!.id;

    const brief = await f.service.recall("recall-boundary", 5, "brief");
    const summary = await f.service.recall("recall-boundary", 5, "summary");
    const full = await f.service.get([id]);

    expect(brief.memories[0]?.statement).toHaveLength(240);
    expect(summary.memories[0]?.statement).toHaveLength(700);
    expect(full.memories[0]?.statement).toBe(statement);
  });

  test("deduplicates identical conclusions across project and shared domains", async () => {
    const own = fixture("project-deduplicate");
    const sharedBackend = new FakeBackend();
    const sharedRegistry = new Registry(join(own.root, "shared-deduplicate.sqlite"));
    const statement = "Use one canonical release checklist for every deployment.";
    const sharedId = await sharedBackend.ingest(statement, { kind: "decision", profile: "shared", sourceAgent: "test" });
    sharedRegistry.add(sharedId, "shared", "test", { kind: "decision", statement, confidence: "high", stability: "stable" });
    const service = new MemoryService(own.profile, [
      { name: own.profile.id, backend: own.backend, registry: own.registry, writable: true, priority: 0.1 },
      { name: "shared", backend: sharedBackend, registry: sharedRegistry, writable: false, priority: 0 },
    ], own.publisher, own.spool, "test", () => {});
    await service.checkpoint({ items: [{ kind: "decision", statement, confidence: "high", stability: "transient" }] });

    const result = await service.recall("canonical release checklist", 10, "summary");

    expect(result.memories).toHaveLength(1);
    expect(result.memories[0]?.profile).toBe("project-deduplicate");
  });

  test("merges read-only knowledge with structured memory under one total limit", async () => {
    const f = fixture("project-knowledge", new KnowledgeFakePublisher());
    await f.service.checkpoint({ items: [{ ...stableDecision, stability: "transient" }] });
    const result = await f.service.recall("gateway", 1);
    expect(result.memories).toHaveLength(1);
    expect(result.knowledge).toHaveLength(0);
    const expanded = await f.service.recall("gateway", 2);
    expect(expanded.memories).toHaveLength(1);
    expect(expanded.knowledge).toEqual([{ source: "obsidian", path: "Engineering/decisions.md", excerpt: "Durable memory belongs behind the gateway.", score: 0.7 }]);
  });

  test("incorrect feedback creates a correction and hides the superseded memory", async () => {
    const f = fixture();
    const oldId = (await f.service.checkpoint({ items: [{ ...stableDecision, stability: "transient" }] })).created[0]!.id;
    const result = await f.service.feedback(oldId, "incorrect", { kind: "correction", statement: "Use an isolated gateway for each approved project memory domain.", confidence: "high", stability: "stable" });
    const newId = (result.created as Array<{ id: string }>)[0]!.id;
    expect(f.registry.get(oldId)?.status).toBe("superseded");
    expect((await f.service.recall("gateway", 10)).memories.map((m) => m.id)).toEqual([newId]);
  });

  test("replacement of a promoted memory publishes both note states even when replacement is transient", async () => {
    const f = fixture("project-curated-replacement");
    const oldId = (await f.service.checkpoint({ items: [{ ...stableDecision, stability: "transient" }] })).created[0]!.id;
    await f.service.promote([oldId]);
    const result = await f.service.feedback(oldId, "incorrect", { kind: "correction", statement: "Route durable writes through the profile-bound gateway only.", confidence: "medium", stability: "transient" });
    const replacement = (result.created as Array<{ id: string; promoted: boolean }>)[0]!;
    expect(replacement.promoted).toBeTrue();
    expect(f.registry.get(replacement.id)?.promoted).toBe(1);
    expect(f.publisher.applied.slice(-2)).toEqual([{ operation: "upsert", id: replacement.id }, { operation: "supersede", id: oldId }]);
  });

  test("keeps memory body out of the offline spool", async () => {
    const publisher = new FakePublisher(true);
    const f = fixture("project-b", publisher);
    const result = await f.service.checkpoint({ items: [stableDecision] });
    expect(result.created[0]?.promoted).toBeTrue();
    expect(f.spool.count("project-b")).toBe(1);
    expect(JSON.stringify(f.spool.list())).not.toContain(stableDecision.statement);
  });

  test("defers Hub publishing without reporting a note as promoted", async () => {
    const f = fixture("project-hub-deferred");
    const service = new MemoryService(
      f.profile,
      [{ name: f.profile.id, backend: f.backend, registry: f.registry, writable: true, priority: 0.1 }],
      f.publisher,
      f.spool,
      "test",
      () => {},
      { deferredPublishing: true },
    );

    const result = await service.checkpoint({ items: [stableDecision] });
    const created = result.created[0]!;

    expect(created.promoted).toBeFalse();
    expect(created.publish_recommended).toBeTrue();
    expect(f.registry.get(created.id)?.promoted).toBe(0);
    expect(f.publisher.applied).toEqual([]);
    expect(f.spool.count(f.profile.id)).toBe(0);
  });

  test("rejects sensitive content before it reaches any backend, registry, spool, publisher, or audit log", async () => {
    const root = mkdtempSync(join(tmpdir(), "cam-sensitive-")); roots.push(root);
    const backend = new FakeBackend();
    const registry = new Registry(join(root, "registry.sqlite"));
    const spool = new Spool(join(root, "spool"));
    const publisher = new FakePublisher();
    const events: AuditEvent[] = [];
    const profile = profileSchema.parse({ version: 1, id: "project-sensitive", type: "project", confidential: false, approvedRoots: [root], vestige: { port: 4111, tokenKeychainAccount: "sensitive" }, sharedVestige: { port: 4112, tokenKeychainAccount: "shared" }, allowedAgents: ["test"], allowCloudAgents: false }) as Profile;
    const service = new MemoryService(profile, [{ name: profile.id, backend, registry, writable: true, priority: 0.1 }], publisher, spool, "test", (event) => events.push(event));
    const secret = "password: correct-horse-battery-staple";
    await expect(service.checkpoint({ items: [{ ...stableDecision, statement: secret }] })).rejects.toThrow();
    expect(backend.memories.size).toBe(0);
    expect(registry.count()).toBe(0);
    expect(spool.list()).toEqual([]);
    expect(publisher.applied).toEqual([]);
    expect(events).toEqual([]);
  });

  test("replays an offline Obsidian write exactly once", async () => {
    const publisher = new FakePublisher(true);
    const f = fixture("project-retry", publisher);
    const id = (await f.service.checkpoint({ items: [stableDecision] })).created[0]!.id;
    publisher.setOnline();
    const replay = await f.service.flushPending(new Date(Date.now() + 60_000));
    expect(replay).toEqual({ applied: 1, pending: 0 });
    expect(publisher.applied).toEqual([{ operation: "upsert", id }]);
    await f.service.flushPending(new Date(Date.now() + 120_000));
    expect(publisher.applied).toHaveLength(1);
  });

  test("republishes an already promoted shared copy after origin metadata is attached", async () => {
    const f = fixture("project-shared-origin");
    const id = (await f.service.checkpoint({ items: [stableDecision] })).created[0]!.id;
    const origin = { profile: "project-a", id: randomUUID() };
    await f.service.setOrigin(id, origin);
    expect(f.publisher.applied).toHaveLength(2);
    expect(f.publisher.applied[1]).toEqual({ operation: "upsert", id, origin });
  });

  test("forget removes Vestige content, registry metadata, and pending spool work", async () => {
    const publisher = new FakePublisher(true);
    const f = fixture("project-c", publisher);
    const id = (await f.service.checkpoint({ items: [stableDecision] })).created[0]!.id;
    expect(f.spool.count("project-c")).toBe(1);
    const result = await f.service.forget([id], true);
    expect(f.backend.memories.has(id)).toBeFalse();
    expect(f.registry.get(id)).toBeUndefined();
    expect(f.spool.count("project-c")).toBe(1);
    expect(result.complete).toBeFalse();
    expect(result.verification).toEqual({ by_id_remaining: [], hybrid_recall_remaining: [], passed: true });
    expect(f.spool.list()[0]?.operation).toBe("delete");
  });

  test("retains registry state when Vestige deletion cannot be verified", async () => {
    const f = fixture("project-delete-verification");
    const id = (await f.service.checkpoint({ items: [{ ...stableDecision, stability: "transient" }] })).created[0]!.id;
    const originalGet = f.backend.get.bind(f.backend);
    f.backend.get = async (ids) => {
      if (!f.backend.memories.has(id) && ids.includes(id)) return [{ id, content: "stale indexed content" }];
      return originalGet(ids);
    };
    const result = await f.service.forget([id], true);
    expect(result.complete).toBeFalse();
    expect((result.verification as { passed: boolean }).passed).toBeFalse();
    expect(f.registry.get(id)).toBeDefined();
    expect(f.publisher.deleted).toEqual([]);
  });
});

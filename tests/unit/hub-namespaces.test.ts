import { describe, expect, test } from "bun:test";
import { NamespaceRuntime, namespaceKey, namespacePaths, reserveAvailablePort } from "../../src/hub/namespaces";

const userId = "11111111-1111-4111-8111-111111111111";
const clientId = "22222222-2222-4222-8222-222222222222";
const projectId = "33333333-3333-4333-8333-333333333333";

describe("Hub namespace runtime", () => {
  test("derives opaque, stable and physically distinct paths", () => {
    const shared = { scope: "shared" as const, userId };
    const project = { scope: "project" as const, userId, clientId, projectId };
    expect(namespaceKey(shared)).not.toBe(namespaceKey(project));
    expect(namespacePaths("/tmp/cam", shared).root).toContain(namespaceKey(shared));
    expect(namespacePaths("/tmp/cam", project).root).toContain(namespaceKey(project));
  });

  test("deduplicates concurrent starts, enforces capacity and evicts idle leases", async () => {
    let starts = 0, closes = 0, now = 0;
    const runtime = new NamespaceRuntime(async (key) => ({ value: `${key}:${++starts}`, close: async () => { closes++; } }), { maxActive: 1, idleMs: 20, now: () => now });
    const [one, two] = await Promise.all([runtime.acquire("same"), runtime.acquire("same")]);
    expect(one.value).toBe(two.value);
    expect(starts).toBe(1);
    await expect(runtime.acquire("other")).rejects.toThrow();
    one.release(); two.release(); now = 20;
    expect(await runtime.evictIdle()).toBe(1);
    expect(closes).toBe(1);
    await runtime.close();
  });

  test("reserves distinct ports when namespace probes complete concurrently", async () => {
    const used = new Set<number>();
    const probe = async () => { await Bun.sleep(5); return false; };
    const ports = await Promise.all([
      reserveAvailablePort(used, 44000, 44002, probe),
      reserveAvailablePort(used, 44000, 44002, probe),
      reserveAvailablePort(used, 44000, 44002, probe),
    ]);
    expect(ports.sort()).toEqual([44000, 44001, 44002]);
  });
});

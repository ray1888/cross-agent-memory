import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { z } from "zod";
import type { Profile } from "../config";
import { loadProfile, runtimeRoot } from "../config";
import { CamError } from "../errors";
import { createMemoryService } from "../gateway/bootstrap";
import { KEYCHAIN_SERVICE, writeSecret } from "../runtime/keychain";
import { Registry } from "../runtime/registry";
import { stopVestigeService } from "../vestige/manager";

function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") return server.close(() => reject(new Error("Could not allocate a loopback port")));
      server.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}

function deleteProbeSecret(account: string): void {
  Bun.spawnSync(["security", "delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account], { stdout: "ignore", stderr: "ignore" });
}

export type RealIsolationProbe = {
  format: "cross-agent-memory-real-isolation-probe-v1";
  completed_at: string;
  project_a: string;
  temporary_project_b: string;
  shared: string;
  checks: {
    project_a_cannot_get_project_b: true;
    project_b_can_get_own: true;
    project_b_can_get_shared: true;
    concurrent_writes_readable: true;
    restart_persistence: true;
    cleanup_complete: true;
  };
};

export const realIsolationProbeSchema = z.object({
  format: z.literal("cross-agent-memory-real-isolation-probe-v1"),
  completed_at: z.iso.datetime(),
  project_a: z.string().min(1),
  temporary_project_b: z.string().min(1),
  shared: z.string().min(1),
  checks: z.object({
    project_a_cannot_get_project_b: z.literal(true),
    project_b_can_get_own: z.literal(true),
    project_b_can_get_shared: z.literal(true),
    concurrent_writes_readable: z.literal(true),
    restart_persistence: z.literal(true),
    cleanup_complete: z.literal(true),
  }).strict(),
}).strict();

export async function runRealIsolationProbe(projectARef: string, sharedRef: string): Promise<RealIsolationProbe> {
  const projectA = await loadProfile(projectARef), shared = await loadProfile(sharedRef);
  if (projectA.type !== "project" || shared.type !== "shared") throw new CamError("PROBE_PROFILE", "real isolation probe requires one project profile and one shared profile");
  if (!projectA.sharedVestige || projectA.sharedVestige.port !== shared.vestige.port || projectA.sharedVestige.tokenKeychainAccount !== shared.vestige.tokenKeychainAccount) {
    throw new CamError("PROBE_PROFILE", "project A is not bound to the selected shared profile endpoint");
  }

  const nonce = randomBytes(6).toString("hex"), id = `cam-probe-${nonce}`;
  const account = `vestige:${id}`;
  const dataDir = join(runtimeRoot, "domains", "projects", id, "vestige");
  const sharedRegistry = new Registry(join(runtimeRoot, "domains", "shared", "cam-metadata.sqlite"));
  const sharedId = sharedRegistry.list().find((row) => row.status === "active")?.id;
  sharedRegistry.close();
  if (!sharedId) throw new CamError("PROBE_PREREQUISITE", "real isolation probe requires at least one active shared memory");

  const port = await freeLoopbackPort();
  const root = mkdtempSync(join(tmpdir(), "cam-real-probe-"));
  const profileB: Profile = {
    version: 1,
    id,
    type: "project",
    confidential: false,
    approvedRoots: [root],
    vestige: { port, tokenKeychainAccount: account },
    sharedVestige: { ...shared.vestige },
    allowedAgents: ["cam-real-probe"],
    allowCloudAgents: false,
  };
  try {
    writeSecret(account, randomBytes(32).toString("base64url"));
    const serviceB = await createMemoryService(profileB, "cam-real-probe", root);
    const local = (await serviceB.checkpoint({ items: [{ kind: "fact", statement: `Real isolation probe ${nonce} belongs only to temporary project B.`, confidence: "medium", stability: "transient" }] })).created[0]!.id;
    if ((await serviceB.get([local])).memories[0]?.profile !== id) throw new CamError("PROBE_FAILED", "project B could not read its own memory");

    const serviceA = await createMemoryService(projectA, "cam-real-probe", projectA.approvedRoots![0], true);
    let aRejectedB = false;
    try { await serviceA.get([local]); } catch (error) { aRejectedB = error instanceof CamError && error.code === "MEMORY_NOT_FOUND"; }
    if (!aRejectedB) throw new CamError("PROBE_FAILED", "project A unexpectedly read project B memory");
    if ((await serviceB.get([sharedId])).memories[0]?.profile !== shared.id) throw new CamError("PROBE_FAILED", "project B could not read the shared domain");

    const concurrent = await Promise.all(["left", "right"].map(async (side) => (await serviceB.checkpoint({ items: [{ kind: "fact", statement: `Real concurrent probe ${nonce} ${side} write remains readable.`, confidence: "medium", stability: "transient" }] })).created[0]!.id));
    if ((await serviceB.get(concurrent)).memories.length !== 2) throw new CamError("PROBE_FAILED", "concurrent writes were not both readable");

    await stopVestigeService({ name: id, port, dataDir }, true);
    const restarted = await createMemoryService(profileB, "cam-real-probe", root);
    const persisted = await restarted.get([local, ...concurrent]);
    if (persisted.memories.length !== 3) throw new CamError("PROBE_FAILED", "project B memories did not persist across restart");
    const forgotten = await restarted.forget([local, ...concurrent], true);
    if (forgotten.complete !== true) throw new CamError("PROBE_FAILED", `probe memory cleanup could not be verified: ${JSON.stringify(forgotten)}`);
    return {
      format: "cross-agent-memory-real-isolation-probe-v1",
      completed_at: new Date().toISOString(),
      project_a: projectA.id,
      temporary_project_b: id,
      shared: shared.id,
      checks: {
        project_a_cannot_get_project_b: true,
        project_b_can_get_own: true,
        project_b_can_get_shared: true,
        concurrent_writes_readable: true,
        restart_persistence: true,
        cleanup_complete: true,
      },
    };
  } finally {
    try { await stopVestigeService({ name: id, port, dataDir }, true); } catch {}
    deleteProbeSecret(account);
    rmSync(join(runtimeRoot, "domains", "projects", id), { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}

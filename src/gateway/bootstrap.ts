import { join } from "node:path";
import type { Profile } from "../config";
import { assertProfileBinding, runtimeRoot } from "../config";
import { CamError } from "../errors";
import { ObsidianRestPublisher } from "../obsidian/publisher";
import { Spool } from "../obsidian/spool";
import { readSecret } from "../runtime/keychain";
import { Registry } from "../runtime/registry";
import { assertMachinePolicy, initializeRuntime } from "../runtime/system";
import { VestigeClient } from "../vestige/client";
import { ensureVestigeService, touchVestigeService } from "../vestige/manager";
import { MemoryService } from "./service";

function registryPath(kind: "shared" | "project", id?: string): string {
  const domain = kind === "shared" ? join(runtimeRoot, "domains", "shared") : join(runtimeRoot, "domains", "projects", id!);
  return join(domain, "cam-metadata.sqlite");
}

function endpoint(profile: Profile, which: "own" | "shared") {
  const value = which === "own" ? profile.vestige : profile.sharedVestige;
  if (!value) throw new CamError("INVALID_PROFILE", `${which} Vestige endpoint is missing`);
  return value;
}

export function assertAgentAllowed(profile: Profile, sourceAgent: string, administrative = false): void {
  if (!administrative && !profile.allowedAgents.includes(sourceAgent)) {
    throw new CamError("AGENT_NOT_ALLOWED", `Agent ${sourceAgent} is not allowed by profile ${profile.id}`);
  }
}

export async function createMemoryService(profile: Profile, sourceAgent: string, cwd = process.cwd(), administrative = false): Promise<MemoryService> {
  initializeRuntime();
  assertMachinePolicy(profile);
  assertProfileBinding(profile, cwd);
  assertAgentAllowed(profile, sourceAgent, administrative);
  const spool = new Spool();
  const publisher = ObsidianRestPublisher.fromEnvironment(profile);
  if (profile.type === "shared") {
    const own = endpoint(profile, "own");
    const token = readSecret(own.tokenKeychainAccount);
    const managed = { name: "shared", port: own.port, dataDir: join(runtimeRoot, "domains", "shared", "vestige") };
    const ensureAvailable = () => ensureVestigeService(managed, own.tokenKeychainAccount);
    await ensureAvailable();
    const service = new MemoryService(profile, [{ name: "shared", scope: "shared", profile: "shared", backend: new VestigeClient(own.port, token, { ensureAvailable }), registry: new Registry(registryPath("shared")), writable: true, priority: 0 }], publisher, spool, sourceAgent);
    await service.flushPending();
    return service;
  }
  const own = endpoint(profile, "own"), shared = endpoint(profile, "shared");
  const ownToken = readSecret(own.tokenKeychainAccount), sharedToken = readSecret(shared.tokenKeychainAccount);
  const ownManaged = { name: profile.id, port: own.port, dataDir: join(runtimeRoot, "domains", "projects", profile.id, "vestige") };
  const sharedManaged = { name: "shared", port: shared.port, dataDir: join(runtimeRoot, "domains", "shared", "vestige") };
  const ensureOwnAvailable = () => ensureVestigeService(ownManaged, own.tokenKeychainAccount);
  const ensureSharedAvailable = () => ensureVestigeService(sharedManaged, shared.tokenKeychainAccount);
  await Promise.all([ensureOwnAvailable(), ensureSharedAvailable()]);
  const service = new MemoryService(profile, [
    { name: profile.id, scope: "project", profile: profile.id, backend: new VestigeClient(own.port, ownToken, { onActivity: () => touchVestigeService(profile.id), ensureAvailable: ensureOwnAvailable }), registry: new Registry(registryPath("project", profile.id)), writable: true, priority: 0.05 },
    { name: "shared", scope: "shared", profile: "shared", backend: new VestigeClient(shared.port, sharedToken, { ensureAvailable: ensureSharedAvailable }), registry: new Registry(registryPath("shared")), writable: false, priority: 0 },
  ], publisher, spool, sourceAgent);
  await service.flushPending();
  return service;
}

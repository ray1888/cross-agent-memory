import { createHash, randomBytes } from "node:crypto";
import { join, resolve, relative, isAbsolute } from "node:path";
import type { Profile } from "../config";
import { CamError } from "../errors";
import { NoopPublisher } from "../obsidian/publisher";
import { Spool } from "../obsidian/spool";
import { Registry } from "../runtime/registry";
import { readSecret, writeSecret } from "../runtime/keychain";
import { VestigeClient } from "../vestige/client";
import { ensureVestigeService, portOpen, stopVestigeService, touchVestigeService, type ManagedService } from "../vestige/manager";
import { MemoryService } from "../gateway/service";
import type { SpaceBinding } from "./control-plane";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type NamespaceIdentity =
  | { scope: "shared"; userId: string }
  | { scope: "project"; userId: string; clientId: string; projectId: string };

export type NamespacePaths = { root: string; vestige: string; registry: string; spool: string };

function checkedId(value: string): string {
  if (!uuid.test(value)) throw new CamError("NAMESPACE_ID_INVALID", "Namespace identity is invalid");
  return value.toLowerCase();
}

export function namespaceKey(identity: NamespaceIdentity): string {
  const parts = identity.scope === "shared"
    ? ["shared", checkedId(identity.userId)]
    : ["project", checkedId(identity.userId), checkedId(identity.clientId), checkedId(identity.projectId)];
  return createHash("sha256").update(parts.join(":"), "utf8").digest("hex");
}

export function namespacePaths(runtimeRoot: string, identity: NamespaceIdentity): NamespacePaths {
  const key = namespaceKey(identity);
  const base = resolve(runtimeRoot, "hub", "namespaces", key.slice(0, 2), key);
  const allowed = resolve(runtimeRoot, "hub", "namespaces");
  const rel = relative(allowed, base);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith("../")) throw new CamError("NAMESPACE_PATH_INVALID", "Namespace path escaped runtime root");
  return { root: base, vestige: join(base, "vestige"), registry: join(base, "cam-metadata.sqlite"), spool: join(base, "spool") };
}

export type NamespaceLease<T> = { value: T; release: () => void };
type RuntimeEntry<T> = { value: T; close: () => Promise<void>; references: number; lastActivity: number };

export class NamespaceRuntime<T> {
  private active = new Map<string, RuntimeEntry<T>>();
  private starting = new Map<string, Promise<RuntimeEntry<T>>>();

  constructor(
    private factory: (key: string) => Promise<{ value: T; close: () => Promise<void> }>,
    private options: { maxActive?: number; idleMs?: number; now?: () => number } = {},
  ) {}

  private now(): number { return this.options.now?.() ?? Date.now(); }

  async acquire(key: string): Promise<NamespaceLease<T>> {
    let entry = this.active.get(key);
    if (!entry) {
      let pending = this.starting.get(key);
      if (!pending) {
        pending = (async () => {
          await this.evictIdle();
          // starting includes this reservation, so distinct concurrent starts
          // cannot collectively step past the configured capacity.
          if (this.active.size + this.starting.size > (this.options.maxActive ?? 32)) throw new CamError("NAMESPACE_CAPACITY", "Active namespace limit reached");
          const made = await this.factory(key);
          const created: RuntimeEntry<T> = { ...made, references: 0, lastActivity: this.now() };
          this.active.set(key, created);
          return created;
        })();
        this.starting.set(key, pending);
      }
      try { entry = await pending; }
      finally { this.starting.delete(key); }
    }
    entry.references++;
    entry.lastActivity = this.now();
    let released = false;
    return { value: entry.value, release: () => { if (released) return; released = true; entry!.references = Math.max(0, entry!.references - 1); entry!.lastActivity = this.now(); } };
  }

  async evictIdle(): Promise<number> {
    const before = this.now() - (this.options.idleMs ?? 20 * 60_000);
    let evicted = 0;
    for (const [key, entry] of this.active) {
      if (entry.references || entry.lastActivity > before) continue;
      this.active.delete(key);
      await entry.close();
      evicted++;
    }
    return evicted;
  }

  stats(): { active: number; starting: number } { return { active: this.active.size, starting: this.starting.size }; }

  async close(): Promise<void> {
    const entries = [...this.active.values()];
    this.active.clear();
    const results = await Promise.allSettled(entries.map((entry) => entry.close()));
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failures.length) throw new AggregateError(failures.map((failure) => failure.reason), "Failed to close namespace runtime");
  }
}

export async function reserveAvailablePort(
  used: Set<number>,
  from = 44000,
  to = 44999,
  isOpen: (port: number, timeout?: number) => Promise<boolean> = portOpen,
): Promise<number> {
  for (let port = from; port <= to; port++) {
    if (used.has(port) || await isOpen(port, 30)) continue;
    // Another concurrent probe may have reserved this port while isOpen was
    // awaiting. Re-check before claiming it so namespace starts stay unique.
    if (used.has(port)) continue;
    used.add(port);
    return port;
  }
  throw new CamError("PORT_CAPACITY", "No internal Vestige port is available");
}

function namespaceToken(account: string): string {
  try { return readSecret(account); }
  catch {
    const token = randomBytes(32).toString("base64url");
    writeSecret(account, token);
    return token;
  }
}

type DomainRuntime = { service: ManagedService; token: string; account: string; paths: NamespacePaths; scope: "project" | "shared"; profile: string };

export class HubMemoryRuntime {
  private ports = new Set<number>();
  private domains: NamespaceRuntime<DomainRuntime>;

  constructor(private root: string, options: { maxActive?: number; idleMs?: number } = {}) {
    this.domains = new NamespaceRuntime(async (encoded) => {
      const identity = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as NamespaceIdentity;
      const paths = namespacePaths(this.root, identity), key = namespaceKey(identity), port = await reserveAvailablePort(this.ports);
      const account = `hub-vestige-${key}`;
      const token = namespaceToken(account);
      const service = { name: `hub-${key}`, port, dataDir: paths.vestige };
      try { await ensureVestigeService(service, account); }
      catch (error) { this.ports.delete(port); throw error; }
      const profile = identity.scope === "shared" ? `user-${identity.userId}-shared` : `project-${identity.projectId}`;
      return {
        value: { service, token, account, paths, scope: identity.scope, profile },
        close: async () => { try { await stopVestigeService(service, true); } finally { this.ports.delete(port); } },
      };
    }, options);
  }

  private encoded(identity: NamespaceIdentity): string { return Buffer.from(JSON.stringify(identity), "utf8").toString("base64url"); }

  async service(binding: SpaceBinding, sourceAgent: string): Promise<NamespaceLease<MemoryService>> {
    const projectLease = await this.domains.acquire(this.encoded({ scope: "project", userId: binding.userId, clientId: binding.clientId, projectId: binding.projectId }));
    let sharedLease: NamespaceLease<DomainRuntime>;
    try { sharedLease = await this.domains.acquire(this.encoded({ scope: "shared", userId: binding.userId })); }
    catch (error) { projectLease.release(); throw error; }
    const project = projectLease.value, shared = sharedLease.value;
    const profile: Profile = {
      version: 1, id: `hub-${binding.projectId.replaceAll("-", "")}`.slice(0, 63), type: "project", confidential: false,
      approvedRoots: [process.cwd()], allowedAgents: [sourceAgent], allowCloudAgents: true,
      vestige: { port: project.service.port, tokenKeychainAccount: project.account },
      sharedVestige: { port: shared.service.port, tokenKeychainAccount: shared.account },
    };
    const ensureProject = () => ensureVestigeService(project.service, project.account);
    const ensureShared = () => ensureVestigeService(shared.service, shared.account);
    const service = new MemoryService(profile, [
      { name: "project", scope: "project", profile: project.profile, backend: new VestigeClient(project.service.port, project.token, { onActivity: () => touchVestigeService(project.service.name), ensureAvailable: ensureProject }), registry: new Registry(project.paths.registry), writable: true, priority: 0.05 },
      { name: "shared", scope: "shared", profile: shared.profile, backend: new VestigeClient(shared.service.port, shared.token, { onActivity: () => touchVestigeService(shared.service.name), ensureAvailable: ensureShared }), registry: new Registry(shared.paths.registry), writable: true, priority: 0 },
    ], new NoopPublisher(), new Spool(project.paths.spool), sourceAgent, undefined, { deferredPublishing: true });
    return { value: service, release: () => { projectLease.release(); sharedLease.release(); } };
  }

  stats(): { active: number; starting: number } { return this.domains.stats(); }
  async evictIdle(): Promise<number> { return this.domains.evictIdle(); }
  async close(): Promise<void> { await this.domains.close(); }
}

import type { Profile } from "../config";
import { CamError } from "../errors";
import { checkpointSchema, memoryItemSchema, shouldAutoPromote, type MemoryItem, type MemoryRecord } from "../policy/memory";
import { assertSafeMemory, assertSafeText } from "../policy/scanner";
import type { KnowledgePublisher, KnowledgeResult } from "../obsidian/publisher";
import { publishOrSpool } from "../obsidian/publisher";
import { Spool } from "../obsidian/spool";
import { audit } from "../runtime/logger";
import { encodeContent, joinRecord, Registry } from "../runtime/registry";
import type { MemoryBackend, VestigeMemory } from "../vestige/types";

export type MemoryScope = "project" | "shared";
export type MemoryDomain = { name: string; backend: MemoryBackend; registry: Registry; writable: boolean; priority: number; scope?: MemoryScope; profile?: string };
type RecallResult = { id: string; profile: string; scope: MemoryScope; kind: string; statement: string; score: number; confidence: string; stability: string; updated_at: string };
type CheckpointResult = { id: string; promoted: boolean; publish_recommended?: boolean };

const RECALL_BRIEF_MAX_CHARS = 240;
const RECALL_SUMMARY_MAX_CHARS = 700;

function normalizedRecallContent(statement: string): string {
  return statement.normalize("NFKC").toLocaleLowerCase().replace(/\s+/g, " ").trim();
}

export class MemoryService {
  constructor(private profile: Profile, private domains: MemoryDomain[], private publisher: KnowledgePublisher, private spool: Spool, private sourceAgent: string, private auditEvent: typeof audit = audit, private options: { deferredPublishing?: boolean } = {}) {}
  private writable(target?: MemoryScope): MemoryDomain {
    const domain = this.domains.find((d) => d.writable && (!target || d.scope === target));
    if (!domain) throw new CamError("NO_WRITABLE_DOMAIN", target ? `Profile has no writable ${target} domain` : "Profile has no writable domain");
    return domain;
  }
  private domainFor(id: string, writable = false): MemoryDomain {
    const domain = this.domains.find((d) => (!writable || d.writable) && !!d.registry.get(id));
    if (!domain) throw new CamError(writable ? "MEMORY_NOT_WRITABLE" : "MEMORY_NOT_FOUND", `Memory is not available in ${writable ? "the writable" : "an approved"} domain: ${id}`);
    return domain;
  }
  private async full(domain: MemoryDomain, id: string): Promise<MemoryRecord> {
    const row = domain.registry.get(id); if (!row) throw new CamError("MEMORY_NOT_FOUND", `Memory not found: ${id}`);
    const node = (await domain.backend.get([id]))[0]; if (!node?.content) throw new CamError("MEMORY_NOT_FOUND", `Memory content not found: ${id}`);
    const record = joinRecord(row, node.content); assertSafeMemory(record); return record;
  }

  async checkpoint(input: unknown): Promise<{ created: CheckpointResult[] }> {
    const { items, target } = checkpointSchema.parse(input); items.forEach(assertSafeMemory);
    const domain = this.writable(target), domainProfile = domain.profile ?? this.profile.id;
    const created: CheckpointResult[] = [];
    for (const item of items) {
      let replacementWasPromoted = false;
      if (item.replaces_id) {
        const old = domain.registry.get(item.replaces_id);
        if (!old || old.status !== "active") throw new CamError("INVALID_REPLACEMENT", `replaces_id must be active in profile ${this.profile.id}`);
        replacementWasPromoted = old.promoted === 1;
      }
      const id = await domain.backend.ingest(encodeContent(item), { kind: item.kind, profile: domainProfile, sourceAgent: this.sourceAgent });
      domain.registry.add(id, domainProfile, this.sourceAgent, item);
      if (item.replaces_id) domain.registry.supersede(item.replaces_id);
      const promote = shouldAutoPromote(item) || replacementWasPromoted;
      if (promote && !this.options.deferredPublishing) { const record = await this.full(domain, id); await publishOrSpool(this.publisher, this.spool, "upsert", record); domain.registry.setPromoted(id, true); }
      if (item.replaces_id && replacementWasPromoted && !this.options.deferredPublishing) { const old = await this.full(domain, item.replaces_id); await publishOrSpool(this.publisher, this.spool, "supersede", old); }
      created.push(this.options.deferredPublishing && promote ? { id, promoted: false, publish_recommended: true } : { id, promoted: promote });
    }
    this.auditEvent({ profile: this.profile.id, operation: "checkpoint", result: "ok", count: created.length });
    return { created };
  }

  async recall(query: string, limit = 5, detail: "brief" | "summary" = "summary"): Promise<{ memories: RecallResult[]; knowledge: KnowledgeResult[] }> {
    assertSafeText(query, "query"); if (query.length > 500) throw new CamError("QUERY_TOO_LONG", "query exceeds 500 characters");
    const max = Math.min(Math.max(limit, 1), 10);
    const [batches, knowledgeFound] = await Promise.all([
      Promise.all(this.domains.map(async (domain) => ({ domain, nodes: await domain.backend.recall(query, Math.min(max * 3, 30)) }))),
      this.publisher.recall?.(query, max, detail) ?? Promise.resolve([]),
    ]);
    const found: RecallResult[] = [];
    for (const { domain, nodes } of batches) for (const node of nodes) {
      const row = domain.registry.get(node.id); if (!row || row.status !== "active" || !node.content) continue;
      const record = joinRecord(row, node.content); assertSafeMemory(record);
      found.push({ id: node.id, profile: row.profile, scope: domain.scope ?? (domain.name === "shared" ? "shared" : "project"), kind: row.kind, statement: record.statement.slice(0, detail === "brief" ? RECALL_BRIEF_MAX_CHARS : RECALL_SUMMARY_MAX_CHARS), score: (node.score ?? 0) + domain.priority, confidence: row.confidence, stability: row.stability, updated_at: row.updated_at });
    }
    const uniqueMemories: RecallResult[] = [];
    const seenContent = new Set<string>();
    for (const memory of found.sort((a, b) => b.score - a.score)) {
      const contentKey = normalizedRecallContent(memory.statement);
      if (seenContent.has(contentKey)) continue;
      seenContent.add(contentKey);
      uniqueMemories.push(memory);
    }
    const uniqueKnowledge = [...new Map(knowledgeFound.map((item) => [item.path, item])).values()];
    const selected = [
      ...uniqueMemories.map((item) => ({ type: "memory" as const, score: item.score, item })),
      ...uniqueKnowledge.map((item) => ({ type: "knowledge" as const, score: item.score, item })),
    ].sort((a, b) => b.score - a.score).slice(0, max);
    const memories = selected.filter((item): item is { type: "memory"; score: number; item: RecallResult } => item.type === "memory").map((item) => item.item);
    const knowledge = selected.filter((item): item is { type: "knowledge"; score: number; item: KnowledgeResult } => item.type === "knowledge").map((item) => item.item);
    this.auditEvent({ profile: this.profile.id, operation: "recall", result: "ok", count: selected.length });
    return { memories, knowledge };
  }

  async get(ids: string[]): Promise<{ memories: MemoryRecord[] }> {
    if (ids.length < 1 || ids.length > 20) throw new CamError("INVALID_IDS", "ids must contain 1 to 20 IDs");
    return { memories: await Promise.all(ids.map((id) => this.full(this.domainFor(id), id))) };
  }

  async setOrigin(id: string, origin: { profile: string; id: string }): Promise<void> {
    const domain = this.domainFor(id, true);
    domain.registry.setOrigin(id, origin);
    const row = domain.registry.get(id);
    if (row?.promoted === 1) {
      await publishOrSpool(this.publisher, this.spool, "upsert", await this.full(domain, id));
    }
  }

  async promote(ids: string[]): Promise<{ promoted: string[]; queued: string[] }> {
    if (ids.length < 1 || ids.length > 20) throw new CamError("INVALID_IDS", "ids must contain 1 to 20 IDs");
    const promoted: string[] = [], queued: string[] = [];
    for (const id of ids) { const d = this.domainFor(id, true), record = await this.full(d, id); (await publishOrSpool(this.publisher, this.spool, "upsert", record) ? promoted : queued).push(id); d.registry.setPromoted(id, true); }
    return { promoted, queued };
  }

  async feedback(id: string, verdict: "helpful" | "unhelpful" | "incorrect", replacement?: unknown): Promise<Record<string, unknown>> {
    const domain = this.domainFor(id, true);
    if (verdict !== "incorrect") { await domain.backend.feedback(id, verdict); this.auditEvent({ profile: this.profile.id, operation: "feedback", result: "ok", memory_id: id }); return { id, verdict }; }
    if (!replacement) throw new CamError("REPLACEMENT_REQUIRED", "incorrect feedback requires a replacement memory");
    const parsed = memoryItemSchema.parse({ ...(replacement as object), replaces_id: id, kind: (replacement as any).kind ?? "correction" });
    return { id, verdict, ...(await this.checkpoint({ items: [parsed], ...(domain.scope ? { target: domain.scope } : {}) })) };
  }

  async forget(ids: string[], confirm: boolean): Promise<Record<string, unknown>> {
    if (!confirm) throw new CamError("CONFIRM_REQUIRED", "memory_forget requires confirm=true");
    if (ids.length < 1 || ids.length > 20) throw new CamError("INVALID_IDS", "ids must contain 1 to 20 IDs");
    const domains = new Map<MemoryDomain, string[]>();
    for (const id of ids) { const domain = this.domainFor(id, true); domains.set(domain, [...(domains.get(domain) ?? []), id]); }
    const records = new Map<string, MemoryRecord>();
    const deleted: string[] = [], failed: string[] = [];
    for (const [domain, domainIds] of domains) {
      for (const record of await Promise.all(domainIds.map((id) => this.full(domain, id)))) records.set(record.id, record);
      const result = await domain.backend.delete(domainIds); deleted.push(...result.deleted); failed.push(...result.failed);
    }
    let exactRemaining: string[];
    try { exactRemaining = (await Promise.all([...domains].map(async ([domain, domainIds]) => (await domain.backend.get(domainIds.filter((id) => deleted.includes(id)))).map((node) => node.id)))).flat(); }
    catch { exactRemaining = [...deleted]; }
    const hybridRemaining: string[] = [];
    for (const id of deleted) {
      const record = records.get(id);
      if (!record) { hybridRemaining.push(id); continue; }
      try {
        const recalled = await this.domainFor(id, true).backend.recall(record.statement.slice(0, 500), 30);
        if (recalled.some((node) => node.id === id)) hybridRemaining.push(id);
      } catch { hybridRemaining.push(id); }
    }
    const unverified = [...new Set([...exactRemaining, ...hybridRemaining])];
    const verifiedDeleted = deleted.filter((id) => !unverified.includes(id));
    const vestige = { deleted: verifiedDeleted, failed: [...new Set([...failed, ...unverified])], reported_deleted: deleted };
    const obsidianDeleted: string[] = [], obsidianFailed: string[] = [];
    for (const id of verifiedDeleted) {
      const record = records.get(id)!;
      this.spool.remove(record.profile, id);
      try { await this.publisher.delete(record.profile, id); obsidianDeleted.push(id); }
      catch { this.spool.put(record.profile, id, "delete"); obsidianFailed.push(id); }
    }
    for (const [domain, domainIds] of domains) domain.registry.remove(domainIds.filter((id) => verifiedDeleted.includes(id)));
    const result = vestige.failed.length || obsidianFailed.length ? "partial" : "ok";
    this.auditEvent({ profile: this.profile.id, operation: "forget", result, count: ids.length });
    return { vestige, verification: { by_id_remaining: exactRemaining, hybrid_recall_remaining: hybridRemaining, passed: unverified.length === 0 }, obsidian: { deleted: obsidianDeleted, failed: obsidianFailed }, spool: { removed: verifiedDeleted.filter((id) => !obsidianFailed.includes(id)), delete_queued: obsidianFailed }, cache: { invalidated: verifiedDeleted, implementation: "no persistent recall cache" }, registry: { deleted: verifiedDeleted, retained_for_retry: unverified }, curated_references_may_remain: true, complete: result === "ok" };
  }

  async flushPending(now = new Date()): Promise<{ applied: number; pending: number }> {
    let applied = 0;
    for (const entry of this.spool.due(this.profile.id, now)) {
      try {
        if (entry.operation === "delete") {
          await this.publisher.delete(entry.profile, entry.memory_id);
        } else {
          let domain: MemoryDomain;
          try { domain = this.domainFor(entry.memory_id); }
          catch {
            this.spool.remove(entry.profile, entry.memory_id, entry.operation);
            continue;
          }
          await this.publisher.apply(entry.operation, await this.full(domain, entry.memory_id));
        }
        this.spool.remove(entry.profile, entry.memory_id, entry.operation);
        applied++;
      } catch {
        this.spool.retry(entry);
      }
    }
    if (applied) this.auditEvent({ profile: this.profile.id, operation: "obsidian_retry", result: "ok", count: applied });
    return { applied, pending: this.spool.count(this.profile.id) };
  }

  async status(): Promise<Record<string, unknown>> {
    await this.flushPending();
    const services = await Promise.all(this.domains.map(async (d) => { try { return { profile: d.name, healthy: true, status: await d.backend.status() }; } catch (e) { return { profile: d.name, healthy: false, code: e instanceof CamError ? e.code : "UNKNOWN" }; } }));
    return { profile: { id: this.profile.id, type: this.profile.type, confidential: this.profile.confidential }, services, pending_obsidian: this.spool.count(this.profile.id) };
  }
}

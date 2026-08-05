import { Database } from "bun:sqlite";
import { chmodSync } from "node:fs";
import { dirname } from "node:path";
import type { MemoryItem, MemoryRecord } from "../policy/memory";
import { ensurePrivateDir } from "./fs";

export type RegistryRow = { id: string; profile: string; kind: MemoryItem["kind"]; confidence: MemoryItem["confidence"]; stability: MemoryItem["stability"]; source_agent: string; status: "active" | "superseded"; replaces_id: string | null; promoted: number; created_at: string; updated_at: string; origin_profile: string | null; origin_id: string | null };

export class Registry {
  private db: Database;
  constructor(path: string) {
    ensurePrivateDir(dirname(path));
    this.db = new Database(path, { create: true, strict: true });
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; CREATE TABLE IF NOT EXISTS memories (id TEXT PRIMARY KEY, profile TEXT NOT NULL, kind TEXT NOT NULL, confidence TEXT NOT NULL, stability TEXT NOT NULL, source_agent TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', replaces_id TEXT, promoted INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, origin_profile TEXT, origin_id TEXT); CREATE INDEX IF NOT EXISTS idx_memories_status ON memories(status);");
    const columns = new Set((this.db.query("PRAGMA table_info(memories)").all() as Array<{ name: string }>).map((column) => column.name));
    if (!columns.has("origin_profile")) this.db.exec("ALTER TABLE memories ADD COLUMN origin_profile TEXT");
    if (!columns.has("origin_id")) this.db.exec("ALTER TABLE memories ADD COLUMN origin_id TEXT");
    chmodSync(path, 0o600);
    for (const suffix of ["-wal", "-shm"]) { try { chmodSync(`${path}${suffix}`, 0o600); } catch {} }
  }
  add(id: string, profile: string, sourceAgent: string, item: MemoryItem, now = new Date().toISOString()): void {
    this.db.query("INSERT INTO memories (id,profile,kind,confidence,stability,source_agent,status,replaces_id,promoted,created_at,updated_at) VALUES ($id,$profile,$kind,$confidence,$stability,$source_agent,'active',$replaces_id,0,$created_at,$updated_at)").run({ id, profile, kind: item.kind, confidence: item.confidence, stability: item.stability, source_agent: sourceAgent, replaces_id: item.replaces_id ?? null, created_at: now, updated_at: now });
  }
  get(id: string): RegistryRow | undefined { return (this.db.query("SELECT * FROM memories WHERE id=?").get(id) as RegistryRow | null) ?? undefined; }
  getMany(ids: string[]): RegistryRow[] { return ids.map((id) => this.get(id)).filter((r): r is RegistryRow => !!r); }
  list(): RegistryRow[] { return this.db.query("SELECT * FROM memories ORDER BY created_at, id").all() as RegistryRow[]; }
  isActive(id: string): boolean { return this.get(id)?.status === "active"; }
  supersede(id: string): void { this.db.query("UPDATE memories SET status='superseded', updated_at=? WHERE id=?").run(new Date().toISOString(), id); }
  setPromoted(id: string, value: boolean): void { this.db.query("UPDATE memories SET promoted=?, updated_at=? WHERE id=?").run(value ? 1 : 0, new Date().toISOString(), id); }
  setOrigin(id: string, origin: { profile: string; id: string }): void { this.db.query("UPDATE memories SET origin_profile=?, origin_id=?, updated_at=? WHERE id=?").run(origin.profile, origin.id, new Date().toISOString(), id); }
  remove(ids: string[]): void { const del = this.db.query("DELETE FROM memories WHERE id=?"); this.db.transaction((values: string[]) => values.forEach((id) => del.run(id)))(ids); }
  count(): number { return (this.db.query("SELECT count(*) AS count FROM memories").get() as { count: number }).count; }
  integrityCheck(): { ok: boolean; detail: string } {
    const rows = this.db.query("PRAGMA quick_check").all() as Array<Record<string, string>>;
    const detail = rows.flatMap((row) => Object.values(row)).join("; ") || "no result";
    return { ok: rows.length === 1 && detail.toLowerCase() === "ok", detail };
  }
  close(): void { this.db.close(); }
}

export const encodeContent = (item: MemoryItem): string => item.evidence ? `${item.statement}\n\n[CAM Evidence]\n${item.evidence}` : item.statement;
export function decodeContent(content: string): { statement: string; evidence?: string } {
  const [statement, evidence] = content.split("\n\n[CAM Evidence]\n", 2);
  return { statement: statement ?? "", ...(evidence ? { evidence } : {}) };
}

export function joinRecord(row: RegistryRow, content: string): MemoryRecord {
  return { id: row.id, profile: row.profile, kind: row.kind, confidence: row.confidence, stability: row.stability, source_agent: row.source_agent, status: row.status, replaces_id: row.replaces_id ?? undefined, created_at: row.created_at, updated_at: row.updated_at, ...(row.origin_profile && row.origin_id ? { origin: { profile: row.origin_profile, id: row.origin_id } } : {}), ...decodeContent(content) };
}

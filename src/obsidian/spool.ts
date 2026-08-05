import { readFileSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { runtimeRoot } from "../config";
import { ensurePrivateDir, writePrivateFile } from "../runtime/fs";

export type SpoolOperation = "upsert" | "supersede" | "delete";
export type SpoolEntry = { profile: string; memory_id: string; operation: SpoolOperation; attempts: number; next_attempt_at: string; created_at: string };

export class Spool {
  readonly dir: string;
  constructor(root = join(runtimeRoot, "spool")) { this.dir = root; ensurePrivateDir(this.dir); }
  private name(profile: string, id: string, operation: SpoolOperation): string { return join(this.dir, `${profile}--${id}--${operation}.json`); }
  put(profile: string, memoryId: string, operation: SpoolOperation, attempts = 0): void {
    const now = new Date();
    const entry: SpoolEntry = { profile, memory_id: memoryId, operation, attempts, next_attempt_at: new Date(now.getTime() + Math.min(3600, 2 ** attempts * 15) * 1000).toISOString(), created_at: now.toISOString() };
    writePrivateFile(this.name(profile, memoryId, operation), JSON.stringify(entry));
  }
  retry(entry: SpoolEntry): void {
    const now = new Date();
    const next: SpoolEntry = {
      ...entry,
      attempts: entry.attempts + 1,
      next_attempt_at: new Date(now.getTime() + Math.min(3600, 2 ** (entry.attempts + 1) * 15) * 1000).toISOString(),
    };
    writePrivateFile(this.name(entry.profile, entry.memory_id, entry.operation), JSON.stringify(next));
  }
  remove(profile: string, memoryId: string, operation?: SpoolOperation): void {
    for (const op of operation ? [operation] : ["upsert", "supersede", "delete"] as const) { try { unlinkSync(this.name(profile, memoryId, op)); } catch {} }
  }
  list(): SpoolEntry[] {
    return readdirSync(this.dir).filter((f) => f.endsWith(".json")).flatMap((f) => {
      try { return [JSON.parse(readFileSync(join(this.dir, f), "utf8")) as SpoolEntry]; }
      catch { return []; }
    });
  }
  due(profile: string, now = new Date()): SpoolEntry[] {
    return this.list().filter((entry) => entry.profile === profile && Date.parse(entry.next_attempt_at) <= now.getTime());
  }
  count(profile?: string): number { const all = this.list(); return profile ? all.filter((e) => e.profile === profile).length : all.length; }
}

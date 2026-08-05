import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { memoryItemSchema, type MemoryItem } from "../policy/memory";
import { scanText } from "../policy/scanner";
import { z } from "zod";
import { CamError } from "../errors";

type Candidate = { old_id: string; item: MemoryItem };
export type MigrationReport = {
  source_memories: number;
  source_threads_ignored: number;
  importable: Candidate[];
  duplicate: Array<{ old_id: string; reason: string }>;
  sensitive: Array<{ old_id: string; rules: string[] }>;
  short_term: Array<{ old_id: string; reason: string }>;
  manual_review: Array<{ old_id: string; reason: string; item: MemoryItem }>;
  invalid: Array<{ old_id: string; reason: string }>;
};

export const nowledgeMappingSchema = z.object({
  format: z.literal("cross-agent-memory-nowledge-map-v1"),
  imported_at: z.iso.datetime(),
  retention: z.object({
    minimum_days: z.literal(30),
    retain_source_until: z.iso.datetime(),
    automatic_deletion: z.literal(false),
  }).strict(),
  target_profile: z.string().min(1),
  source: z.object({
    path: z.string().min(1),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    memories: z.number().int().nonnegative(),
    threads_retained_not_imported: z.number().int().nonnegative(),
  }).strict(),
  selected_old_ids: z.array(z.string().min(1)),
  mappings: z.array(z.object({ old_id: z.string().min(1), new_id: z.string().uuid() }).strict()).min(1),
}).strict().superRefine((value, ctx) => {
  if (new Date(value.retention.retain_source_until).getTime() < new Date(value.imported_at).getTime() + 30 * 24 * 60 * 60 * 1000) {
    ctx.addIssue({ code: "custom", path: ["retention", "retain_source_until"], message: "source retention must cover at least 30 days after import" });
  }
  const selected = new Set(value.selected_old_ids);
  if (selected.size !== value.selected_old_ids.length) {
    ctx.addIssue({ code: "custom", path: ["selected_old_ids"], message: "selected_old_ids must be unique" });
  }
  const oldIds = new Set<string>(), newIds = new Set<string>();
  value.mappings.forEach((mapping, index) => {
    if (!selected.has(mapping.old_id)) ctx.addIssue({ code: "custom", path: ["mappings", index, "old_id"], message: "mapping old_id was not selected" });
    if (oldIds.has(mapping.old_id)) ctx.addIssue({ code: "custom", path: ["mappings", index, "old_id"], message: "duplicate old_id" });
    if (newIds.has(mapping.new_id)) ctx.addIssue({ code: "custom", path: ["mappings", index, "new_id"], message: "duplicate new_id" });
    oldIds.add(mapping.old_id); newIds.add(mapping.new_id);
  });
});

export type NowledgeMapping = z.infer<typeof nowledgeMappingSchema>;

function array(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }
function text(value: unknown): string | undefined { return typeof value === "string" && value.trim() ? value.trim() : undefined; }

function jsonLines(value: string, label: string): unknown[] {
  return value.split(/\r?\n/).filter((line) => line.trim()).map((line, index) => {
    try { return JSON.parse(line); }
    catch (cause) { throw new CamError("MIGRATION_INPUT", `Invalid ${label} JSONL at line ${index + 1}`, { cause }); }
  });
}

/** Convert the official Nowledge ZIP JSONL shape without importing thread content. */
export function normalizeNowledgeJsonl(memoryJsonl: string, threadJsonl: string): { memories: unknown[]; threads: null[] } {
  const memories = jsonLines(memoryJsonl, "Memory");
  const threadCount = threadJsonl.split(/\r?\n/).filter((line) => line.trim()).length;
  return { memories, threads: Array.from({ length: threadCount }, () => null) };
}

export function loadNowledgeExport(input: string): { source: unknown; sha256: string } {
  const path = resolve(input);
  let bytes: Buffer;
  try { bytes = readFileSync(path); }
  catch (cause) { throw new CamError("MIGRATION_INPUT", `Cannot read Nowledge export: ${path}`, { cause }); }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (extname(path).toLowerCase() !== ".zip") {
    try { return { source: JSON.parse(bytes.toString("utf8")), sha256 }; }
    catch (cause) { throw new CamError("MIGRATION_INPUT", `Cannot parse Nowledge JSON export: ${path}`, { cause }); }
  }
  const extract = (entry: string): string => {
    const result = Bun.spawnSync(["unzip", "-p", path, entry], { stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new CamError("MIGRATION_INPUT", `Cannot extract ${entry} from official Nowledge export: ${result.stderr.toString().trim()}`);
    return result.stdout.toString();
  };
  return { source: normalizeNowledgeJsonl(extract("nodes/Memory.jsonl"), extract("nodes/Thread.jsonl")), sha256 };
}

export function classifyNowledgeExport(input: unknown): MigrationReport {
  const root = input && typeof input === "object" ? input as Record<string, unknown> : {};
  const memories = Array.isArray(input) ? input : array(root.memories);
  const report: MigrationReport = { source_memories: memories.length, source_threads_ignored: array(root.threads).length, importable: [], duplicate: [], sensitive: [], short_term: [], manual_review: [], invalid: [] };
  const seen = new Set<string>();

  memories.forEach((raw, index) => {
    const value = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
    const old_id = text(value.id) ?? text(value.memory_id) ?? `index-${index}`;
    const statement = text(value.statement) ?? text(value.content) ?? text(value.text);
    if (!statement) { report.invalid.push({ old_id, reason: "missing statement/content/text" }); return; }
    const evidence = text(value.evidence);
    const findings = [...scanText(statement), ...(evidence ? scanText(evidence) : [])];
    if (findings.length) { report.sensitive.push({ old_id, rules: [...new Set(findings.map((finding) => finding.rule))] }); return; }
    const normalized = statement.toLocaleLowerCase().replace(/\s+/g, " ");
    if (seen.has(normalized)) { report.duplicate.push({ old_id, reason: "duplicate statement in export" }); return; }
    const parsed = memoryItemSchema.safeParse({
      kind: text(value.kind) ?? "fact",
      statement,
      confidence: text(value.confidence) ?? "medium",
      stability: text(value.stability) ?? "stable",
      ...(evidence ? { evidence } : {}),
    });
    if (!parsed.success) { report.invalid.push({ old_id, reason: parsed.error.issues.map((issue) => issue.message).join("; ") }); return; }
    seen.add(normalized);
    if (parsed.data.stability === "transient" || parsed.data.kind === "todo" || /\b(?:temporary|today|tomorrow|this week|wip)\b|临时|今天|明天|本周|待办/iu.test(statement)) {
      report.short_term.push({ old_id, reason: "transient, todo, or time-bound content" });
      return;
    }
    if (parsed.data.confidence === "low" || /(?:\?|？)$|\b(?:maybe|possibly|unverified|needs review)\b|也许|可能|待确认|未经验证/iu.test(statement)) {
      report.manual_review.push({ old_id, reason: "low-confidence or uncertain claim", item: parsed.data });
      return;
    }
    report.importable.push({ old_id, item: parsed.data });
  });
  return report;
}

import { z } from "zod";

export const memoryKinds = ["decision", "preference", "fact", "pitfall", "todo", "correction"] as const;
export const memoryItemSchema = z.object({
  kind: z.enum(memoryKinds),
  statement: z.string().trim().min(8).max(1200),
  confidence: z.enum(["low", "medium", "high"]),
  stability: z.enum(["transient", "stable"]),
  evidence: z.string().trim().min(1).max(500).optional(),
  replaces_id: z.string().uuid().optional(),
}).strict();

export const checkpointSchema = z.object({
  items: z.array(memoryItemSchema).min(1).max(10),
  target: z.enum(["project", "shared"]).optional(),
}).strict()
  .superRefine(({ items }, ctx) => {
    const total = items.reduce((n, item) => n + item.statement.length + (item.evidence?.length ?? 0), 0);
    if (total > 6000) ctx.addIssue({ code: "custom", path: ["items"], message: "checkpoint exceeds 6000 characters" });
  });

export type MemoryItem = z.infer<typeof memoryItemSchema>;
export type MemoryKind = MemoryItem["kind"];
export const memoryRecordSchema = memoryItemSchema.extend({
  id: z.string().uuid(),
  profile: z.string().min(1),
  source_agent: z.string().min(1),
  status: z.enum(["active", "superseded"]),
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
  origin: z.object({ profile: z.string().min(1), id: z.string().uuid() }).strict().optional(),
}).strict();
export type MemoryRecord = z.infer<typeof memoryRecordSchema>;

export function shouldAutoPromote(item: MemoryItem): boolean {
  return item.stability === "stable" && item.confidence === "high" && ["decision", "preference", "correction"].includes(item.kind);
}

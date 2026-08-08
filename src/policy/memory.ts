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
export type MemoryRecord = MemoryItem & {
  id: string;
  profile: string;
  source_agent: string;
  status: "active" | "superseded";
  created_at: string;
  updated_at: string;
  origin?: { profile: string; id: string };
};

export function shouldAutoPromote(item: MemoryItem): boolean {
  return item.stability === "stable" && item.confidence === "high" && ["decision", "preference", "correction"].includes(item.kind);
}

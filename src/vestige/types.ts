export type VestigeMemory = {
  id: string;
  content?: string;
  score?: number;
  createdAt?: string;
  updatedAt?: string;
};

export interface MemoryBackend {
  ingest(content: string, metadata: { kind: string; profile: string; sourceAgent: string }): Promise<string>;
  recall(query: string, limit: number): Promise<VestigeMemory[]>;
  get(ids: string[]): Promise<VestigeMemory[]>;
  delete(ids: string[]): Promise<{ deleted: string[]; failed: string[] }>;
  feedback(id: string, verdict: "helpful" | "unhelpful"): Promise<void>;
  status(): Promise<Record<string, unknown>>;
}

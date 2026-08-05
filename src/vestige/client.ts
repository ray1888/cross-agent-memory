import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CamError } from "../errors";
import type { MemoryBackend, VestigeMemory } from "./types";

function jsonResult(result: { content?: Array<{ type: string; text?: string }>; isError?: boolean }): any {
  const text = result.content?.find((part) => part.type === "text")?.text;
  if (!text) throw new CamError("VESTIGE_PROTOCOL", "Vestige returned no JSON text");
  let parsed: any;
  try { parsed = JSON.parse(text); } catch (cause) { throw new CamError("VESTIGE_PROTOCOL", "Vestige returned invalid JSON", { cause }); }
  if (result.isError || parsed?.success === false) throw new CamError("VESTIGE_ERROR", parsed?.error ?? parsed?.message ?? "Vestige tool failed");
  return parsed;
}

function records(value: any): any[] {
  if (Array.isArray(value)) return value;
  for (const key of ["results", "memories", "nodes", "items"]) if (Array.isArray(value?.[key])) return value[key];
  if (value?.node) return [value.node];
  return value?.id ? [value] : [];
}

export function normalizeVestigeMemories(value: unknown): VestigeMemory[] {
  return records(value)
    .filter((record) => record?.found !== false && typeof record?.id === "string" && typeof record?.content === "string")
    .map((record) => ({
      id: record.id,
      content: record.content,
      score: record.combinedScore ?? record.score,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    }));
}

export class VestigeClient implements MemoryBackend {
  private client?: Client;
  private transport?: StreamableHTTPClientTransport;
  private connecting?: Promise<Client>;
  constructor(private readonly port: number, private readonly token: string, private readonly onActivity?: () => void) {}

  private async connected(): Promise<Client> {
    if (this.client) return this.client;
    if (this.connecting) return this.connecting;
    const client = new Client({ name: "cross-agent-memory", version: "0.1.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${this.port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${this.token}` } },
    });
    this.transport = transport;
    this.connecting = (async () => {
      try {
        await client.connect(transport);
        this.client = client;
        return client;
      } catch (cause) {
        if (this.transport === transport) this.transport = undefined;
        throw new CamError("VESTIGE_UNAVAILABLE", `Vestige is unavailable on loopback port ${this.port}`, { cause });
      }
    })();
    try { return await this.connecting; }
    finally { this.connecting = undefined; }
  }

  private async call(name: string, args: Record<string, unknown>): Promise<any> {
    this.onActivity?.();
    const client = await this.connected();
    return jsonResult(await client.callTool({ name, arguments: args }) as any);
  }

  async ingest(content: string, metadata: { kind: string; profile: string; sourceAgent: string }): Promise<string> {
    const result = await this.call("smart_ingest", {
      content,
      node_type: metadata.kind === "decision" ? "decision" : "fact",
      tags: ["cam:v1", `cam:profile:${metadata.profile}`, `cam:kind:${metadata.kind}`],
      source: `cross-agent-memory:${metadata.sourceAgent}`,
      forceCreate: true,
    });
    const id = result.nodeId ?? result.id;
    if (typeof id !== "string") throw new CamError("VESTIGE_PROTOCOL", "Vestige ingest did not return a nodeId");
    return id;
  }

  async recall(query: string, limit: number): Promise<VestigeMemory[]> {
    const result = await this.call("recall", { mode: "lookup", query, limit, detail_level: "summary", tag_prefix: "cam:v1" });
    return normalizeVestigeMemories(result);
  }

  async get(ids: string[]): Promise<VestigeMemory[]> {
    const result = await this.call("memory", { action: "get_batch", ids });
    return normalizeVestigeMemories(result);
  }

  async delete(ids: string[]): Promise<{ deleted: string[]; failed: string[] }> {
    const deleted: string[] = [], failed: string[] = [];
    for (const id of ids) {
      try { await this.call("memory", { action: "delete", id, confirm: true, reason: "Cross-Agent Memory forget" }); deleted.push(id); }
      catch { failed.push(id); }
    }
    return { deleted, failed };
  }

  async feedback(id: string, verdict: "helpful" | "unhelpful"): Promise<void> {
    await this.call("memory", { action: verdict === "helpful" ? "promote" : "demote", id, reason: `cam feedback: ${verdict}` });
  }

  async status(): Promise<Record<string, unknown>> { return await this.call("memory_status", {}); }
  async close(): Promise<void> {
    try { await this.connecting; } catch {}
    await this.transport?.close();
    this.client = undefined;
    this.transport = undefined;
  }
}

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CamError } from "../errors";
import type { MemoryBackend, VestigeMemory } from "./types";

type ToolResult = { content?: Array<{ type: string; text?: string }>; isError?: boolean };
type VestigeConnection = {
  callTool(request: { name: string; arguments: Record<string, unknown> }): Promise<ToolResult>;
  close(): Promise<void>;
};

export type VestigeClientOptions = {
  onActivity?: () => void;
  ensureAvailable?: () => Promise<unknown>;
  connect?: () => Promise<VestigeConnection>;
};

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
  private connection?: VestigeConnection;
  private connecting?: Promise<VestigeConnection>;
  private recovering?: Promise<void>;
  constructor(private readonly port: number, private readonly token: string, private readonly options: VestigeClientOptions = {}) {}

  private async defaultConnect(): Promise<VestigeConnection> {
    const client = new Client({ name: "cross-agent-memory", version: "0.1.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${this.port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${this.token}` } },
    });
    try { await client.connect(transport); }
    catch (cause) {
      try { await transport.close(); } catch {}
      throw cause;
    }
    return {
      callTool: async (request) => await client.callTool(request) as ToolResult,
      close: async () => { await transport.close(); },
    };
  }

  private async connected(): Promise<VestigeConnection> {
    if (this.connection) return this.connection;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      try {
        const connection = await (this.options.connect?.() ?? this.defaultConnect());
        this.connection = connection;
        return connection;
      } catch (cause) {
        throw new CamError("VESTIGE_UNAVAILABLE", `Vestige is unavailable on loopback port ${this.port}`, { cause });
      }
    })();
    try { return await this.connecting; }
    finally { this.connecting = undefined; }
  }

  private async invalidate(connection: VestigeConnection): Promise<void> {
    if (this.connection !== connection) return;
    this.connection = undefined;
    try { await connection.close(); } catch {}
  }

  private async callOnce(name: string, args: Record<string, unknown>): Promise<any> {
    const connection = await this.connected();
    let result: ToolResult;
    try { result = await connection.callTool({ name, arguments: args }); }
    catch (cause) {
      await this.invalidate(connection);
      throw new CamError("VESTIGE_UNAVAILABLE", `Vestige connection was lost on loopback port ${this.port}`, { cause });
    }
    return jsonResult(result);
  }

  private async recover(): Promise<void> {
    if (!this.options.ensureAvailable) return;
    if (!this.recovering) {
      this.recovering = (async () => { await this.options.ensureAvailable!(); })();
    }
    const recovery = this.recovering;
    try { await recovery; }
    finally { if (this.recovering === recovery) this.recovering = undefined; }
  }

  private async call(name: string, args: Record<string, unknown>): Promise<any> {
    this.options.onActivity?.();
    try { return await this.callOnce(name, args); }
    catch (error) {
      if (!(error instanceof CamError) || error.code !== "VESTIGE_UNAVAILABLE" || !this.options.ensureAvailable) throw error;
      await this.recover();
      this.options.onActivity?.();
      return await this.callOnce(name, args);
    }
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
    const connection = this.connection;
    this.connection = undefined;
    if (connection) await connection.close();
  }
}

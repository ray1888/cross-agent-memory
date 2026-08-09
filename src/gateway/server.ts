import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { CamError } from "../errors";
import { memoryItemSchema } from "../policy/memory";
import type { MemoryService } from "./service";

const ids = z.array(z.string().uuid()).min(1).max(20);
const result = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });
const failure = (error: unknown) => ({ isError: true, content: [{ type: "text" as const, text: JSON.stringify({ error: error instanceof CamError ? error.code : "INTERNAL_ERROR", message: error instanceof Error ? error.message : "Unknown error" }) }] });
const safe = <T>(fn: () => Promise<T>) => fn().then(result, failure);

export const MEMORY_TOOL_NAMES = [
  "memory_recall",
  "memory_get",
  "memory_checkpoint",
  "memory_promote",
  "memory_feedback",
  "memory_forget",
  "memory_status",
] as const;

export function buildServer(service: MemoryService, options: { hosted?: boolean } = {}): McpServer {
  const server = new McpServer({ name: "cross-agent-memory", version: "0.1.0" });
  server.registerTool("memory_recall", { description: "Recall approved memories from the profile bound to this gateway.", inputSchema: { query: z.string().min(1).max(500), limit: z.number().int().min(1).max(10).default(5), detail: z.enum(["brief", "summary"]).default("summary") }, annotations: { readOnlyHint: true, openWorldHint: false } }, ({ query, limit, detail }) => safe(() => service.recall(query, limit, detail)));
  server.registerTool("memory_get", { description: "Get full details for explicitly selected memory IDs.", inputSchema: { ids }, annotations: { readOnlyHint: true, openWorldHint: false } }, ({ ids }) => safe(() => service.get(ids)));
  server.registerTool("memory_checkpoint", { description: "Store a small set of durable, structured conclusions.", inputSchema: { items: z.array(memoryItemSchema).min(1).max(10), target: z.enum(["project", "shared"]).optional() }, annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false } }, (input) => safe(() => service.checkpoint(input)));
  if (!options.hosted) server.registerTool("memory_promote", { description: "Promote writable memories to the managed Obsidian Inbox.", inputSchema: { ids }, annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false } }, ({ ids }) => safe(() => service.promote(ids)));
  server.registerTool("memory_feedback", { description: "Mark a writable memory helpful, unhelpful, or incorrect. Incorrect requires a replacement.", inputSchema: { id: z.string().uuid(), verdict: z.enum(["helpful", "unhelpful", "incorrect"]), replacement: memoryItemSchema.omit({ replaces_id: true }).optional() }, annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false } }, ({ id, verdict, replacement }) => safe(() => service.feedback(id, verdict, replacement)));
  server.registerTool("memory_forget", { description: "Delete writable memories from managed stores. Requires explicit confirmation.", inputSchema: { ids, confirm: z.literal(true) }, annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false } }, ({ ids, confirm }) => safe(() => service.forget(ids, confirm)));
  server.registerTool("memory_status", { description: "Return profile and service health without memory content.", inputSchema: {}, annotations: { readOnlyHint: true, openWorldHint: false } }, () => safe(() => service.status()));
  return server;
}

export async function runStdioServer(service: MemoryService): Promise<void> {
  const server = buildServer(service);
  const transport = new StdioServerTransport();
  await server.connect(transport);

  // MCP connect() resolves after setup. Keep Bun alive for the lifetime of the
  // parent stdio session, then close the server cleanly when the client exits.
  await new Promise<void>((resolve) => {
    const finish = () => {
      process.stdin.off("end", finish);
      process.stdin.off("close", finish);
      resolve();
    };
    process.stdin.once("end", finish);
    process.stdin.once("close", finish);
    process.stdin.resume();
  });
  await server.close();
}

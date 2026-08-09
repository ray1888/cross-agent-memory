import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { runtimeRoot } from "../config";
import { CamError } from "../errors";
import { memoryRecordSchema, type MemoryRecord } from "../policy/memory";
import { ensurePrivateDir, writePrivateFile } from "../runtime/fs";
import { renderObsidianNote } from "./publisher";

const profileId = z.string().regex(/^[a-z][a-z0-9-]{1,62}$/);
const endpointPath = /^\/mcp\/v1\/spaces\/[a-f0-9]{64}$/;
const inboxPath = z.string().regex(/^Agent Memory\/Inbox\/[A-Za-z0-9][A-Za-z0-9._/-]*$/)
  .refine((value) => !value.split("/").some((part) => part === "." || part === ".."), "inbox path cannot traverse directories");

export const obsidianProjectionSchema = z.object({
  version: z.literal(1),
  profile: profileId,
  endpoint: z.string().url(),
  vault: z.string().min(1),
  inbox: inboxPath,
  tokenEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/),
  sourceAgent: z.string().min(1).max(100),
}).strict().superRefine((value, ctx) => {
  let url: URL;
  try { url = new URL(value.endpoint); } catch { return; }
  if (!endpointPath.test(url.pathname) || url.search || url.hash || url.username || url.password || !["http:", "https:"].includes(url.protocol)) {
    ctx.addIssue({ code: "custom", path: ["endpoint"], message: "endpoint must be an HTTP(S) Hub space MCP URL" });
  }
  if (!isAbsolute(value.vault)) ctx.addIssue({ code: "custom", path: ["vault"], message: "vault must be an absolute path" });
});

export type ObsidianProjection = z.infer<typeof obsidianProjectionSchema>;

export function projectionConfigPath(profile: string): string {
  return join(runtimeRoot, "config", "obsidian-projections", `${profileId.parse(profile)}.json`);
}

export function configureObsidianProjection(input: unknown, force = false): { config: ObsidianProjection; path: string } {
  const parsed = obsidianProjectionSchema.parse(input);
  const path = projectionConfigPath(parsed.profile);
  if (existsSync(path) && !force) throw new CamError("OBSIDIAN_PROJECTION_EXISTS", `Refusing to overwrite projection config: ${path}`);
  writePrivateFile(path, JSON.stringify(parsed, null, 2) + "\n");
  return { config: parsed, path };
}

export function loadObsidianProjection(profile: string): ObsidianProjection {
  const path = projectionConfigPath(profile);
  try { return obsidianProjectionSchema.parse(JSON.parse(readFileSync(path, "utf8"))); }
  catch (cause) { throw new CamError("OBSIDIAN_PROJECTION_INVALID", `Cannot read a valid projection config: ${path}`, { cause }); }
}

type ToolResult = { content?: Array<{ type: string; text?: string }>; isError?: boolean };

export function parseMemoryGetResult(result: ToolResult, requestedIds: string[]): MemoryRecord[] {
  const text = result.content?.find((part) => part.type === "text")?.text;
  if (result.isError || !text) throw new CamError("OBSIDIAN_HUB_RESPONSE", "Hub memory_get failed or returned no JSON text");
  let body: unknown;
  try { body = JSON.parse(text); } catch (cause) { throw new CamError("OBSIDIAN_HUB_RESPONSE", "Hub memory_get returned invalid JSON", { cause }); }
  let parsed: MemoryRecord[];
  try { parsed = z.object({ memories: z.array(memoryRecordSchema) }).strict().parse(body).memories; }
  catch (cause) { throw new CamError("OBSIDIAN_HUB_RESPONSE", "Hub memory_get returned an invalid memory payload", { cause }); }
  const requested = new Set(requestedIds);
  const received = new Set(parsed.map(({ id }) => id));
  if (received.size !== parsed.length || parsed.some(({ id }) => !requested.has(id)) || requestedIds.some((id) => !received.has(id))) {
    throw new CamError("OBSIDIAN_HUB_RESPONSE", "Hub memory_get response did not exactly match the requested IDs");
  }
  return parsed;
}

export async function fetchHubMemories(config: ObsidianProjection, ids: string[], env: NodeJS.ProcessEnv = process.env): Promise<MemoryRecord[]> {
  const requested = z.array(z.string().uuid()).min(1).max(20).parse(ids);
  const token = env[config.tokenEnv];
  if (!token) throw new CamError("OBSIDIAN_HUB_TOKEN_MISSING", `Required token environment variable is not set: ${config.tokenEnv}`);
  const client = new Client({ name: config.sourceAgent, version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(new URL(config.endpoint), {
    requestInit: { headers: { authorization: `Bearer ${token}`, "x-cam-client": config.sourceAgent } },
  });
  try {
    await client.connect(transport);
    return parseMemoryGetResult(await client.callTool({ name: "memory_get", arguments: { ids: requested } }) as ToolResult, requested);
  } finally {
    await client.close().catch(() => {});
  }
}

function contains(root: string, child: string): boolean {
  const rel = relative(root, child);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

export function writeObsidianProjection(config: ObsidianProjection, record: MemoryRecord): string {
  const valid = memoryRecordSchema.parse(record);
  let vault: string;
  try { vault = realpathSync(config.vault); } catch (cause) { throw new CamError("OBSIDIAN_VAULT_MISSING", `Vault does not exist: ${config.vault}`, { cause }); }
  const inbox = resolve(vault, ...config.inbox.split("/"));
  if (!contains(vault, inbox)) throw new CamError("OBSIDIAN_PATH_REJECTED", "Projection inbox escaped the Vault");
  ensurePrivateDir(inbox);
  const actualInbox = realpathSync(inbox);
  if (!contains(vault, actualInbox)) throw new CamError("OBSIDIAN_PATH_REJECTED", "Projection inbox resolves outside the Vault");
  const target = join(actualInbox, `${valid.id}.md`);
  if (existsSync(target) && lstatSync(target).isSymbolicLink()) throw new CamError("OBSIDIAN_PATH_REJECTED", "Refusing to replace a symlinked projection note");
  const temporary = join(actualInbox, `.${valid.id}.${randomBytes(6).toString("hex")}.tmp`);
  const descriptor = openSync(temporary, "wx", 0o600);
  let preparationError: unknown;
  try { writeSync(descriptor, renderObsidianNote(valid), null, "utf8"); fsyncSync(descriptor); }
  catch (cause) { preparationError = cause; }
  finally { closeSync(descriptor); }
  if (preparationError) {
    try { if (existsSync(temporary)) unlinkSync(temporary); } catch {}
    throw new CamError("OBSIDIAN_WRITE_FAILED", `Unable to prepare projection note: ${target}`, { cause: preparationError });
  }
  try { renameSync(temporary, target); }
  catch (cause) {
    try {
      if (process.platform !== "win32" || !existsSync(target) || lstatSync(target).isSymbolicLink()) throw cause;
      unlinkSync(target);
      renameSync(temporary, target);
    } catch (replacementCause) {
      if (existsSync(temporary)) unlinkSync(temporary);
      throw new CamError("OBSIDIAN_WRITE_FAILED", `Unable to write projection note: ${target}`, { cause: replacementCause });
    }
  }
  return target;
}

export async function publishObsidianProjection(profile: string, ids: string[]): Promise<Array<{ id: string; path: string }>> {
  const config = loadObsidianProjection(profile);
  const records = await fetchHubMemories(config, ids);
  return records.map((record) => ({ id: record.id, path: writeObsidianProjection(config, record) }));
}

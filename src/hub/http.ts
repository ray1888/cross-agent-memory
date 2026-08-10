import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { CamError } from "../errors";
import { pruneBackups, runBackup } from "../backup/engine";
import { DailyBackupScheduler } from "../backup/schedule";
import { buildServer } from "../gateway/server";
import { HubControlPlane, type HubPrincipal } from "./control-plane";
import type { HubConfig } from "./config";
import { HubMemoryRuntime } from "./namespaces";
import { onboarding } from "./onboarding";

const registerSchema = z.object({ inviteToken: z.string(), username: z.string(), password: z.string() }).strict();
const loginSchema = z.object({ username: z.string(), password: z.string() }).strict();
const patSchema = z.object({ name: z.string(), expiresInDays: z.number().int().optional() }).strict();
const namedSchema = z.object({ slug: z.string(), name: z.string() }).strict();
const projectSchema = namedSchema.extend({ clientId: z.string().uuid() }).strict();
const spaceSchema = z.object({ projectId: z.string().uuid() }).strict();

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } });
}

function bearer(request: Request): string {
  const value = request.headers.get("authorization") ?? "";
  if (!value.startsWith("Bearer ")) throw new CamError("AUTH_INVALID", "Bearer credential is required");
  return value.slice(7);
}

async function body(request: Request): Promise<unknown> {
  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > 32_768) throw new CamError("REQUEST_TOO_LARGE", "Request body is too large");
  const text = await request.text();
  if (Buffer.byteLength(text, "utf8") > 32_768) throw new CamError("REQUEST_TOO_LARGE", "Request body is too large");
  return JSON.parse(text);
}

function statusFor(error: unknown): number {
  if (!(error instanceof CamError)) return error instanceof z.ZodError || error instanceof SyntaxError ? 400 : 500;
  if (error.code.startsWith("AUTH_")) return 401;
  if (error.code.endsWith("NOT_FOUND")) return 404;
  if (error.code === "NAMESPACE_CAPACITY") return 503;
  return 400;
}

function publicError(error: unknown): Response {
  const status = statusFor(error);
  const code = error instanceof CamError ? error.code : error instanceof z.ZodError ? "INVALID_INPUT" : "INTERNAL_ERROR";
  const message = status === 500 ? "Internal server error" : error instanceof Error ? error.message : "Request failed";
  return json({ error: code, message }, status);
}

const dashboard = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Cross-Agent Memory Hub</title><style>body{font:16px system-ui;max-width:760px;margin:12vh auto;padding:0 24px;color:#18212b}code{background:#eef2f5;padding:.2em .4em;border-radius:4px}</style><main><h1>Cross-Agent Memory Hub</h1><p>Private multi-client memory service. Use the JSON control API to register, create a PAT, client, project and opaque MCP Space.</p><p>Health: <code>/healthz</code> · API: <code>/api/v1</code></p></main></html>`;

export async function startHub(config: HubConfig): Promise<{ hostname: string; port: number; stop: () => Promise<void> }> {
  const control = new HubControlPlane(config.database);
  const runtime = new HubMemoryRuntime(config.runtimeRoot);
  let maintenance = false, activeRequests = 0;
  const reap = setInterval(() => void runtime.evictIdle(), 60_000);
  reap.unref?.();

  const listener = Bun.serve({
    hostname: config.host,
    port: config.port,
    idleTimeout: 60,
    async fetch(request) {
      const url = new URL(request.url), path = url.pathname;
      if (path === "/healthz") return json({ status: maintenance ? "maintenance" : "ok", runtime: runtime.stats() });
      if (maintenance) return json({ error: "maintenance", message: "Hub backup maintenance is in progress" }, 503);
      activeRequests++;
      try {
        if (path === "/") return new Response(dashboard, { headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'", "x-content-type-options": "nosniff" } });
        if (path === "/api/v1/register" && request.method === "POST") return json(await control.register(registerSchema.parse(await body(request))), 201);
        if (path === "/api/v1/login" && request.method === "POST") {
          const value = loginSchema.parse(await body(request));
          return json(await control.login(value.username, value.password));
        }

        const mcp = path.match(/^\/mcp\/v1\/spaces\/([a-f0-9]{64})$/);
        if (mcp) {
          if (!["GET", "POST", "DELETE"].includes(request.method)) return json({ error: "method_not_allowed" }, 405);
          const binding = control.resolveSpace(bearer(request), mcp[1]!);
          const lease = await runtime.service(binding, request.headers.get("x-cam-client")?.slice(0, 80) || binding.clientSlug);
          const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
          const server = buildServer(lease.value, { hosted: true });
          try { await server.connect(transport); return await transport.handleRequest(request); }
          finally { await server.close(); lease.release(); }
        }

        let principal: HubPrincipal;
        if (path.startsWith("/api/v1/")) principal = control.authenticateSession(bearer(request));
        else return json({ error: "not_found" }, 404);

        if (path === "/api/v1/logout" && request.method === "POST") { control.revokeSession(principal.userId, bearer(request)); return new Response(null, { status: 204 }); }
        if (path === "/api/v1/pats" && request.method === "POST") { const value = patSchema.parse(await body(request)); return json(control.createPat(principal.userId, value.name, value), 201); }
        const revokePat = path.match(/^\/api\/v1\/pats\/([0-9a-f-]{36})\/revoke$/);
        if (revokePat && request.method === "POST") return json({ revoked: control.revokePat(principal.userId, revokePat[1]!) });
        if (path === "/api/v1/clients" && request.method === "POST") return json(control.createClient(principal.userId, namedSchema.parse(await body(request))), 201);
        if (path === "/api/v1/projects" && request.method === "POST") { const value = projectSchema.parse(await body(request)); return json(control.createProject(principal.userId, value.clientId, value), 201); }
        if (path === "/api/v1/spaces" && request.method === "POST") { const binding = control.createSpace(principal.userId, spaceSchema.parse(await body(request)).projectId); return json({ ...binding, onboarding: onboarding(config.publicUrl, binding) }, 201); }
        const onboardingPath = path.match(/^\/api\/v1\/onboarding\/([a-f0-9]{64})$/);
        if (onboardingPath && request.method === "GET") {
          const binding = control.resolveSpaceForUser(principal.userId, onboardingPath[1]!);
          return json({ ...binding, onboarding: onboarding(config.publicUrl, binding) });
        }
        return json({ error: "not_found" }, 404);
      } catch (error) { return publicError(error); }
      finally { activeRequests--; }
    },
    error(error) {
      console.error(JSON.stringify({ event: "hub_request_error", message: error instanceof Error ? error.message : "unknown" }));
      return json({ error: "internal_error" }, 500);
    },
  });

  const scheduler = config.backup?.enabled ? new DailyBackupScheduler(async () => {
    maintenance = true;
    try {
      const deadline = Date.now() + 60_000;
      while (activeRequests > 0 && Date.now() < deadline) await Bun.sleep(100);
      if (activeRequests > 0) throw new CamError("BACKUP_MAINTENANCE_TIMEOUT", "Hub requests did not drain within 60 seconds");
      await runtime.close();
      const entry = await runBackup({
        scope: "hub",
        sourceRoot: config.dataRoot,
        backupRoot: config.backup!.root,
        instanceId: config.backup!.instanceId,
      });
      const retention = pruneBackups(config.backup!.root);
      console.info(JSON.stringify({ event: "hub_backup_complete", backup_id: entry.id, retention }));
    } catch (error) {
      console.error(JSON.stringify({ event: "hub_backup_failed", message: error instanceof Error ? error.message : "unknown" }));
    } finally { maintenance = false; }
  }) : undefined;
  scheduler?.start();

  return { hostname: listener.hostname ?? config.host, port: listener.port ?? config.port, async stop() { scheduler?.stop(); maintenance = true; clearInterval(reap); listener.stop(true); await runtime.close(); control.close(); } };
}

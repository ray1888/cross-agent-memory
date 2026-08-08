import { timingSafeEqual } from "node:crypto";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { loadProfile } from "../config";
import { createMemoryService } from "../gateway/bootstrap";
import { retainVestigeReferenceUntilExit } from "../gateway/lifecycle";
import { buildServer } from "../gateway/server";
import type { MemoryService } from "../gateway/service";
import { readSecret } from "../runtime/keychain";
import type { ServerConfig } from "./config";

type ActiveRoute = {
  token: string;
  service: MemoryService;
  releaseReference?: () => void;
};

function authorized(request: Request, expected: string): boolean {
  const header = request.headers.get("authorization") ?? "";
  const prefix = "Bearer ";
  if (!header.startsWith(prefix)) return false;
  const actual = Buffer.from(header.slice(prefix.length), "utf8");
  const wanted = Buffer.from(expected, "utf8");
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { "cache-control": "no-store" } });
}

export async function startHttpMemoryServer(config: ServerConfig): Promise<{ hostname: string; port: number; stop: () => Promise<void> }> {
  const routes = new Map<string, ActiveRoute>();
  try {
    for (const route of config.routes) {
      const profile = await loadProfile(route.profile);
      const releaseReference = profile.type === "project" ? retainVestigeReferenceUntilExit(profile.id) : undefined;
      try {
        const service = await createMemoryService(profile, route.sourceAgent, route.cwd);
        routes.set(route.path, { token: readSecret(route.tokenAccount), service, releaseReference });
      } catch (error) {
        releaseReference?.();
        throw error;
      }
    }
  } catch (error) {
    for (const route of routes.values()) route.releaseReference?.();
    throw error;
  }

  const listener = Bun.serve({
    hostname: config.host,
    port: config.port,
    idleTimeout: 60,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/healthz") return json({ status: "ok", routes: routes.size });
      const route = routes.get(url.pathname);
      if (!route) return json({ error: "not_found" }, 404);
      if (!authorized(request, route.token)) return json({ error: "unauthorized" }, 401);
      if (!["GET", "POST", "DELETE"].includes(request.method)) return json({ error: "method_not_allowed" }, 405);
      // Stateless MCP transports are intentionally single-request objects. A
      // new server/transport pair also prevents protocol state from leaking
      // between clients that share the same authenticated route.
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      const server = buildServer(route.service);
      try {
        await server.connect(transport);
        return await transport.handleRequest(request);
      } finally {
        await server.close();
      }
    },
    error(error) {
      console.error(JSON.stringify({ event: "request_error", message: error instanceof Error ? error.message : "Unknown error" }));
      return json({ error: "internal_error" }, 500);
    },
  });

  return {
    hostname: listener.hostname ?? config.host ?? "0.0.0.0",
    port: listener.port ?? config.port ?? 8787,
    async stop() {
      listener.stop(true);
      for (const route of routes.values()) route.releaseReference?.();
    },
  };
}

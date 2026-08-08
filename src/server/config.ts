import { dirname, isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { CamError } from "../errors";

const routeSchema = z.object({
  path: z.string().regex(/^\/mcp\/[a-z][a-z0-9-]{1,62}$/),
  profile: z.string().min(1),
  sourceAgent: z.string().min(1),
  cwd: z.string().min(1),
  tokenAccount: z.string().min(1),
}).strict();

export const serverConfigSchema = z.object({
  version: z.literal(1),
  host: z.string().min(1).default("0.0.0.0"),
  port: z.number().int().min(1024).max(65535).default(8787),
  routes: z.array(routeSchema).min(1),
}).strict().superRefine((value, ctx) => {
  const seen = new Set<string>();
  value.routes.forEach((route, index) => {
    if (seen.has(route.path)) ctx.addIssue({ code: "custom", path: ["routes", index, "path"], message: "route paths must be unique" });
    seen.add(route.path);
  });
});

export type ServerConfig = z.infer<typeof serverConfigSchema>;

export async function loadServerConfig(path: string): Promise<ServerConfig> {
  const absolute = resolve(path);
  const base = dirname(absolute);
  let raw: unknown;
  try { raw = await Bun.file(absolute).json(); }
  catch (cause) { throw new CamError("SERVER_CONFIG_NOT_FOUND", `Cannot read server config: ${absolute}`, { cause }); }
  const parsed = serverConfigSchema.safeParse(raw);
  if (!parsed.success) throw new CamError("INVALID_SERVER_CONFIG", z.prettifyError(parsed.error));
  return {
    ...parsed.data,
    routes: parsed.data.routes.map((route) => ({
      ...route,
      profile: isAbsolute(route.profile) ? route.profile : resolve(base, route.profile),
      cwd: isAbsolute(route.cwd) ? route.cwd : resolve(base, route.cwd),
    })),
  };
}

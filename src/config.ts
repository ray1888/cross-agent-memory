import { existsSync, realpathSync } from "node:fs";
import { homedir, platform } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { CamError } from "./errors";

const vestigeEndpoint = z.object({
  port: z.number().int().min(1024).max(65535),
  tokenKeychainAccount: z.string().min(1),
}).strict();

export const profileSchema = z.object({
  version: z.literal(1),
  id: z.string().regex(/^[a-z][a-z0-9-]{1,62}$/),
  type: z.enum(["shared", "project"]),
  confidential: z.boolean(),
  approvedRoots: z.array(z.string().min(1)).min(1).optional(),
  vestige: vestigeEndpoint,
  sharedVestige: vestigeEndpoint.optional(),
  obsidian: z.object({
    inboxPath: z.string().regex(/^Agent Memory\/Inbox\//),
    readOnlyAllowlist: z.array(z.string().min(1)).default([]),
  }).strict().optional(),
  allowedAgents: z.array(z.string().min(1)).min(1),
  allowCloudAgents: z.boolean(),
}).strict().superRefine((value, ctx) => {
  if (value.type === "project" && !value.approvedRoots) ctx.addIssue({ code: "custom", path: ["approvedRoots"], message: "project profile requires approvedRoots" });
  if (value.type === "project" && !value.sharedVestige) ctx.addIssue({ code: "custom", path: ["sharedVestige"], message: "project profile requires sharedVestige" });
  if (value.type === "project" && value.sharedVestige?.port === value.vestige.port) ctx.addIssue({ code: "custom", path: ["sharedVestige", "port"], message: "project and shared Vestige ports must differ" });
  if (value.type === "shared" && value.approvedRoots) ctx.addIssue({ code: "custom", path: ["approvedRoots"], message: "shared profile cannot bind project roots" });
  if (value.type === "shared" && value.confidential) ctx.addIssue({ code: "custom", path: ["confidential"], message: "confidential classification is only valid for project profiles" });
  if (value.obsidian?.readOnlyAllowlist.some((path) => path.startsWith(value.obsidian!.inboxPath))) ctx.addIssue({ code: "custom", path: ["obsidian", "readOnlyAllowlist"], message: "managed Inbox cannot also be a read-only knowledge source" });
});

export type Profile = z.infer<typeof profileSchema>;
function defaultRuntimeRoot(): string {
  if (platform() === "darwin") return join(homedir(), "Library", "Application Support", "CrossAgentMemory");
  if (platform() === "win32") return join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "CrossAgentMemory");
  return join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "cross-agent-memory");
}
export const runtimeRoot = process.env.CAM_RUNTIME_ROOT ?? defaultRuntimeRoot();
export const modelCacheRoot = process.env.CAM_MODEL_CACHE_ROOT ?? join(homedir(), "Library", "Caches", "CrossAgentMemory", "fastembed");
export const profileDir = join(runtimeRoot, "config", "profiles");

export async function loadProfile(idOrPath: string): Promise<Profile> {
  const path = isAbsolute(idOrPath) || idOrPath.includes(sep) ? resolve(idOrPath) : join(profileDir, `${idOrPath}.json`);
  let raw: unknown;
  try { raw = await Bun.file(path).json(); } catch (cause) { throw new CamError("PROFILE_NOT_FOUND", `Cannot read profile: ${path}`, { cause }); }
  const parsed = profileSchema.safeParse(raw);
  if (!parsed.success) throw new CamError("INVALID_PROFILE", z.prettifyError(parsed.error));
  return parsed.data;
}

function contains(root: string, child: string): boolean {
  const rel = relative(root, child);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

export function assertProfileBinding(profile: Profile, cwd = process.cwd()): void {
  if (profile.type === "shared") return;
  let actual: string;
  try { actual = realpathSync(cwd); } catch (cause) { throw new CamError("INVALID_CWD", `Cannot resolve cwd: ${cwd}`, { cause }); }
  const roots = profile.approvedRoots?.map((root) => {
    if (!existsSync(root)) throw new CamError("INVALID_PROFILE_ROOT", `Approved root does not exist: ${root}`);
    return realpathSync(root);
  }) ?? [];
  if (!roots.some((root) => contains(root, actual))) throw new CamError("PROFILE_CWD_MISMATCH", `Current directory is outside approved roots for profile ${profile.id}`);
}

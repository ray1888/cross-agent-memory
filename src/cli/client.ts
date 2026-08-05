import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Profile } from "../config";
import { assertProfileBinding, runtimeRoot } from "../config";
import { CamError } from "../errors";
import { writePrivateFile } from "../runtime/fs";

export type ClientKind = "cursor" | "codex-cli" | "codex-desktop";

const templates: Record<ClientKind, string> = {
  cursor: "cursor-mcp.json",
  "codex-cli": "codex-config.toml",
  "codex-desktop": "codex-desktop-shared.toml",
};

function renderedTemplate(kind: ClientKind, profile: Profile, projectRoot?: string): string {
  if (!(kind in templates)) throw new CamError("CLIENT_KIND_INVALID", `Unknown client kind: ${kind}`);
  if (kind === "codex-desktop" && profile.type !== "shared") throw new CamError("DESKTOP_SHARED_ONLY", "Codex Desktop v1 can only be rendered for a shared profile");
  if (kind !== "codex-desktop" && profile.type !== "project") throw new CamError("PROJECT_PROFILE_REQUIRED", `${kind} requires a project profile`);
  const root = projectRoot ? resolve(projectRoot) : undefined;
  if (profile.type === "project") {
    if (!root) throw new CamError("PROJECT_ROOT_REQUIRED", `${kind} requires --project-root`);
    assertProfileBinding(profile, root);
  }
  const repositoryRoot = resolve(import.meta.dir, "../..");
  const templatePath = resolve(repositoryRoot, "templates", templates[kind]);
  const rendered = readFileSync(templatePath, "utf8")
    .replaceAll("__REPO_ROOT__", repositoryRoot)
    .replaceAll("__RUNTIME_ROOT__", runtimeRoot)
    .replaceAll("__PROFILE__", profile.id)
    .replaceAll("__PROJECT_ROOT__", root ?? "");
  if (/__[A-Z_]+__/.test(rendered)) throw new CamError("CLIENT_TEMPLATE_INCOMPLETE", `Unresolved placeholder in ${templatePath}`);
  return rendered;
}

export function renderClientConfig(kind: ClientKind, profile: Profile, projectRoot: string | undefined, output: string, force = false): string {
  const target = resolve(output);
  if (existsSync(target) && !force) throw new CamError("CLIENT_CONFIG_EXISTS", `Refusing to overwrite client config: ${target}`);
  writePrivateFile(target, renderedTemplate(kind, profile, projectRoot));
  return target;
}

function mergeJson(existing: string, generated: string, force: boolean): string {
  let current: Record<string, unknown>, addition: { mcpServers?: Record<string, unknown> };
  try {
    current = existing.trim() ? JSON.parse(existing) : {};
    addition = JSON.parse(generated);
  } catch (cause) {
    throw new CamError("CLIENT_CONFIG_INVALID", "Existing or generated client JSON is invalid", { cause });
  }
  if (!current || Array.isArray(current) || typeof current !== "object") throw new CamError("CLIENT_CONFIG_INVALID", "Client JSON must contain an object");
  const currentServers = current.mcpServers;
  if (currentServers !== undefined && (!currentServers || Array.isArray(currentServers) || typeof currentServers !== "object")) throw new CamError("CLIENT_CONFIG_INVALID", "mcpServers must be an object");
  const merged = { ...((currentServers as Record<string, unknown> | undefined) ?? {}) };
  for (const [name, value] of Object.entries(addition.mcpServers ?? {})) {
    if (name in merged && !force) throw new CamError("CLIENT_SERVER_EXISTS", `Refusing to replace existing MCP server: ${name}`);
    merged[name] = value;
  }
  return JSON.stringify({ ...current, mcpServers: merged }, null, 2) + "\n";
}

function mergeToml(existing: string, generated: string, force: boolean): string {
  const header = generated.match(/^\[mcp_servers\.[^\]]+\]/m)?.[0];
  if (!header) throw new CamError("CLIENT_CONFIG_INVALID", "Generated client TOML has no MCP server table");
  const lines = existing.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === header);
  if (start < 0) return `${existing.trimEnd()}${existing.trim() ? "\n\n" : ""}${generated.trim()}\n`;
  if (!force) throw new CamError("CLIENT_SERVER_EXISTS", `Refusing to replace existing MCP server: ${header.slice(1, -1)}`);
  const childPrefix = `${header.slice(0, -1)}.`;
  let end = start + 1;
  while (end < lines.length) {
    const nextHeader = lines[end]!.match(/^\s*(\[[^[][^\]]*\])/i)?.[1];
    if (nextHeader && !nextHeader.startsWith(childPrefix)) break;
    end++;
  }
  const before = lines.slice(0, start).join("\n").trimEnd();
  const after = lines.slice(end).join("\n").trimStart();
  return [before, generated.trim(), after].filter(Boolean).join("\n\n") + "\n";
}

export function installClientConfig(kind: ClientKind, profile: Profile, projectRoot: string | undefined, output: string, force = false): string {
  const target = resolve(output);
  const generated = renderedTemplate(kind, profile, projectRoot);
  const existing = existsSync(target) ? readFileSync(target, "utf8") : "";
  writePrivateFile(target, kind === "cursor" ? mergeJson(existing, generated, force) : mergeToml(existing, generated, force));
  return target;
}

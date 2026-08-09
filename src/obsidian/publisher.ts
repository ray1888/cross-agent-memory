import { readFileSync } from "node:fs";
import type { Profile } from "../config";
import { CamError } from "../errors";
import type { MemoryRecord } from "../policy/memory";
import { assertSafeMemory, assertSafeText } from "../policy/scanner";
import { readSecret } from "../runtime/keychain";
import { Spool, type SpoolOperation } from "./spool";

export interface KnowledgePublisher {
  apply(operation: SpoolOperation, record: MemoryRecord): Promise<void>;
  delete(profile: string, id: string): Promise<void>;
  recall?(query: string, limit: number, detail: "brief" | "summary"): Promise<KnowledgeResult[]>;
}

export type KnowledgeResult = { source: "obsidian"; path: string; excerpt: string; score: number };

function loadCaCertificate(path: string | undefined): string | undefined {
  if (!path) return undefined;
  let certificate: string;
  try { certificate = readFileSync(path, "utf8"); }
  catch (cause) { throw new CamError("OBSIDIAN_CA_INVALID", `Unable to read the Obsidian CA certificate at ${path}`, { cause }); }
  if (Buffer.byteLength(certificate) > 64 * 1024 || !certificate.includes("-----BEGIN CERTIFICATE-----") || !certificate.includes("-----END CERTIFICATE-----")) {
    throw new CamError("OBSIDIAN_CA_INVALID", `The Obsidian CA certificate at ${path} is not a valid PEM certificate`);
  }
  return certificate;
}

function obsidianFetch(url: string, init: RequestInit, caCertificate?: string): Promise<Response> {
  const options = caCertificate ? { ...init, tls: { ca: caCertificate } } : init;
  return fetch(url, options as RequestInit);
}

export function normalizeLoopbackRestUrl(value: string): string {
  let url: URL;
  try { url = new URL(value); }
  catch (cause) { throw new CamError("OBSIDIAN_URL_REJECTED", "Obsidian REST URL is invalid", { cause }); }
  const host = url.hostname.toLocaleLowerCase();
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !["127.0.0.1", "localhost", "[::1]", "::1"].includes(host)) {
    throw new CamError("OBSIDIAN_URL_REJECTED", "Obsidian REST URL must use HTTP(S) on loopback");
  }
  if (url.username || url.password || (url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) {
    throw new CamError("OBSIDIAN_URL_REJECTED", "Obsidian REST URL must not contain credentials, a path, query, or fragment");
  }
  return url.toString().replace(/\/$/, "");
}

export async function probeObsidianRest(baseUrl: string, apiKey: string, caCertificate?: string): Promise<{ goodAuth: boolean; badRejected: boolean }> {
  const base = normalizeLoopbackRestUrl(baseUrl);
  const authenticated = async (token: string): Promise<boolean> => {
    const response = await obsidianFetch(`${base}/`, { headers: { Authorization: `Bearer ${token}` } }, caCertificate);
    if (!response.ok) return false;
    const body = await response.json() as { authenticated?: unknown };
    return body.authenticated === true;
  };
  return {
    goodAuth: await authenticated(apiKey),
    badRejected: !(await authenticated("cam-doctor-invalid-obsidian-token")),
  };
}

export class NoopPublisher implements KnowledgePublisher {
  async apply(_operation: SpoolOperation, _record: MemoryRecord): Promise<void> {}
  async delete(_profile: string, _id: string): Promise<void> {}
  async recall(_query: string, _limit: number, _detail: "brief" | "summary"): Promise<KnowledgeResult[]> { return []; }
}

export class UnavailablePublisher implements KnowledgePublisher {
  async apply(_operation: SpoolOperation, _record: MemoryRecord): Promise<void> { throw new CamError("OBSIDIAN_UNAVAILABLE", "Obsidian publishing is configured but its REST environment is unavailable"); }
  async delete(_profile: string, _id: string): Promise<void> { throw new CamError("OBSIDIAN_UNAVAILABLE", "Obsidian publishing is configured but its REST environment is unavailable"); }
  async recall(_query: string, _limit: number, _detail: "brief" | "summary"): Promise<KnowledgeResult[]> { return []; }
}

function yaml(value: string): string { return JSON.stringify(value); }

export function renderObsidianNote(record: MemoryRecord): string {
  assertSafeMemory(record);
  const frontmatter = ["---", `cam_id: ${yaml(record.id)}`, `profile: ${yaml(record.profile)}`, `kind: ${yaml(record.kind)}`, `confidence: ${yaml(record.confidence)}`, `stability: ${yaml(record.stability)}`, `status: ${yaml(record.status)}`, `created_at: ${yaml(record.created_at)}`, `updated_at: ${yaml(record.updated_at)}`, `source_agent: ${yaml(record.source_agent)}`, "---", "", record.statement];
  if (record.origin) frontmatter.splice(frontmatter.indexOf("---", 1), 0, `origin_profile: ${yaml(record.origin.profile)}`, `origin_id: ${yaml(record.origin.id)}`);
  if (record.evidence) frontmatter.push("", "## Evidence", "", record.evidence);
  return frontmatter.join("\n") + "\n";
}

export class ObsidianRestPublisher implements KnowledgePublisher {
  private baseUrl: string;
  constructor(private profile: Profile, baseUrl: string, private apiKey: string, private caCertificate?: string) { this.baseUrl = normalizeLoopbackRestUrl(baseUrl); }
  static fromEnvironment(profile: Profile): KnowledgePublisher {
    const base = process.env.CAM_OBSIDIAN_REST_URL;
    const account = process.env.CAM_OBSIDIAN_KEYCHAIN_ACCOUNT;
    if (!profile.obsidian) return new NoopPublisher();
    if (!base || !account) return new UnavailablePublisher();
    return new ObsidianRestPublisher(profile, base, readSecret(account), loadCaCertificate(process.env.CAM_OBSIDIAN_CA_CERT_PATH));
  }
  private path(id: string): string { return `${this.profile.obsidian!.inboxPath.replace(/\/$/, "")}/${id}.md`; }
  private normalized(path: string): string {
    const normalized = path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    const parts = normalized.split("/");
    if (!normalized || parts.some((part) => !part || part === "." || part === ".." || part.includes("\0"))) {
      throw new CamError("OBSIDIAN_PATH_REJECTED", `Unsafe Obsidian vault path: ${path}`);
    }
    return normalized;
  }
  private vaultUrl(path: string, directory = false): string {
    const encoded = this.normalized(path).split("/").map(encodeURIComponent).join("/");
    return `${this.baseUrl}/vault/${encoded}${directory ? "/" : ""}`;
  }
  private async request(method: string, path: string, body?: string): Promise<Response> {
    const url = this.vaultUrl(path);
    const response = await obsidianFetch(url, { method, headers: { Authorization: `Bearer ${this.apiKey}`, ...(body ? { "Content-Type": "text/markdown" } : {}) }, body }, this.caCertificate);
    if (!response.ok && !(method === "DELETE" && response.status === 404)) throw new CamError("OBSIDIAN_ERROR", `Obsidian REST returned ${response.status}`);
    return response;
  }
  async apply(_operation: SpoolOperation, record: MemoryRecord): Promise<void> { await this.request("PUT", this.path(record.id), renderObsidianNote(record)); }
  async delete(_profile: string, id: string): Promise<void> { await this.request("DELETE", this.path(id)); }

  private async listMarkdown(root: string): Promise<string[]> {
    const files: string[] = [], queue: Array<{ path: string; depth: number }> = [{ path: this.normalized(root), depth: 0 }];
    const visited = new Set<string>();
    while (queue.length && files.length < 250) {
      const current = queue.shift()!;
      if (visited.has(current.path) || current.depth > 12) continue;
      visited.add(current.path);
      const response = await obsidianFetch(this.vaultUrl(current.path, true), { headers: { Authorization: `Bearer ${this.apiKey}` } }, this.caCertificate);
      if (response.status === 404) continue;
      if (!response.ok) throw new CamError("OBSIDIAN_ERROR", `Obsidian REST returned ${response.status} while listing an allowlisted directory`);
      const body = await response.json() as { files?: unknown };
      if (!Array.isArray(body.files)) throw new CamError("OBSIDIAN_ERROR", "Obsidian REST directory response did not contain a files array");
      for (const raw of body.files) {
        if (typeof raw !== "string" || raw.includes("\0")) continue;
        const directory = raw.endsWith("/");
        const entry = raw.replace(/^\/+|\/+$/g, "");
        if (!entry || entry.split("/").some((part) => !part || part === "." || part === "..")) continue;
        const child = this.normalized(`${current.path}/${entry}`);
        if (directory) queue.push({ path: child, depth: current.depth + 1 });
        else if (child.toLowerCase().endsWith(".md")) files.push(child);
        if (files.length >= 250) break;
      }
    }
    return files;
  }

  async recall(query: string, limit: number, detail: "brief" | "summary"): Promise<KnowledgeResult[]> {
    if (!this.profile.obsidian) return [];
    assertSafeText(query, "query");
    const terms = [...new Set(query.toLocaleLowerCase().match(/[\p{L}\p{N}_-]{2,}/gu) ?? [])].slice(0, 12);
    if (!terms.length) return [];
    const roots = this.profile.obsidian.readOnlyAllowlist.map((path) => this.normalized(path));
    const managedInbox = this.normalized(this.profile.obsidian.inboxPath);
    if (roots.some((root) => root === managedInbox || root.startsWith(`${managedInbox}/`))) {
      throw new CamError("INVALID_PROFILE", "Managed Inbox cannot be used as an Obsidian read-only knowledge source");
    }
    const paths = [...new Set((await Promise.all(roots.map((root) => this.listMarkdown(root)))).flat())];
    const results: KnowledgeResult[] = [];
    let totalBytes = 0;
    for (const path of paths) {
      if (totalBytes >= 4 * 1024 * 1024) break;
      const response = await obsidianFetch(this.vaultUrl(path), { headers: { Authorization: `Bearer ${this.apiKey}` } }, this.caCertificate);
      if (!response.ok) continue;
      const declared = Number(response.headers.get("content-length") ?? 0);
      if (declared > 512 * 1024) continue;
      const content = await response.text();
      const bytes = Buffer.byteLength(content);
      if (bytes > 512 * 1024 || totalBytes + bytes > 4 * 1024 * 1024) continue;
      totalBytes += bytes;
      const lower = content.toLocaleLowerCase();
      const matched = terms.filter((term) => lower.includes(term));
      if (!matched.length) continue;
      try { assertSafeText(content, `Obsidian knowledge note ${path}`); } catch { continue; }
      const first = Math.min(...matched.map((term) => lower.indexOf(term)).filter((index) => index >= 0));
      const width = detail === "brief" ? 240 : 700;
      const start = Math.max(0, first - Math.floor(width / 3));
      const excerpt = content.slice(start, start + width).trim();
      if (!excerpt) continue;
      results.push({ source: "obsidian", path, excerpt, score: Math.min(0.74, 0.4 + matched.length / Math.max(terms.length, 2) * 0.3) });
    }
    return results.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, Math.min(Math.max(limit, 1), 10));
  }
}

export async function publishOrSpool(publisher: KnowledgePublisher, spool: Spool, operation: SpoolOperation, record: MemoryRecord): Promise<boolean> {
  try { await publisher.apply(operation, record); spool.remove(record.profile, record.id, operation); return true; }
  catch { spool.put(record.profile, record.id, operation); return false; }
}

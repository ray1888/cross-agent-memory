import { Database } from "bun:sqlite";
import { chmodSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { CamError } from "../errors";
import { ensurePrivateDir } from "../runtime/fs";
import { hashToken, issueToken, tokenLooksValid } from "./tokens";

const usernameSchema = z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9._-]{2,31}$/);
const passwordSchema = z.string().min(12).max(256);
const slugSchema = z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);
const nameSchema = z.string().trim().min(1).max(80);
const idSchema = z.string().uuid();
const DEFAULT_PAT_DAYS = 180;
const DEFAULT_SESSION_HOURS = 24;

type UserRow = { id: string; username: string; password_hash: string; status: "active" | "disabled"; created_at: string };
type CredentialRow = { id: string; user_id: string; expires_at: string; revoked_at: string | null };
export type HubPrincipal = { userId: string; username: string };
export type SpaceBinding = { spaceId: string; userId: string; clientId: string; projectId: string; clientSlug: string; projectSlug: string };

function nowIso(now = new Date()): string { return now.toISOString(); }
function expiry(now: Date, millis: number): string { return new Date(now.getTime() + millis).toISOString(); }
function publicSpaceId(): string { return crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", ""); }

export class HubControlPlane {
  private db: Database;

  constructor(path: string) {
    ensurePrivateDir(dirname(path));
    this.db = new Database(path, { create: true, strict: true });
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('active','disabled')), created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS invites (
        id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, created_by TEXT REFERENCES users(id),
        expires_at TEXT NOT NULL, used_by TEXT UNIQUE REFERENCES users(id), used_at TEXT, revoked_at TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE, expires_at TEXT NOT NULL, revoked_at TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pats (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, expires_at TEXT NOT NULL,
        revoked_at TEXT, last_used_at TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS clients (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        slug TEXT NOT NULL, name TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(user_id, slug), UNIQUE(id, user_id)
      );
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        client_id TEXT NOT NULL, slug TEXT NOT NULL, name TEXT NOT NULL, created_at TEXT NOT NULL,
        FOREIGN KEY(client_id, user_id) REFERENCES clients(id, user_id) ON DELETE CASCADE,
        UNIQUE(client_id, slug), UNIQUE(id, user_id, client_id)
      );
      CREATE TABLE IF NOT EXISTS mcp_spaces (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        client_id TEXT NOT NULL, project_id TEXT NOT NULL, revoked_at TEXT, created_at TEXT NOT NULL,
        FOREIGN KEY(client_id, user_id) REFERENCES clients(id, user_id) ON DELETE CASCADE,
        FOREIGN KEY(project_id, user_id, client_id) REFERENCES projects(id, user_id, client_id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        action TEXT NOT NULL, target_type TEXT, target_id TEXT, result TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token_hash);
      CREATE INDEX IF NOT EXISTS idx_pats_token ON pats(token_hash);
      CREATE INDEX IF NOT EXISTS idx_spaces_owner ON mcp_spaces(user_id, id);
    `);
    const inviteColumns = this.db.query("PRAGMA table_info(invites)").all() as Array<{ name: string }>;
    if (!inviteColumns.some(({ name }) => name === "revoked_at")) this.db.exec("ALTER TABLE invites ADD COLUMN revoked_at TEXT");
    chmodSync(path, 0o600);
    for (const suffix of ["-wal", "-shm"]) { try { chmodSync(`${path}${suffix}`, 0o600); } catch {} }
  }

  private audit(action: string, result: string, userId?: string, targetType?: string, targetId?: string, at = nowIso()): void {
    this.db.query("INSERT INTO audit_events (user_id,action,target_type,target_id,result,created_at) VALUES (?,?,?,?,?,?)")
      .run(userId ?? null, action, targetType ?? null, targetId ?? null, result, at);
  }

  createInvite(options: { createdBy?: string; expiresInHours?: number } = {}, now = new Date()): { id: string; token: string; expiresAt: string } {
    const id = crypto.randomUUID(), token = issueToken("invite");
    const hours = Math.min(Math.max(options.expiresInHours ?? 72, 1), 24 * 30);
    const expiresAt = expiry(now, hours * 3600_000);
    if (options.createdBy) idSchema.parse(options.createdBy);
    this.db.query("INSERT INTO invites (id,token_hash,created_by,expires_at,created_at) VALUES (?,?,?,?,?)")
      .run(id, hashToken(token), options.createdBy ?? null, expiresAt, nowIso(now));
    this.audit("invite.create", "ok", options.createdBy, "invite", id, nowIso(now));
    return { id, token, expiresAt };
  }

  async register(input: { inviteToken: string; username: string; password: string }, now = new Date()): Promise<HubPrincipal> {
    if (!tokenLooksValid(input.inviteToken, "invite")) throw new CamError("INVITE_INVALID", "Invite is invalid");
    const username = usernameSchema.parse(input.username), password = passwordSchema.parse(input.password);
    const invite = this.db.query("SELECT id,expires_at,used_at,revoked_at FROM invites WHERE token_hash=?").get(hashToken(input.inviteToken)) as { id: string; expires_at: string; used_at: string | null; revoked_at: string | null } | null;
    if (!invite || invite.used_at || invite.revoked_at || Date.parse(invite.expires_at) <= now.getTime()) throw new CamError("INVITE_INVALID", "Invite is invalid or expired");
    const id = crypto.randomUUID(), passwordHash = await Bun.password.hash(password, { algorithm: "argon2id" });
    try {
      this.db.transaction(() => {
        this.db.query("INSERT INTO users (id,username,password_hash,status,created_at) VALUES (?,?,?,'active',?)").run(id, username, passwordHash, nowIso(now));
        const result = this.db.query("UPDATE invites SET used_by=?,used_at=? WHERE id=? AND used_at IS NULL AND revoked_at IS NULL").run(id, nowIso(now), invite.id);
        if (result.changes !== 1) throw new CamError("INVITE_INVALID", "Invite has already been used");
      })();
    } catch (error) {
      if (error instanceof CamError) throw error;
      throw new CamError("REGISTRATION_FAILED", "Username is unavailable");
    }
    this.audit("user.register", "ok", id, "user", id, nowIso(now));
    return { userId: id, username };
  }

  async login(usernameInput: string, password: string, now = new Date()): Promise<{ token: string; expiresAt: string; principal: HubPrincipal }> {
    const username = usernameSchema.safeParse(usernameInput).data;
    const row = username ? this.db.query("SELECT * FROM users WHERE username=?").get(username) as UserRow | null : null;
    const valid = !!row && row.status === "active" && await Bun.password.verify(password, row.password_hash);
    if (!valid || !row) throw new CamError("AUTH_INVALID", "Invalid username or password");
    const id = crypto.randomUUID(), token = issueToken("session"), expiresAt = expiry(now, DEFAULT_SESSION_HOURS * 3600_000);
    this.db.query("INSERT INTO sessions (id,user_id,token_hash,expires_at,created_at) VALUES (?,?,?,?,?)").run(id, row.id, hashToken(token), expiresAt, nowIso(now));
    this.audit("session.create", "ok", row.id, "session", id, nowIso(now));
    return { token, expiresAt, principal: { userId: row.id, username: row.username } };
  }

  authenticateSession(token: string, now = new Date()): HubPrincipal {
    return this.authenticateCredential("sessions", "session", token, now);
  }

  authenticatePat(token: string, now = new Date()): HubPrincipal {
    const principal = this.authenticateCredential("pats", "pat", token, now);
    this.db.query("UPDATE pats SET last_used_at=? WHERE token_hash=?").run(nowIso(now), hashToken(token));
    return principal;
  }

  private authenticateCredential(table: "sessions" | "pats", kind: "session" | "pat", token: string, now: Date): HubPrincipal {
    if (!tokenLooksValid(token, kind)) throw new CamError("AUTH_INVALID", "Credential is invalid");
    const row = this.db.query(`SELECT c.id,c.user_id,c.expires_at,c.revoked_at,u.username,u.status FROM ${table} c JOIN users u ON u.id=c.user_id WHERE c.token_hash=?`).get(hashToken(token)) as (CredentialRow & { username: string; status: string }) | null;
    if (!row || row.revoked_at || row.status !== "active" || Date.parse(row.expires_at) <= now.getTime()) throw new CamError("AUTH_INVALID", "Credential is invalid or expired");
    return { userId: row.user_id, username: row.username };
  }

  revokeSession(userId: string, token: string, now = new Date()): void {
    this.db.query("UPDATE sessions SET revoked_at=? WHERE user_id=? AND token_hash=? AND revoked_at IS NULL").run(nowIso(now), idSchema.parse(userId), hashToken(token));
  }

  createPat(userId: string, nameInput: string, options: { expiresInDays?: number } = {}, now = new Date()): { id: string; token: string; name: string; expiresAt: string } {
    const name = nameSchema.parse(nameInput), id = crypto.randomUUID(), token = issueToken("pat");
    const days = Math.min(Math.max(options.expiresInDays ?? DEFAULT_PAT_DAYS, 1), 365);
    const expiresAt = expiry(now, days * 86_400_000);
    this.db.query("INSERT INTO pats (id,user_id,name,token_hash,expires_at,created_at) VALUES (?,?,?,?,?,?)")
      .run(id, idSchema.parse(userId), name, hashToken(token), expiresAt, nowIso(now));
    this.audit("pat.create", "ok", userId, "pat", id, nowIso(now));
    return { id, token, name, expiresAt };
  }

  revokePat(userId: string, patId: string, now = new Date()): boolean {
    const result = this.db.query("UPDATE pats SET revoked_at=? WHERE id=? AND user_id=? AND revoked_at IS NULL").run(nowIso(now), idSchema.parse(patId), idSchema.parse(userId));
    this.audit("pat.revoke", result.changes === 1 ? "ok" : "not_found", userId, "pat", patId, nowIso(now));
    return result.changes === 1;
  }

  invalidateCredentialsAfterRestore(now = new Date()): { sessions: number; pats: number; unusedInvites: number } {
    const at = nowIso(now);
    const result = this.db.transaction(() => {
      const sessions = this.db.query("UPDATE sessions SET revoked_at=? WHERE revoked_at IS NULL").run(at).changes;
      const pats = this.db.query("UPDATE pats SET revoked_at=? WHERE revoked_at IS NULL").run(at).changes;
      const unusedInvites = this.db.query("UPDATE invites SET revoked_at=? WHERE used_at IS NULL AND revoked_at IS NULL").run(at).changes;
      this.audit("backup.restore.credentials.invalidate", "ok", undefined, "credentials", undefined, at);
      return { sessions, pats, unusedInvites };
    })();
    return result;
  }

  createClient(userId: string, input: { slug: string; name: string }, now = new Date()): { id: string; slug: string; name: string } {
    const id = crypto.randomUUID(), slug = slugSchema.parse(input.slug), name = nameSchema.parse(input.name);
    this.db.query("INSERT INTO clients (id,user_id,slug,name,created_at) VALUES (?,?,?,?,?)").run(id, idSchema.parse(userId), slug, name, nowIso(now));
    this.audit("client.create", "ok", userId, "client", id, nowIso(now));
    return { id, slug, name };
  }

  createProject(userId: string, clientId: string, input: { slug: string; name: string }, now = new Date()): { id: string; clientId: string; slug: string; name: string } {
    const id = crypto.randomUUID(), slug = slugSchema.parse(input.slug), name = nameSchema.parse(input.name);
    try { this.db.query("INSERT INTO projects (id,user_id,client_id,slug,name,created_at) VALUES (?,?,?,?,?,?)").run(id, idSchema.parse(userId), idSchema.parse(clientId), slug, name, nowIso(now)); }
    catch { throw new CamError("CLIENT_NOT_FOUND", "Client is not owned by this account"); }
    this.audit("project.create", "ok", userId, "project", id, nowIso(now));
    return { id, clientId, slug, name };
  }

  createSpace(userId: string, projectId: string, now = new Date()): SpaceBinding {
    const project = this.db.query("SELECT p.id,p.client_id,p.slug AS project_slug,c.slug AS client_slug FROM projects p JOIN clients c ON c.id=p.client_id AND c.user_id=p.user_id WHERE p.id=? AND p.user_id=?")
      .get(idSchema.parse(projectId), idSchema.parse(userId)) as { id: string; client_id: string; project_slug: string; client_slug: string } | null;
    if (!project) throw new CamError("PROJECT_NOT_FOUND", "Project is not owned by this account");
    const spaceId = publicSpaceId();
    this.db.query("INSERT INTO mcp_spaces (id,user_id,client_id,project_id,created_at) VALUES (?,?,?,?,?)").run(spaceId, userId, project.client_id, project.id, nowIso(now));
    this.audit("space.create", "ok", userId, "space", spaceId, nowIso(now));
    return { spaceId, userId, clientId: project.client_id, projectId: project.id, clientSlug: project.client_slug, projectSlug: project.project_slug };
  }

  resolveSpace(pat: string, spaceId: string, now = new Date()): SpaceBinding {
    const principal = this.authenticatePat(pat, now);
    return this.resolveSpaceForUser(principal.userId, spaceId);
  }

  resolveSpaceForUser(userId: string, spaceId: string): SpaceBinding {
    if (!/^[a-f0-9]{64}$/.test(spaceId)) throw new CamError("SPACE_NOT_FOUND", "Space is unavailable");
    const row = this.db.query("SELECT s.id,s.user_id,s.client_id,s.project_id,c.slug AS client_slug,p.slug AS project_slug FROM mcp_spaces s JOIN clients c ON c.id=s.client_id JOIN projects p ON p.id=s.project_id WHERE s.id=? AND s.user_id=? AND s.revoked_at IS NULL")
      .get(spaceId, idSchema.parse(userId)) as { id: string; user_id: string; client_id: string; project_id: string; client_slug: string; project_slug: string } | null;
    if (!row) throw new CamError("SPACE_NOT_FOUND", "Space is unavailable");
    return { spaceId: row.id, userId: row.user_id, clientId: row.client_id, projectId: row.project_id, clientSlug: row.client_slug, projectSlug: row.project_slug };
  }

  listAuditEvents(): Array<Record<string, string | number | null>> {
    return this.db.query("SELECT * FROM audit_events ORDER BY id").all() as Array<Record<string, string | number | null>>;
  }

  close(): void { this.db.close(); }
}

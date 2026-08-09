# Cross-Agent Memory Hub v1 design

Status: implementation target for `feat/multi-tenant-hub`.

## Goal

Run Cross-Agent Memory on one home server for 1–20 people. Each account owns a private shared-memory namespace plus isolated project namespaces. Codex, Cursor, and other MCP clients connect through one HTTP port without learning internal Vestige ports or filesystem paths.

The existing local CAM profile model remains supported. Hub code lives behind a separate entry point and control database so it can later move to its own repository without changing the memory engine.

## Identity and routing

- Registration is invite-only. A user signs in with username/password; passwords use Argon2id.
- Browser/control-plane operations use a short-lived session token.
- MCP data-plane operations use a named, revocable PAT. PATs expire after 180 days by default.
- Invite, session, and PAT plaintext values are returned once. Only SHA-256 digests are persisted.
- A PAT identifies the account. An opaque, random Space ID identifies one account-owned client/project pair.
- The MCP endpoint is `/mcp/v1/spaces/<opaque-space-id>`. Authentication succeeds only when the PAT owner also owns the Space.
- Space IDs, database IDs, paths, logs, and error messages never contain credentials.

```text
Bearer PAT ──> user ──┐
                      ├── ownership check ──> project namespace
opaque Space ID ──────┘                       + that user's shared namespace
```

## Namespace model

There is deliberately no client-global namespace.

| Scope | Identity | Read | Write |
| --- | --- | --- | --- |
| shared | user | every Space owned by the user | explicit `target: "shared"` |
| project | user + client + project | only that Space | default checkpoint target |

`memory_recall` searches project and user-shared memory and labels each result with its scope. `memory_get`, `memory_feedback`, and `memory_forget` can act only on IDs found in those two namespaces. Replacement memories stay in the namespace that owns the replaced ID. Hosted v1 does not expose `memory_promote`; instead, eligible checkpoints return `publish_recommended: true` without claiming promotion. A local `cam obsidian` projection uses the same client PAT to fetch exact IDs from the Space MCP endpoint and atomically writes managed Markdown into the user's Vault. The Hub never needs filesystem access to the laptop, and the projection does not require an Obsidian plugin, REST endpoint, MCP server, or official CLI.

## Control database

SQLite is the source of truth for identities and routing:

- `users`
- `invites`
- `sessions`
- `pats`
- `clients`
- `projects`
- `mcp_spaces`
- `audit_events`

Foreign keys and composite ownership constraints prevent a Space from joining resources belonging to different users. Audit events contain action, target identifiers, and outcome only—never password, token, memory body, or MCP request body.

## Runtime isolation

Each memory namespace owns a physical Vestige data directory, registry database, and retry spool below a server-controlled root. Directory names are derived from validated database UUIDs, not request paths. Vestige listens only on loopback and receives a dynamically allocated internal port.

The namespace manager serializes startup per namespace, limits the process to 32 active namespaces, releases idle namespaces after 20 minutes, and reconstructs state from disk after restart. Space IDs are looked up in SQLite; they are never interpolated into a filesystem path.

## API surface

Control-plane JSON API:

- `POST /api/v1/register`
- `POST /api/v1/login`
- `POST /api/v1/logout`
- CRUD-like endpoints for PATs, clients, projects, and Spaces
- `GET /api/v1/onboarding/<space-id>` returns copyable Codex/Cursor configuration snippets

Administrative invite creation is a CLI/bootstrap operation, not available to PATs. The dashboard offers copyable snippets and never overwrites client prompt files.

MCP data plane exposes recall, get, checkpoint, feedback, forget, and status. Checkpoint accepts `target: "project" | "shared"`, defaulting to project.

## Deployment and acceptance

The Hub has a separate Docker entry point and persistent `/data` volume. A laptop may connect directly over HTTP when the Hub port is bound only to a trusted private LAN interface. TLS at a trusted reverse proxy (or a private overlay network) is required before crossing an untrusted network. Binding a non-loopback address without an explicit public-base configuration is rejected.

Acceptance covers cross-user and cross-client isolation, invalid/expired/revoked credentials, Space ownership, traversal-resistant IDs/paths, concurrent namespace startup, idle eviction, restart persistence, secret-free logs, real Codex/Cursor MCP connections, copy-only legacy import, and the existing 14-day non-confidential pilot. Confidential mode, FileVault, and Time Machine are outside Hub v1.

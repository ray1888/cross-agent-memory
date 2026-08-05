import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadProfile, modelCacheRoot, profileDir, runtimeRoot, type Profile } from "../config";
import { readSecret } from "../runtime/keychain";
import { Registry } from "../runtime/registry";
import { commandResult, confidentialReadiness, initializeRuntime, listeningAddresses, runtimePermissionProblems } from "../runtime/system";
import { backupAttestation } from "./backup";
import { portOpen } from "../vestige/manager";
import { VestigeClient } from "../vestige/client";
import { normalizeLoopbackRestUrl, probeObsidianRest } from "../obsidian/publisher";

export type Check = { name: string; status: "pass" | "warn" | "block"; detail: string };
export type DoctorReport = { suitable_for: "non-confidential-pilot" | "confidential" | "blocked"; checks: Check[] };

function profilesOnDisk(): string[] {
  try { return readdirSync(profileDir).filter((name) => name.endsWith(".json")).map((name) => join(profileDir, name)); }
  catch { return []; }
}

function version(checks: Check[], name: string, command: string, expected?: RegExp): void {
  const found = commandResult(command);
  checks.push({ name, status: !found.available ? "warn" : expected && !expected.test(found.version ?? "") ? "block" : "pass", detail: found.available ? found.version ?? "available" : "not found" });
}

export async function doctor(profileRefs: string[] = []): Promise<DoctorReport> {
  initializeRuntime();
  const checks: Check[] = [];
  checks.push({ name: "architecture", status: process.platform === "darwin" && process.arch === "arm64" ? "pass" : "block", detail: `${process.platform}/${process.arch}; v1 requires Apple Silicon` });
  version(checks, "bun", "bun", /^1\.(?:[3-9]|[1-9]\d)\./);
  const vestigeLauncher = resolve(import.meta.dir, "../../node_modules/.bin/vestige-mcp");
  const vestigeBinary = resolve(import.meta.dir, "../../node_modules/vestige-mcp-server/bin/vestige-mcp");
  version(checks, "vestige", vestigeLauncher, /2\.3\.0/);
  const binaryFormat = commandResult("file", [vestigeBinary]);
  checks.push({
    name: "vestige-binary",
    status: binaryFormat.available && /Mach-O 64-bit executable arm64/i.test(binaryFormat.version ?? "") ? "pass" : "block",
    detail: binaryFormat.available ? `${binaryFormat.version}; pinned package vestige-mcp-server@2.3.0` : `official ARM64 binary missing or unreadable: ${vestigeBinary}`,
  });
  version(checks, "codex", "codex"); version(checks, "cursor", "cursor");
  const obsidian = commandResult("obsidian");
  const obsidianReady = obsidian.available && !/not enabled/i.test(obsidian.version ?? "");
  checks.push({ name: "obsidian", status: obsidianReady ? "pass" : "warn", detail: obsidianReady ? obsidian.version ?? "available" : obsidian.version ?? "CLI not found or not enabled" });
  const readiness = confidentialReadiness(), fv = readiness.filevault, tm = readiness.backup;
  checks.push({ name: "filevault", status: fv ? "pass" : "warn", detail: fv ? "enabled" : "disabled; confidential project profiles are blocked" });
  checks.push({ name: "backup", status: tm ? "pass" : "warn", detail: tm ? "Time Machine destination configured" : "no Time Machine destination detected" });
  const attestation = backupAttestation();
  checks.push({ name: "restore-drill", status: attestation.valid ? "pass" : "warn", detail: attestation.detail });
  const permissionProblems = runtimePermissionProblems();
  checks.push({ name: "runtime-permissions", status: permissionProblems.length ? "block" : "pass", detail: permissionProblems.length ? permissionProblems.slice(0, 5).map((problem) => `${problem.path}: ${problem.actual}, expected ${problem.expected}`).join("; ") : "all runtime directories are 700 and regular files are 600" });
  const cachePermissionProblems = runtimePermissionProblems(modelCacheRoot, true);
  checks.push({ name: "model-cache", status: cachePermissionProblems.length ? "block" : "pass", detail: cachePermissionProblems.length ? cachePermissionProblems.slice(0, 5).map((problem) => `${problem.path}: ${problem.actual}, expected ${problem.expected}`).join("; ") : `private model cache configured at ${modelCacheRoot}` });

  const refs = profileRefs.length ? profileRefs : profilesOnDisk();
  if (!refs.length) checks.push({ name: "profiles", status: "warn", detail: "no profiles configured" });
  for (const ref of refs) {
    let profile: Profile;
    try { profile = await loadProfile(ref); }
    catch (error) { checks.push({ name: `profile:${ref}`, status: "block", detail: error instanceof Error ? error.message : String(error) }); continue; }
    const confidentialBlocked = profile.type === "project" && profile.confidential && !readiness.ready;
    checks.push({ name: `profile:${profile.id}`, status: confidentialBlocked ? "block" : "pass", detail: confidentialBlocked ? `confidential profile blocked: ${readiness.missing.join("; ")}` : `${profile.type}, ${profile.confidential ? "confidential" : "non-confidential"}` });
    if (profile.obsidian) {
      const restUrl = process.env.CAM_OBSIDIAN_REST_URL, account = process.env.CAM_OBSIDIAN_KEYCHAIN_ACCOUNT;
      let key: string | undefined;
      try { if (account) key = readSecret(account); } catch {}
      if (!restUrl || !account || !key) {
        checks.push({ name: `obsidian-rest:${profile.id}`, status: "block", detail: "configured Obsidian publishing requires CAM_OBSIDIAN_REST_URL and a Keychain-backed CAM_OBSIDIAN_KEYCHAIN_ACCOUNT" });
      } else {
        try {
          const normalized = normalizeLoopbackRestUrl(restUrl);
          try {
            const caPath = process.env.CAM_OBSIDIAN_CA_CERT_PATH;
            const caCertificate = caPath ? readFileSync(caPath, "utf8") : undefined;
            const auth = await probeObsidianRest(normalized, key, caCertificate);
            checks.push({ name: `obsidian-rest:${profile.id}`, status: auth.goodAuth && auth.badRejected ? "pass" : "block", detail: auth.goodAuth && auth.badRejected ? `loopback REST endpoint authenticated via Keychain account ${account}; invalid token rejected` : `configured token ${auth.goodAuth ? "accepted" : "rejected"}; invalid token ${auth.badRejected ? "rejected" : "accepted"}` });
          } catch (error) {
            checks.push({ name: `obsidian-rest:${profile.id}`, status: "warn", detail: `loopback endpoint ${normalized} is offline: ${error instanceof Error ? error.message : String(error)}; Vestige remains available and publication will spool` });
          }
        } catch (error) {
          checks.push({ name: `obsidian-rest:${profile.id}`, status: "block", detail: error instanceof Error ? error.message : String(error) });
        }
      }
    }
    for (const [domain, endpoint] of [[profile.id, profile.vestige], ...(profile.sharedVestige ? [["shared", profile.sharedVestige] as const] : [])] as const) {
      let token: string | undefined; try { token = readSecret(endpoint.tokenKeychainAccount); } catch {}
      const tokenReady = (token?.length ?? 0) >= 24;
      checks.push({ name: `keychain:${domain}`, status: tokenReady ? "pass" : "block", detail: tokenReady ? `secret available from Keychain account ${endpoint.tokenKeychainAccount}` : `missing/short Keychain secret for ${endpoint.tokenKeychainAccount}` });
      const listening = await portOpen(endpoint.port);
      if (!listening) {
        checks.push({ name: `service:${domain}`, status: "warn", detail: `loopback port ${endpoint.port} is stopped (lazy start is available)` });
      } else {
        const listener = listeningAddresses(endpoint.port);
        checks.push({ name: `bind:${domain}`, status: listener.available && listener.loopbackOnly ? "pass" : "block", detail: listener.available ? listener.detail : `cannot prove listener bind: ${listener.detail}` });
        if (tokenReady) {
          const good = new VestigeClient(endpoint.port, token!);
          let goodAuth = false;
          try { await good.status(); goodAuth = true; } catch {}
          finally { await good.close().catch(() => undefined); }
          const bad = new VestigeClient(endpoint.port, "cam-doctor-invalid-token");
          let badRejected = false;
          try { await bad.status(); } catch { badRejected = true; }
          finally { await bad.close().catch(() => undefined); }
          checks.push({ name: `auth:${domain}`, status: goodAuth && badRejected ? "pass" : "block", detail: goodAuth && badRejected ? "configured token accepted and invalid token rejected" : `configured token ${goodAuth ? "accepted" : "rejected"}; invalid token ${badRejected ? "rejected" : "accepted"}` });
        }
      }

      const databasePath = domain === "shared"
        ? join(runtimeRoot, "domains", "shared", "cam-metadata.sqlite")
        : join(runtimeRoot, "domains", "projects", domain, "cam-metadata.sqlite");
      if (!existsSync(databasePath)) {
        checks.push({ name: `sqlite:${domain}`, status: "warn", detail: "metadata registry not created yet" });
      } else {
        try {
          const registry = new Registry(databasePath), integrity = registry.integrityCheck();
          registry.close();
          checks.push({ name: `sqlite:${domain}`, status: integrity.ok ? "pass" : "block", detail: integrity.detail });
        } catch (error) {
          checks.push({ name: `sqlite:${domain}`, status: "block", detail: error instanceof Error ? error.message : String(error) });
        }
      }
    }
  }
  const blocked = checks.some((check) => check.status === "block");
  return { suitable_for: blocked ? "blocked" : readiness.ready ? "confidential" : "non-confidential-pilot", checks };
}

export function printDoctor(report: DoctorReport): string {
  const icon = { pass: "PASS", warn: "WARN", block: "BLOCK" } as const;
  return [`Suitability: ${report.suitable_for}`, ...report.checks.map((check) => `${icon[check.status].padEnd(5)} ${check.name}: ${check.detail}`)].join("\n");
}

import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { CamError } from "../errors";
import { ensurePrivateDir } from "../runtime/fs";
import type { BackupCatalogEntry } from "./types";

type ProcessResult = { code: number; stdout: string; stderr: string };

function executable(name: string): string | undefined {
  for (const directory of (process.env.PATH ?? "").split(":").filter(Boolean)) {
    const path = join(directory, name);
    if (existsSync(path)) return path;
  }
  return undefined;
}

async function run(args: string[]): Promise<ProcessResult> {
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe", env: process.env });
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code, stdout, stderr };
}

async function requireSuccess(args: string[], errorCode: string): Promise<string> {
  const result = await run(args);
  if (result.code !== 0) throw new CamError(errorCode, `${basename(args[0] ?? "command")} failed (${result.code}): ${result.stderr.trim().slice(0, 600)}`);
  return result.stdout;
}

function parseJson(value: string, code: string): unknown {
  try { return JSON.parse(value); }
  catch (cause) { throw new CamError(code, "Command returned invalid JSON", { cause }); }
}

function md5(path: string): string { return createHash("md5").update(readFileSync(path)).digest("hex"); }

function remoteSegment(value: string): string {
  if (!/^[a-zA-Z0-9._-]+$/.test(value)) throw new CamError("BACKUP_INSTANCE_INVALID", "Backup instance ID may contain only letters, digits, dot, underscore and hyphen");
  return value;
}

export type BackupDoctorReport = {
  ready: boolean;
  checks: Array<{ name: string; status: "pass" | "fail"; detail: string }>;
};

export async function backupDoctor(options: { requireCloud?: boolean } = {}): Promise<BackupDoctorReport> {
  const age = executable("age"), bdpan = executable("bdpan");
  const checks: BackupDoctorReport["checks"] = [
    { name: "tar", status: existsSync("/usr/bin/tar") ? "pass" : "fail", detail: existsSync("/usr/bin/tar") ? "/usr/bin/tar" : "tar is unavailable" },
    { name: "vestige", status: existsSync(resolve(import.meta.dir, "../../node_modules/.bin/vestige")) ? "pass" : "fail", detail: "Vestige CLI for portable snapshots and logical exports" },
  ];
  if (options.requireCloud) {
    checks.push({ name: "age", status: age ? "pass" : "fail", detail: age ?? "install age explicitly before encrypted cloud backups" });
    if (!bdpan) checks.push({ name: "bdpan", status: "fail", detail: "install and log in to bdpan explicitly" });
    else {
      const whoami = await run([bdpan, "whoami", "--json"]);
      checks.push({ name: "bdpan", status: whoami.code === 0 ? "pass" : "fail", detail: whoami.code === 0 ? "authenticated (identity intentionally omitted)" : "bdpan is installed but not authenticated" });
    }
  }
  return { ready: checks.every((check) => check.status === "pass"), checks };
}

export async function encryptForCloud(artifact: string, recipient: string, outputRoot?: string): Promise<string> {
  const age = executable("age");
  if (!age) throw new CamError("AGE_MISSING", "age is required for cloud backups; install it explicitly and retry");
  if (!recipient.trim()) throw new CamError("AGE_RECIPIENT_REQUIRED", "An age public recipient is required; private keys must not be placed on the backup host");
  const root = resolve(outputRoot ?? join(dirname(artifact), "cloud")); ensurePrivateDir(root);
  const output = join(root, `${basename(artifact)}.age`), temporary = `${output}.partial`;
  rmSync(temporary, { force: true });
  await requireSuccess([age, "-r", recipient, "-o", temporary, resolve(artifact)], "AGE_ENCRYPT_FAILED");
  renameSync(temporary, output);
  return output;
}

type BdpanFile = {
  server_filename?: string;
  Name?: string;
  size?: number;
  Size?: number;
  isdir?: number;
  IsDir?: boolean;
  md5?: string;
  Md5?: string;
};

export async function uploadBaidu(entry: BackupCatalogEntry, encryptedArtifact: string): Promise<{ remotePath: string; md5: string }> {
  const bdpan = executable("bdpan");
  if (!bdpan) throw new CamError("BDPAN_MISSING", "bdpan is required; install and authenticate it explicitly before upload");
  await requireSuccess([bdpan, "whoami", "--json"], "BDPAN_AUTH_REQUIRED");
  const instance = remoteSegment(entry.instance_id), remoteDir = `cross-agent-memory/${instance}`;
  const mkdirResult = await run([bdpan, "mkdir", remoteDir, "--json"]);
  if (mkdirResult.code !== 0 && !/exist|already|已存在/i.test(mkdirResult.stderr + mkdirResult.stdout)) {
    throw new CamError("BDPAN_MKDIR_FAILED", `Cannot create /apps/bdpan/${remoteDir}: ${mkdirResult.stderr.trim().slice(0, 500)}`);
  }
  const name = basename(encryptedArtifact), remoteFile = `${remoteDir}/${name}`;
  await requireSuccess([bdpan, "upload", resolve(encryptedArtifact), remoteFile, "--json"], "BDPAN_UPLOAD_FAILED");
  const listing = parseJson(await requireSuccess([bdpan, "ls", remoteDir, "--json"], "BDPAN_VERIFY_FAILED"), "BDPAN_JSON_INVALID");
  if (!Array.isArray(listing)) throw new CamError("BDPAN_JSON_INVALID", "bdpan ls did not return a file array");
  const remote = (listing as BdpanFile[]).find((file) => (file.server_filename ?? file.Name) === name && !(file.isdir ?? file.IsDir));
  const localSize = statSync(encryptedArtifact).size, localMd5 = md5(encryptedArtifact);
  if (!remote || Number(remote.size ?? remote.Size) !== localSize || String(remote.md5 ?? remote.Md5 ?? "").toLowerCase() !== localMd5) {
    throw new CamError("BDPAN_UPLOAD_UNVERIFIED", `Uploaded object did not match local size and MD5: /apps/bdpan/${remoteDir}/${name}`);
  }
  return { remotePath: `/apps/bdpan/${remoteFile}`, md5: localMd5 };
}

export async function deleteVerifiedBaidu(remotePath: string, confirmed: boolean): Promise<void> {
  if (!confirmed) throw new CamError("CONFIRM_REQUIRED", "Remote backup deletion requires explicit confirmation");
  const prefix = "/apps/bdpan/cross-agent-memory/";
  if (!remotePath.startsWith(prefix) || remotePath.endsWith(".partial")) throw new CamError("BDPAN_DELETE_REFUSED", "Only known completed CAM backup objects may be deleted");
  const bdpan = executable("bdpan");
  if (!bdpan) throw new CamError("BDPAN_MISSING", "bdpan is required for remote deletion");
  await requireSuccess([bdpan, "rm", remotePath.slice("/apps/bdpan/".length), "--json"], "BDPAN_DELETE_FAILED");
}

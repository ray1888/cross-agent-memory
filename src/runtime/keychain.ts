import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CamError } from "../errors";
import { writePrivateFile } from "./fs";

export const KEYCHAIN_SERVICE = "CrossAgentMemory";

export function secretFilePath(account: string, secretDir = process.env.CAM_SECRET_DIR): string | undefined {
  if (!secretDir) return undefined;
  return join(secretDir, encodeURIComponent(account));
}

export function readSecret(account: string): string {
  const path = secretFilePath(account);
  if (path) {
    let secret: string;
    try { secret = readFileSync(path, "utf8").trim(); }
    catch (cause) { throw new CamError("KEYCHAIN_SECRET_MISSING", `Missing secret file for account ${account}`, { cause }); }
    if (!secret) throw new CamError("KEYCHAIN_SECRET_MISSING", `Secret file is empty for account ${account}`);
    return secret;
  }
  if (process.platform !== "darwin") throw new CamError("KEYCHAIN_UNAVAILABLE", "macOS Keychain is unavailable; set CAM_SECRET_DIR to a private secret-file directory");
  const result = Bun.spawnSync(["security", "find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w"], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new CamError("KEYCHAIN_SECRET_MISSING", `Missing Keychain secret for account ${account}`);
  return result.stdout.toString().trim();
}

export function writeSecret(account: string, secret: string): void {
  const path = secretFilePath(account);
  if (path) {
    writePrivateFile(path, `${secret.trim()}\n`);
    return;
  }
  if (process.platform !== "darwin") throw new CamError("KEYCHAIN_UNAVAILABLE", "macOS Keychain is unavailable; set CAM_SECRET_DIR to a private secret-file directory");
  const result = Bun.spawnSync(["security", "add-generic-password", "-U", "-s", KEYCHAIN_SERVICE, "-a", account, "-w", secret], { stdout: "ignore", stderr: "pipe" });
  if (result.exitCode !== 0) throw new CamError("KEYCHAIN_WRITE_FAILED", `Unable to save Keychain secret for account ${account}`);
}

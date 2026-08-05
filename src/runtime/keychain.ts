import { CamError } from "../errors";

export const KEYCHAIN_SERVICE = "CrossAgentMemory";

export function readSecret(account: string): string {
  const result = Bun.spawnSync(["security", "find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w"], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new CamError("KEYCHAIN_SECRET_MISSING", `Missing Keychain secret for account ${account}`);
  return result.stdout.toString().trim();
}

export function writeSecret(account: string, secret: string): void {
  const result = Bun.spawnSync(["security", "add-generic-password", "-U", "-s", KEYCHAIN_SERVICE, "-a", account, "-w", secret], { stdout: "ignore", stderr: "pipe" });
  if (result.exitCode !== 0) throw new CamError("KEYCHAIN_WRITE_FAILED", `Unable to save Keychain secret for account ${account}`);
}

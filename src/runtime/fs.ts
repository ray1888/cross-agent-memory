import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function ensurePrivateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

export function writePrivateFile(path: string, data: string): void {
  ensurePrivateDir(dirname(path));
  writeFileSync(path, data, { mode: 0o600 });
  chmodSync(path, 0o600);
}

export function appendPrivateFile(path: string, data: string): void {
  ensurePrivateDir(dirname(path));
  appendFileSync(path, data, { mode: 0o600 });
  chmodSync(path, 0o600);
}

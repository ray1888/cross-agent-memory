import { appendFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { runtimeRoot } from "../config";
import { ensurePrivateDir } from "./fs";

export type AuditEvent = {
  profile: string;
  operation: string;
  result: "ok" | "error" | "partial";
  memory_id?: string;
  count?: number;
  duration_ms?: number;
  code?: string;
};

export function audit(event: AuditEvent, root = runtimeRoot): void {
  const logDir = join(root, "logs");
  ensurePrivateDir(logDir);
  const line = JSON.stringify({ time: new Date().toISOString(), ...event }) + "\n";
  const path = join(logDir, "audit.jsonl");
  appendFileSync(path, line, { mode: 0o600 });
  chmodSync(path, 0o600);
}

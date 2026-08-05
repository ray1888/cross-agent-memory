import { resolve } from "node:path";
import { appendFileSync, closeSync, openSync } from "node:fs";
import { readSecret } from "../runtime/keychain";

type RunnerConfig = {
  binary: string;
  dataDir: string;
  port: number;
  logPath: string;
  tokenKeychainAccount: string;
  modelCachePath: string;
};

// launchd itself does not impose a private umask. Set it before opening logs or
// starting Vestige so model-cache artifacts created after the initial repair
// remain owner-only as well.
process.umask(0o077);

const raw = process.argv[2];
if (!raw) throw new Error("Vestige runner configuration is required");
const config = JSON.parse(raw) as RunnerConfig;

if (!config.binary || !config.dataDir || !config.logPath || !config.tokenKeychainAccount || !config.modelCachePath || !Number.isInteger(config.port)) {
  throw new Error("Vestige runner configuration is invalid");
}

const log = openSync(resolve(config.logPath), "a", 0o600);
const token = readSecret(config.tokenKeychainAccount);

const child = Bun.spawn([
  resolve(config.binary),
  "--data-dir",
  resolve(config.dataDir),
  "--http-port",
  String(config.port),
], {
  env: {
    ...process.env,
    FASTEMBED_CACHE_PATH: resolve(config.modelCachePath),
    VESTIGE_AUTH_TOKEN: token,
    VESTIGE_HTTP_ENABLED: "true",
    VESTIGE_HTTP_BIND: "127.0.0.1",
    VESTIGE_DASHBOARD_ENABLED: "false",
    VESTIGE_TRACE: "0",
    RUST_LOG: "warn",
  },
  // Vestige serves stdio and HTTP together. Keeping this pipe open prevents its
  // stdio transport from treating a detached service as EOF and shutting down.
  stdin: "pipe",
  stdout: "ignore",
  stderr: log,
});

// Retain the writer for the lifetime of the child. Vestige serves MCP stdio and
// HTTP together, and treats a closed stdin as a request to shut down.
const vestigeStdin = child.stdin;

let stopping = false;
function stop(signal: "SIGINT" | "SIGTERM"): void {
  if (stopping) return;
  stopping = true;
  try { child.kill(signal); } catch {}
}

process.on("SIGINT", () => stop("SIGINT"));
process.on("SIGTERM", () => stop("SIGTERM"));

const exitCode = await child.exited;
void vestigeStdin;
closeSync(log);
appendFileSync(resolve(config.logPath), `${new Date().toISOString()} runner observed Vestige exit ${exitCode}\n`, { mode: 0o600 });
process.exit(exitCode);

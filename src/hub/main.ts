#!/usr/bin/env bun
import { loadHubConfig } from "./config";
import { startHub } from "./http";

try {
  const hub = await startHub(loadHubConfig());
  process.stdout.write(JSON.stringify({ event: "hub_ready", host: hub.hostname, port: hub.port }) + "\n");
  let stopping = false;
  const stop = async (signal: string) => { if (stopping) return; stopping = true; process.stdout.write(JSON.stringify({ event: "hub_stopping", signal }) + "\n"); await hub.stop(); process.exit(0); };
  process.once("SIGTERM", () => void stop("SIGTERM"));
  process.once("SIGINT", () => void stop("SIGINT"));
  await new Promise(() => {});
} catch (error) {
  process.stderr.write(`cam-hub: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}

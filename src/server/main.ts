#!/usr/bin/env bun
import { loadServerConfig } from "./config";
import { startHttpMemoryServer } from "./http";

const configPath = process.env.CAM_SERVER_CONFIG ?? "/data/server.json";

try {
  const service = await startHttpMemoryServer(await loadServerConfig(configPath));
  process.stdout.write(JSON.stringify({ event: "ready", host: service.hostname, port: service.port }) + "\n");
  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    process.stdout.write(JSON.stringify({ event: "stopping", signal }) + "\n");
    await service.stop();
    process.exit(0);
  };
  process.once("SIGTERM", () => void stop("SIGTERM"));
  process.once("SIGINT", () => void stop("SIGINT"));
  await new Promise(() => {});
} catch (error) {
  process.stderr.write(`cam-server: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}

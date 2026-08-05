#!/usr/bin/env bun
import { Command } from "commander";
import { loadProfile } from "../config";
import { acquireVestigeReference, releaseVestigeReference } from "../vestige/manager";
import { createMemoryService } from "./bootstrap";
import { runStdioServer } from "./server";

const program = new Command().name("cam-gateway").requiredOption("--profile <id-or-path>").option("--source-agent <name>", "calling agent identity", "unknown").option("--cwd <path>", "client project root", process.cwd());
program.parse();
const options = program.opts<{ profile: string; sourceAgent: string; cwd: string }>();
try {
  const profile = await loadProfile(options.profile);
  if (profile.type === "project") acquireVestigeReference(profile.id);
  try { await runStdioServer(await createMemoryService(profile, options.sourceAgent, options.cwd)); }
  finally { if (profile.type === "project") releaseVestigeReference(profile.id); }
} catch (error) {
  process.stderr.write(`cam-gateway: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}

#!/usr/bin/env bun
import { Command } from "commander";
import { HubControlPlane } from "./control-plane";
import { loadHubConfig } from "./config";

const program = new Command().name("cam-hub-admin");
program.command("invite").option("--hours <hours>", "validity in hours", "72").action((options) => {
  const control = new HubControlPlane(loadHubConfig().database);
  try { process.stdout.write(JSON.stringify(control.createInvite({ expiresInHours: Number(options.hours) })) + "\n"); }
  finally { control.close(); }
});
await program.parseAsync(process.argv);

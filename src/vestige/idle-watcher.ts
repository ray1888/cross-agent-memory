#!/usr/bin/env bun
import { activeVestigeReferences, stopVestigeService, vestigeLastActivity, type ManagedService } from "./manager";
import { shouldStopIdleProject } from "./idle-policy";
const raw = process.argv[2];
if (!raw) process.exit(2);

const service = JSON.parse(raw) as ManagedService;
if (service.name === "shared") process.exit(0);

while (true) {
  await Bun.sleep(30_000);
  const last = vestigeLastActivity(service.name);
  if (shouldStopIdleProject({ serviceName: service.name, references: activeVestigeReferences(service.name), lastActivity: last })) {
    await stopVestigeService(service);
    process.exit(0);
  }
}

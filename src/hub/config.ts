import { resolve } from "node:path";
import { z } from "zod";
import { CamError } from "../errors";

const schema = z.object({
  host: z.string().min(1),
  port: z.coerce.number().int().min(1024).max(65535),
  publicUrl: z.string().url(),
  dataRoot: z.string().min(1),
}).strict();

export type HubConfig = z.infer<typeof schema> & {
  database: string;
  runtimeRoot: string;
  backup?: { enabled: boolean; root: string; instanceId?: string };
};

export function loadHubConfig(env: Record<string, string | undefined> = process.env): HubConfig {
  const dataRoot = resolve(env.CAM_HUB_DATA_ROOT ?? "/data");
  const host = env.CAM_HUB_HOST ?? "127.0.0.1";
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && !env.CAM_HUB_PUBLIC_URL) {
    throw new CamError("HUB_PUBLIC_URL_REQUIRED", "CAM_HUB_PUBLIC_URL is required when the Hub listens beyond loopback");
  }
  const parsed = schema.parse({
    host,
    port: env.CAM_HUB_PORT ?? "8787",
    publicUrl: env.CAM_HUB_PUBLIC_URL ?? "http://127.0.0.1:8787",
    dataRoot,
  });
  const enabled = ["1", "true"].includes((env.CAM_HUB_BACKUP_ENABLED ?? "").toLowerCase());
  return {
    ...parsed,
    publicUrl: parsed.publicUrl.replace(/\/$/, ""),
    database: resolve(dataRoot, "hub.sqlite"),
    runtimeRoot: resolve(dataRoot, "runtime"),
    backup: {
      enabled,
      root: resolve(env.CAM_HUB_BACKUP_ROOT ?? resolve(dataRoot, "backups")),
      ...(env.CAM_HUB_BACKUP_INSTANCE_ID ? { instanceId: env.CAM_HUB_BACKUP_INSTANCE_ID } : {}),
    },
  };
}

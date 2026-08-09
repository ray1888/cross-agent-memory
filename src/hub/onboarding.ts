import type { SpaceBinding } from "./control-plane";

function patEnvironmentVariable(clientSlug: string): string {
  return `CAM_HUB_PAT_${clientSlug.toUpperCase().replaceAll("-", "_")}`;
}

export function onboarding(publicUrl: string, binding: Pick<SpaceBinding, "spaceId" | "clientSlug">): { endpoint: string; patEnvironmentVariable: string; codexToml: string; cursorJson: object; rules: string } {
  const { spaceId, clientSlug } = binding;
  const endpoint = `${publicUrl}/mcp/v1/spaces/${spaceId}`;
  const environmentVariable = patEnvironmentVariable(clientSlug);
  return {
    endpoint,
    patEnvironmentVariable: environmentVariable,
    codexToml: `[mcp_servers.cross-agent-memory]\nurl = "${endpoint}"\nbearer_token_env_var = "${environmentVariable}"`,
    cursorJson: { mcpServers: { "cross-agent-memory": { type: "http", url: endpoint, headers: { Authorization: `Bearer \${env:${environmentVariable}}` } } } },
    rules: "At the start of substantive work, call memory_recall. Save only durable, non-secret conclusions with memory_checkpoint; choose target=shared only for user-wide preferences.",
  };
}

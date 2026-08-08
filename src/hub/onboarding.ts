export function onboarding(publicUrl: string, spaceId: string): { endpoint: string; codexToml: string; cursorJson: object; rules: string } {
  const endpoint = `${publicUrl}/mcp/v1/spaces/${spaceId}`;
  return {
    endpoint,
    codexToml: `[mcp_servers.cross-agent-memory]\nurl = "${endpoint}"\nbearer_token_env_var = "CAM_HUB_PAT"`,
    cursorJson: { mcpServers: { "cross-agent-memory": { url: endpoint, headers: { Authorization: "Bearer ${env:CAM_HUB_PAT}" } } } },
    rules: "At the start of substantive work, call memory_recall. Save only durable, non-secret conclusions with memory_checkpoint; choose target=shared only for user-wide preferences.",
  };
}

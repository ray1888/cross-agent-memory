export const PROJECT_IDLE_TIMEOUT_MS = 20 * 60 * 1000;

export function shouldStopIdleProject(input: {
  serviceName: string;
  references: number;
  lastActivity?: number;
  now?: number;
}): boolean {
  if (input.serviceName === "shared" || input.references !== 0 || input.lastActivity === undefined) return false;
  return (input.now ?? Date.now()) - input.lastActivity >= PROJECT_IDLE_TIMEOUT_MS;
}

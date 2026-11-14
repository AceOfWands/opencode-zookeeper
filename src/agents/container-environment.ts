import type { IdentityEnvironment } from "../identity/environment.js";

export const AGENT_HOME = "/home/agent";

export function createContainerEnvironment(
  serverPassword: string,
  identityEnvironment: IdentityEnvironment = {}
): Record<string, string> {
  return {
    ...identityEnvironment,
    HOME: AGENT_HOME,
    XDG_CACHE_HOME: `${AGENT_HOME}/.cache`,
    TINI_SUBREAPER: "1",
    OPENCODE_SERVER_PASSWORD: serverPassword
  };
}

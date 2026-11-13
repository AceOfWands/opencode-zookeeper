import type { IdentityEnvironment } from "../identity/environment.js";

export function createContainerEnvironment(
  serverPassword: string,
  identityEnvironment: IdentityEnvironment = {}
): Record<string, string> {
  return {
    ...identityEnvironment,
    HOME: "/home/opencode",
    OPENCODE_SERVER_PASSWORD: serverPassword
  };
}

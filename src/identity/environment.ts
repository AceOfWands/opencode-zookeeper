import { z } from "zod";

const secretUriPattern = /^secret:\/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
export const reservedAgentEnvironmentKeys = [
  "HOME",
  "XDG_CACHE_HOME",
  "TINI_SUBREAPER",
  "OPENCODE_SERVER_PASSWORD"
] as const;

export function secretIdFromUri(value: string): string | undefined {
  return secretUriPattern.exec(value)?.[1];
}

export function secretUri(id: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    throw new Error("Invalid secret ID");
  }
  return `secret://${id}`;
}

export const IdentityEnvironmentSchema = z.record(
  z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Environment variable names must be valid identifiers"),
  z.string().max(8_192)
).superRefine((environment, context) => {
  if (Object.keys(environment).length > 50) {
    context.addIssue({ code: "custom", message: "An identity can define at most 50 environment variables" });
  }
  for (const key of reservedAgentEnvironmentKeys) {
    if (key in environment) {
      context.addIssue({ code: "custom", message: `${key} is reserved by the agent runtime` });
    }
  }
  for (const [key, value] of Object.entries(environment)) {
    if (value.startsWith("secret://") && !secretIdFromUri(value)) {
      context.addIssue({ code: "custom", path: [key], message: "Invalid secret reference URI" });
    }
  }
});

export type IdentityEnvironment = z.infer<typeof IdentityEnvironmentSchema>;

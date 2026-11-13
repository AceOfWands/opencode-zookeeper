import { z } from "zod";

export const IdentityEnvironmentSchema = z.record(
  z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Environment variable names must be valid identifiers"),
  z.string().max(8_192)
).superRefine((environment, context) => {
  if (Object.keys(environment).length > 50) {
    context.addIssue({ code: "custom", message: "An identity can define at most 50 environment variables" });
  }
  for (const key of ["HOME", "OPENCODE_SERVER_PASSWORD"]) {
    if (key in environment) {
      context.addIssue({ code: "custom", message: `${key} is reserved by the agent runtime` });
    }
  }
});

export type IdentityEnvironment = z.infer<typeof IdentityEnvironmentSchema>;

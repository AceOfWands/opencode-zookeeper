import { describe, expect, it } from "vitest";
import { createContainerEnvironment } from "../src/agents/container-environment.js";
import { IdentityEnvironmentSchema } from "../src/identity/environment.js";

describe("identity environment", () => {
  it("accepts string-valued environment variables", () => {
    expect(IdentityEnvironmentSchema.parse({
      OPENAI_API_KEY: "identity-key",
      CUSTOM_ENDPOINT: "https://example.test"
    })).toEqual({
      OPENAI_API_KEY: "identity-key",
      CUSTOM_ENDPOINT: "https://example.test"
    });
  });

  it("rejects invalid and runtime-reserved variable names", () => {
    expect(IdentityEnvironmentSchema.safeParse({ "BAD-NAME": "value" }).success).toBe(false);
    expect(IdentityEnvironmentSchema.safeParse({ HOME: "/tmp" }).success).toBe(false);
    expect(IdentityEnvironmentSchema.safeParse({ XDG_CACHE_HOME: "/tmp" }).success).toBe(false);
    expect(IdentityEnvironmentSchema.safeParse({ TINI_SUBREAPER: "0" }).success).toBe(false);
    expect(IdentityEnvironmentSchema.safeParse({ OPENCODE_SERVER_PASSWORD: "override" }).success).toBe(false);
  });

  it("passes identity variables without overriding runtime settings", () => {
    expect(createContainerEnvironment(
      "server-password",
      { OPENAI_API_KEY: "identity-key", ANTHROPIC_API_KEY: "anthropic-key", CUSTOM_VALUE: "value" }
    )).toEqual({
      OPENAI_API_KEY: "identity-key",
      ANTHROPIC_API_KEY: "anthropic-key",
      CUSTOM_VALUE: "value",
      HOME: "/home/agent",
      XDG_CACHE_HOME: "/home/agent/.cache",
      TINI_SUBREAPER: "1",
      OPENCODE_SERVER_PASSWORD: "server-password"
    });
  });
});

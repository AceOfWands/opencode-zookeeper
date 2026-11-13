import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { IdentityCatalog } from "../src/identity/catalog.js";
import { IdentityCatalogWriter } from "../src/identity/catalog-writer.js";

let tempRoot: string | undefined;

afterEach(async () => {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
  tempRoot = undefined;
});

describe("identity environment persistence", () => {
  it("writes and resolves identity-specific environment variables", async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "identity-environment-"));
    const writer = new IdentityCatalogWriter(tempRoot);
    await writer.create({
      id: "test-identity",
      name: "Test identity",
      version: "1.0.0",
      instructions: "Test instructions",
      opencodeConfig: {},
      environment: { OPENAI_API_KEY: "identity-key" },
      repositories: [],
      skills: []
    });

    const identity = await new IdentityCatalog(tempRoot).resolve("test-identity");
    expect(identity.manifest.environment).toEqual({ OPENAI_API_KEY: "identity-key" });
  });
});

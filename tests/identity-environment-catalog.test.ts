import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { IdentityCatalog } from "../src/identity/catalog.js";
import { IdentityCatalogWriter } from "../src/identity/catalog-writer.js";
import { IdentityEnvironmentSecrets } from "../src/identity/environment-secrets.js";
import { SecretVault } from "../src/secrets/vault.js";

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
      userData: "#!/bin/sh\necho initialized",
      opencodeConfig: {},
      outputs: { text: true, files: true, git: { update: true, push: false, checkout: true, create_branch: false, branches: false } },
      environment: { OPENAI_API_KEY: "identity-key" },
      repositories: [],
      skills: []
    });

    const identity = await new IdentityCatalog(tempRoot).resolve("test-identity");
    expect(identity.manifest.environment).toEqual({ OPENAI_API_KEY: "identity-key" });
    expect(identity.manifest.user_data).toBe("#!/bin/sh\necho initialized");
    expect(identity.manifest.outputs).toEqual({
      text: true,
      files: true,
      git: { update: true, push: false, checkout: true, create_branch: false, branches: false }
    });
  });

  it("writes only a secret URI to the identity manifest", async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "identity-secret-catalog-"));
    const vault = new SecretVault(path.join(tempRoot, "vault.sqlite"), "a-secure-orchestrator-password");
    try {
      const prepared = new IdentityEnvironmentSecrets(vault).prepare([
        { key: "OPENAI_API_KEY", value: "private-api-key", secret: true }
      ]);
      const writer = new IdentityCatalogWriter(path.join(tempRoot, "catalog"));
      await writer.create({
        id: "secret-identity",
        name: "Secret identity",
        version: "1.0.0",
        instructions: "Test instructions",
        opencodeConfig: {},
        environment: prepared.environment,
        repositories: [],
        skills: []
      });

      const manifestFile = path.join(tempRoot, "catalog", "identities", "secret-identity", "identity.yaml");
      const manifest = await readFile(manifestFile, "utf8");
      expect(manifest).toContain("secret://");
      expect(manifest).not.toContain("private-api-key");
      expect(new IdentityEnvironmentSecrets(vault).resolve(
        (await new IdentityCatalog(path.join(tempRoot, "catalog")).resolve("secret-identity")).manifest.environment ?? {}
      )).toEqual({ OPENAI_API_KEY: "private-api-key" });
    } finally {
      vault.close();
    }
  });
});

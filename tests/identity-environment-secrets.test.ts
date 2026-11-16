import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { IdentityEnvironmentSecrets } from "../src/identity/environment-secrets.js";
import { SecretVault } from "../src/secrets/vault.js";

let tempRoot: string | undefined;
let vault: SecretVault | undefined;

afterEach(async () => {
  vault?.close();
  vault = undefined;
  if (tempRoot) await fs.rm(tempRoot, { recursive: true, force: true });
  tempRoot = undefined;
});

describe("identity environment secrets", () => {
  it("stores secret values in the vault and serializes only a reference", async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "identity-secret-"));
    vault = new SecretVault(path.join(tempRoot, "vault.sqlite"), "a-secure-orchestrator-password");
    const secrets = new IdentityEnvironmentSecrets(vault);
    const prepared = secrets.prepare([{ key: "OPENAI_API_KEY", value: "private-value", secret: true }]);
    const reference = prepared.environment.OPENAI_API_KEY;
    expect(reference).toMatch(/^secret:\/\/[0-9a-f-]{36}$/);
    expect(reference).not.toContain("private-value");
    expect(vault.get(reference.slice("secret://".length))).toBe("private-value");
    expect(secrets.toEditorEntries(prepared.environment)).toEqual([{
      key: "OPENAI_API_KEY",
      value: "",
      secret: true,
      secretId: reference.slice("secret://".length),
      secretConfigured: true
    }]);
    expect(secrets.resolve(prepared.environment)).toEqual({ OPENAI_API_KEY: "private-value" });
  });

  it("keeps a configured secret when the editor leaves its value blank", async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "identity-secret-"));
    vault = new SecretVault(path.join(tempRoot, "vault.sqlite"), "a-secure-orchestrator-password");
    const secrets = new IdentityEnvironmentSecrets(vault);
    const first = secrets.prepare([{ key: "TOKEN", value: "old-value", secret: true }]);
    const row = secrets.toEditorEntries(first.environment)[0];
    const saved = secrets.prepare([{ ...row, value: "" }]);
    expect(saved.environment).toEqual(first.environment);
  });

  it("stores orchestrator-only secrets as references and resolves them server-side", async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "identity-secret-"));
    vault = new SecretVault(path.join(tempRoot, "vault.sqlite"), "a-secure-orchestrator-password");
    const secrets = new IdentityEnvironmentSecrets(vault);
    const stored = secrets.storeSecret("ssh key passphrase");

    expect(stored.reference).toMatch(/^secret:\/\/[0-9a-f-]{36}$/);
    expect(stored.reference).not.toContain("ssh key passphrase");
    expect(secrets.hasSecret(stored.reference)).toBe(true);
    expect(secrets.resolveSecret(stored.reference)).toBe("ssh key passphrase");
  });

  it("does not leave a newly encrypted value behind when validation fails", async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "identity-secret-"));
    vault = new SecretVault(path.join(tempRoot, "vault.sqlite"), "a-secure-orchestrator-password");
    const secrets = new IdentityEnvironmentSecrets(vault);
    expect(() => secrets.prepare([
      { key: "TOKEN", value: "private-value", secret: true },
      { key: "HOME", value: "/tmp", secret: false }
    ])).toThrow("HOME is reserved");
    expect(() => secrets.prepare([
      { key: "XDG_CACHE_HOME", value: "/tmp", secret: false }
    ])).toThrow("XDG_CACHE_HOME is reserved");
    expect(vault.listIds()).toEqual([]);
  });
});

import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SecretVault } from "../src/secrets/vault.js";

let tempRoot: string | undefined;
const openVaults: SecretVault[] = [];

afterEach(async () => {
  for (const vault of openVaults.splice(0)) vault.close();
  if (tempRoot) await fs.rm(tempRoot, { recursive: true, force: true });
  tempRoot = undefined;
});

describe("SecretVault", () => {
  it("encrypts values at rest and decrypts them with the same password", async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "secret-vault-"));
    const databasePath = path.join(tempRoot, "vault.sqlite");
    const secret = "test-api-key-value";
    const id = "4acbd898-2041-4de6-9ff7-24f91414f4c8";
    const vault = new SecretVault(databasePath, "a-secure-orchestrator-password");
    vault.set(id, secret);
    expect(vault.get(id)).toBe(secret);
    vault.close();

    const databaseBytes = await fs.readFile(databasePath);
    expect(databaseBytes.includes(Buffer.from(secret))).toBe(false);

    const reopened = new SecretVault(databasePath, "a-secure-orchestrator-password");
    openVaults.push(reopened);
    expect(reopened.get(id)).toBe(secret);
  });

  it("rejects a different password and prunes unreferenced secrets", async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "secret-vault-"));
    const databasePath = path.join(tempRoot, "vault.sqlite");
    const vault = new SecretVault(databasePath, "a-secure-orchestrator-password");
    const retainedId = "4acbd898-2041-4de6-9ff7-24f91414f4c8";
    const removedId = "9eb7ed03-c516-4b6c-92eb-f3c66e4a5b51";
    vault.set(retainedId, "retained");
    vault.set(removedId, "removed");

    expect(() => new SecretVault(databasePath, "a-different-orchestrator-password")).toThrow(
      "Secret vault password verification failed"
    );
    vault.pruneUnreferenced(new Set([retainedId]));
    expect(vault.has(retainedId)).toBe(true);
    expect(vault.has(removedId)).toBe(false);
    openVaults.push(vault);
  });
});

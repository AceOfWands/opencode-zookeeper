import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { inspectSshKey, verifySshKeyPassphrase } from "../src/identity/ssh-key.js";

let tempRoot: string | undefined;

async function writePrivateKey(file: string, value: string | Buffer): Promise<void> {
  await fs.writeFile(file, value, { mode: 0o600 });
  if (process.platform === "win32") {
    const user = execFileSync("whoami", { encoding: "utf8" }).trim();
    execFileSync("icacls", [file, "/inheritance:r", "/grant:r", `${user}:(R)`], { stdio: "ignore" });
  }
}

afterEach(async () => {
  if (tempRoot) await fs.rm(tempRoot, { recursive: true, force: true });
  tempRoot = undefined;
});

describe("SSH key passphrase inspection", () => {
  it("distinguishes encrypted keys and verifies their passphrase", async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ssh-key-inspect-"));
    const encryptedFile = path.join(tempRoot, "encrypted");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "test passphrase", "-f", encryptedFile], { stdio: "ignore" });
    await writePrivateKey(encryptedFile, await fs.readFile(encryptedFile));

    await expect(inspectSshKey("encrypted", tempRoot)).resolves.toBe(true);
    await expect(verifySshKeyPassphrase("encrypted", "test passphrase", tempRoot)).resolves.toBe(true);
    await expect(verifySshKeyPassphrase("encrypted", "wrong passphrase", tempRoot)).resolves.toBe(false);
  });

  it("recognizes an unencrypted key and rejects references outside the key directory", async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ssh-key-inspect-"));
    const plainFile = path.join(tempRoot, "plain");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", plainFile], { stdio: "ignore" });
    await writePrivateKey(plainFile, await fs.readFile(plainFile));

    await expect(inspectSshKey("plain", tempRoot)).resolves.toBe(false);
    await expect(inspectSshKey("..\\outside", tempRoot)).rejects.toThrow("filename, not a path");
  });
});

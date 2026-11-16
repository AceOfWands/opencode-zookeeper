import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { config } from "../config.js";

function isSafeKeyRef(keyRef: string): boolean {
  return keyRef.length > 0 && path.basename(keyRef) === keyRef && !keyRef.includes("..");
}

async function keyPath(keyRef: string, secretsDir = config.sshSecretsDir): Promise<string> {
  if (!isSafeKeyRef(keyRef)) throw new Error("SSH key reference must be a filename, not a path");
  const root = await fs.realpath(secretsDir);
  const file = await fs.realpath(path.join(root, keyRef));
  if (!file.startsWith(root + path.sep)) throw new Error("SSH key reference is outside the SSH secrets directory");
  if (!(await fs.stat(file)).isFile()) throw new Error("SSH key reference is not a regular file");
  return file;
}

function readPublicKey(file: string, passphrase: string): Promise<{ success: boolean; error: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("ssh-keygen", ["-y", "-P", passphrase, "-f", file], {
      stdio: ["ignore", "ignore", "pipe"]
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", chunk => {
      if (stderr.length < 4096) stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", code => resolve({ success: code === 0, error: stderr.trim() }));
  });
}

export async function inspectSshKey(keyRef: string, secretsDir?: string): Promise<boolean> {
  const file = await keyPath(keyRef, secretsDir);
  const result = await readPublicKey(file, "");
  if (result.success) return false;
  if (/incorrect passphrase|passphrase.*required|encrypted private key/i.test(result.error)) return true;
  throw new Error(`Could not inspect SSH key '${keyRef}': ${result.error || "ssh-keygen failed"}`);
}

export async function verifySshKeyPassphrase(
  keyRef: string,
  passphrase: string,
  secretsDir?: string
): Promise<boolean> {
  const file = await keyPath(keyRef, secretsDir);
  return (await readPublicKey(file, passphrase)).success;
}

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import Database from "better-sqlite3";

interface EncryptedValue {
  nonce: Buffer;
  ciphertext: Buffer;
  tag: Buffer;
}

interface SecretRow extends EncryptedValue {
  id: string;
}

function isSecretId(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

export class SecretVault {
  private readonly database: Database.Database;
  private readonly key: Buffer;

  constructor(file: string, password: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.database = new Database(file);
    this.database.pragma("journal_mode = WAL");
    this.database.pragma("synchronous = FULL");
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS vault_metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS identity_secrets (
        id TEXT PRIMARY KEY,
        nonce BLOB NOT NULL,
        ciphertext BLOB NOT NULL,
        tag BLOB NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    const metadata = this.database.prepare("SELECT value FROM vault_metadata WHERE key = ?").get("salt") as
      { value: string } | undefined;
    let salt: Buffer;
    if (metadata) {
      salt = Buffer.from(metadata.value, "base64");
      if (salt.length !== 16) throw new Error("Secret vault has invalid key-derivation metadata");
    } else {
      const count = this.database.prepare("SELECT COUNT(*) AS count FROM identity_secrets").get() as { count: number };
      if (count.count > 0) throw new Error("Secret vault key-derivation metadata is missing");
      salt = crypto.randomBytes(16);
      this.database.prepare("INSERT INTO vault_metadata (key, value) VALUES (?, ?)").run("salt", salt.toString("base64"));
    }

    this.key = crypto.scryptSync(password, salt, 32, { N: 32_768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
    const verifierRow = this.database.prepare("SELECT value FROM vault_metadata WHERE key = ?").get("verifier") as
      { value: string } | undefined;
    if (verifierRow) {
      try {
        const verifier = JSON.parse(verifierRow.value) as { nonce: string; ciphertext: string; tag: string };
        const plaintext = this.decrypt("vault-verifier:v1", {
          nonce: Buffer.from(verifier.nonce, "base64"),
          ciphertext: Buffer.from(verifier.ciphertext, "base64"),
          tag: Buffer.from(verifier.tag, "base64")
        });
        if (plaintext !== "identity-secret-vault-v1") throw new Error("Invalid vault verifier");
      } catch {
        this.database.close();
        throw new Error("Secret vault password verification failed or vault metadata is corrupted");
      }
    } else {
      const count = this.database.prepare("SELECT COUNT(*) AS count FROM identity_secrets").get() as { count: number };
      if (count.count > 0) throw new Error("Secret vault password verifier is missing");
      const verifier = this.encrypt("vault-verifier:v1", "identity-secret-vault-v1");
      this.database.prepare("INSERT INTO vault_metadata (key, value) VALUES (?, ?)").run("verifier", JSON.stringify({
        nonce: verifier.nonce.toString("base64"),
        ciphertext: verifier.ciphertext.toString("base64"),
        tag: verifier.tag.toString("base64")
      }));
    }

    fs.chmodSync(file, 0o600);
  }

  set(id: string, value: string): void {
    if (!isSecretId(id)) throw new Error("Invalid secret ID");
    const encrypted = this.encrypt(id, value);
    this.database.prepare(`
      INSERT INTO identity_secrets (id, nonce, ciphertext, tag, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        nonce = excluded.nonce,
        ciphertext = excluded.ciphertext,
        tag = excluded.tag,
        updated_at = excluded.updated_at
    `).run(id, encrypted.nonce, encrypted.ciphertext, encrypted.tag, new Date().toISOString());
  }

  get(id: string): string {
    if (!isSecretId(id)) throw new Error("Invalid secret ID");
    const row = this.database.prepare(
      "SELECT id, nonce, ciphertext, tag FROM identity_secrets WHERE id = ?"
    ).get(id) as SecretRow | undefined;
    if (!row) throw new Error(`Secret '${id}' is not present in the vault`);
    return this.decrypt(row.id, row);
  }

  has(id: string): boolean {
    if (!isSecretId(id)) return false;
    return Boolean(this.database.prepare("SELECT 1 FROM identity_secrets WHERE id = ?").get(id));
  }

  listIds(): string[] {
    const rows = this.database.prepare("SELECT id FROM identity_secrets").all() as Array<{ id: string }>;
    return rows.map(row => row.id);
  }

  delete(id: string): void {
    if (!isSecretId(id)) throw new Error("Invalid secret ID");
    this.database.prepare("DELETE FROM identity_secrets WHERE id = ?").run(id);
  }

  pruneUnreferenced(referenced: ReadonlySet<string>): void {
    const remove = this.database.prepare("DELETE FROM identity_secrets WHERE id = ?");
    const prune = this.database.transaction(() => {
      for (const id of this.listIds()) {
        if (!referenced.has(id)) remove.run(id);
      }
    });
    prune();
  }

  close(): void {
    this.database.close();
  }

  private encrypt(id: string, value: string): EncryptedValue {
    const nonce = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.key, nonce);
    cipher.setAAD(Buffer.from(id, "utf8"));
    const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return { nonce, ciphertext, tag: cipher.getAuthTag() };
  }

  private decrypt(id: string, value: EncryptedValue): string {
    try {
      const decipher = crypto.createDecipheriv("aes-256-gcm", this.key, value.nonce);
      decipher.setAAD(Buffer.from(id, "utf8"));
      decipher.setAuthTag(value.tag);
      return Buffer.concat([decipher.update(value.ciphertext), decipher.final()]).toString("utf8");
    } catch {
      throw new Error("Secret vault could not decrypt data; the password is incorrect or the vault is corrupted");
    }
  }
}

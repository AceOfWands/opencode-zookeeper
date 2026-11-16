import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { config } from "../config.js";
import type { IdentityCatalog } from "./catalog.js";
import {
  IdentityEnvironmentSchema,
  reservedAgentEnvironmentKeys,
  secretIdFromUri,
  secretUri
} from "./environment.js";
import type { SecretVault } from "../secrets/vault.js";

const EditorEntrySchema = z.object({
  key: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
  value: z.string().max(8_192),
  secret: z.boolean(),
  secretId: z.string().uuid().optional(),
  secretConfigured: z.boolean().optional()
}).strict();

export interface EnvironmentEditorEntry {
  key: string;
  value: string;
  secret: boolean;
  secretId?: string;
  secretConfigured?: boolean;
}

export class IdentityEnvironmentSecrets {
  constructor(private readonly vault?: SecretVault) {}

  storeSecret(value: string): { reference: string; id: string } {
    if (!this.vault) {
      throw new Error("Secret storage is unavailable; configure ADMIN_PASSWORD or ADMIN_SECRET_FILE");
    }
    const id = crypto.randomUUID();
    this.vault.set(id, value);
    return { reference: secretUri(id), id };
  }

  resolveSecret(reference: string): string {
    const id = secretIdFromUri(reference);
    if (!id) throw new Error("Invalid secret reference");
    if (!this.vault) throw new Error("Secret storage is unavailable");
    return this.vault.get(id);
  }

  hasSecret(reference: string): boolean {
    const id = secretIdFromUri(reference);
    return Boolean(id && this.vault?.has(id));
  }

  toEditorEntries(environment: Record<string, string>): EnvironmentEditorEntry[] {
    return Object.entries(environment).map(([key, value]) => {
      const secretId = secretIdFromUri(value);
      return secretId
        ? { key, value: "", secret: true, secretId, secretConfigured: this.vault?.has(secretId) ?? false }
        : { key, value, secret: false };
    });
  }

  prepare(input: unknown): { environment: Record<string, string>; createdSecretIds: string[] } {
    const entries = this.parseEntries(input);
    const keys = new Set<string>();
    const values: Array<[string, string]> = [];
    const createdSecretIds: string[] = [];

    try {
      for (const entry of entries) {
        const key = entry.key.trim();
        if (keys.has(key)) throw new Error(`Duplicate environment variable: ${key}`);
        keys.add(key);
        if (reservedAgentEnvironmentKeys.some(reservedKey => reservedKey === key)) {
          throw new Error(`${key} is reserved by the agent runtime`);
        }

        if (!entry.secret) {
          if (entry.secretId && !entry.value) {
            throw new Error(`Enter a value for ${key} before removing its secret status`);
          }
          if (entry.value.startsWith("secret://")) {
            throw new Error("Secret references are managed by the secret checkbox");
          }
          values.push([key, entry.value]);
          continue;
        }

        if (!this.vault) {
          throw new Error("Secret storage is unavailable; configure ADMIN_PASSWORD or ADMIN_SECRET_FILE");
        }

        let secretId = entry.secretId;
        if (entry.value.length > 0) {
          secretId = crypto.randomUUID();
          this.vault.set(secretId, entry.value);
          createdSecretIds.push(secretId);
        } else if (!secretId || !this.vault.has(secretId)) {
          throw new Error(`Enter a value for new secret variable ${key}`);
        }
        values.push([key, secretUri(secretId)]);
      }

      const environment = Object.fromEntries(values);
      IdentityEnvironmentSchema.parse(environment);
      return { environment, createdSecretIds };
    } catch (error) {
      for (const id of createdSecretIds) this.vault?.delete(id);
      throw error;
    }
  }

  resolve(environment: Record<string, string>): Record<string, string> {
    const resolved: Array<[string, string]> = [];
    for (const [key, value] of Object.entries(environment)) {
      const secretId = secretIdFromUri(value);
      if (!secretId) {
        if (value.startsWith("secret://")) throw new Error(`Invalid secret reference for ${key}`);
        resolved.push([key, value]);
        continue;
      }
      if (!this.vault) throw new Error(`Cannot resolve secret for ${key}: secret storage is unavailable`);
      resolved.push([key, this.vault.get(secretId)]);
    }
    return Object.fromEntries(resolved);
  }

  rollback(createdSecretIds: string[]): void {
    for (const id of createdSecretIds) this.vault?.delete(id);
  }

  async prune(catalog: IdentityCatalog): Promise<void> {
    if (!this.vault) return;
    const referenced = new Set<string>();
    const addEnvironment = (environment: unknown) => {
      if (!environment || typeof environment !== "object" || Array.isArray(environment)) {
        throw new Error("Invalid environment in identity snapshot");
      }
      for (const value of Object.values(environment)) {
        if (typeof value !== "string") throw new Error("Invalid environment value in identity snapshot");
        const id = secretIdFromUri(value);
        if (id) referenced.add(id);
        else if (value.startsWith("secret://")) throw new Error("Invalid secret reference in identity snapshot");
      }
    };
    const addSshPassphrase = (ssh: unknown) => {
      if (!ssh || typeof ssh !== "object" || Array.isArray(ssh) || !("passphrase_secret" in ssh)) return;
      const reference = ssh.passphrase_secret;
      if (typeof reference !== "string") throw new Error("Invalid SSH passphrase secret reference");
      const id = secretIdFromUri(reference);
      if (!id) throw new Error("Invalid SSH passphrase secret reference");
      referenced.add(id);
    };

    const identitiesRoot = path.join(catalog.rootPath, "identities");
    let identityEntries: import("node:fs").Dirent[];
    try {
      identityEntries = await fs.readdir(identitiesRoot, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") identityEntries = [];
      else throw error;
    }
    for (const entry of identityEntries) {
      if (!entry.isDirectory()) continue;
      const identity = await catalog.resolve(entry.name);
      addEnvironment(identity.manifest.environment ?? {});
      addSshPassphrase(identity.manifest.ssh);
    }

    let instanceEntries: import("node:fs").Dirent[];
    try {
      instanceEntries = await fs.readdir(config.instanceRoot, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") instanceEntries = [];
      else throw error;
    }
    for (const entry of instanceEntries) {
      if (!entry.isDirectory()) continue;
      const snapshotPath = path.join(config.instanceRoot, entry.name, "identity-snapshot.json");
      let raw: string;
      try {
        raw = await fs.readFile(snapshotPath, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      const snapshot: unknown = JSON.parse(raw);
      if (!snapshot || typeof snapshot !== "object" || !("manifest" in snapshot) ||
        !snapshot.manifest || typeof snapshot.manifest !== "object" || Array.isArray(snapshot.manifest)) {
        continue;
      }
      addEnvironment("environment" in snapshot.manifest ? snapshot.manifest.environment ?? {} : {});
      if ("ssh" in snapshot.manifest) addSshPassphrase(snapshot.manifest.ssh);
    }

    this.vault.pruneUnreferenced(referenced);
  }

  private parseEntries(input: unknown): EnvironmentEditorEntry[] {
    if (input === undefined) return [];
    if (Array.isArray(input)) {
      const parsed = z.array(EditorEntrySchema).max(50).safeParse(input);
      if (!parsed.success) throw new Error(parsed.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; "));
      return parsed.data;
    }
    const legacy = IdentityEnvironmentSchema.safeParse(input);
    if (legacy.success) {
      return Object.entries(legacy.data).map(([key, value]) => {
        const secretId = secretIdFromUri(value);
        return secretId
          ? { key, value: "", secret: true, secretId, secretConfigured: this.vault?.has(secretId) ?? false }
          : { key, value, secret: false };
      });
    }
    throw new Error("Environment must be a list of key/value entries");
  }
}

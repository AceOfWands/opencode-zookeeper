import fs from "node:fs/promises";
import path from "node:path";
import yaml from "js-yaml";
import { IdentityCatalog } from "./catalog.js";
import { IdentityEnvironmentSecrets, type EnvironmentEditorEntry } from "./environment-secrets.js";

export interface EditableIdentity {
  id: string;
  name: string;
  description: string;
  version: string;
  instructions: string;
  userData: string;
  opencodeConfig: Record<string, unknown>;
  outputs: { text: true; files: boolean; git: { update: boolean; push: boolean; checkout: boolean; create_branch: boolean; branches: boolean } };
  environment: EnvironmentEditorEntry[];
  ssh?: {
    key_ref: string;
    mount_path?: string;
    read_only?: boolean;
    mount_runtime?: boolean;
    passphrase_configured: boolean;
  };
  repositories: Array<{ url: string; branch?: string; destination: string }>;
  skills: Array<{ name: string; content: string }>;
  runtime?: { working_directory?: string };
  autonomy?: { enabled?: boolean; interval_seconds?: number; initial_prompt?: string };
  fingerprint: string;
}

export class IdentityCatalogEditor {
  constructor(
    private readonly catalog: IdentityCatalog,
    private readonly environmentSecrets: IdentityEnvironmentSecrets
  ) {}

  async get(id: string): Promise<EditableIdentity> {
    const resolved = await this.catalog.resolve(id);
    const skills = await Promise.all(resolved.skills.map(async skill => ({
      name: skill.name,
      content: await fs.readFile(path.join(skill.source, "SKILL.md"), "utf8")
    })));
    return {
      id: resolved.manifest.id,
      name: resolved.manifest.name,
      description: resolved.manifest.description ?? "",
      version: resolved.manifest.version,
      instructions: resolved.instructions,
      userData: resolved.manifest.user_data ?? "",
      opencodeConfig: resolved.opencodeConfig,
      outputs: {
        text: true,
        files: resolved.manifest.outputs?.files ?? false,
        git: {
          update: resolved.manifest.outputs?.git?.update ?? false,
          push: resolved.manifest.outputs?.git?.push ?? false,
          checkout: resolved.manifest.outputs?.git?.checkout ?? false,
          create_branch: resolved.manifest.outputs?.git?.create_branch ?? false,
          branches: resolved.manifest.outputs?.git?.branches ?? false
        }
      },
      environment: this.environmentSecrets.toEditorEntries(resolved.manifest.environment ?? {}),
      ...(resolved.manifest.ssh ? {
        ssh: {
          key_ref: resolved.manifest.ssh.key_ref,
          ...(resolved.manifest.ssh.mount_path ? { mount_path: resolved.manifest.ssh.mount_path } : {}),
          ...(resolved.manifest.ssh.read_only !== undefined ? { read_only: resolved.manifest.ssh.read_only } : {}),
          ...(resolved.manifest.ssh.mount_runtime !== undefined ? { mount_runtime: resolved.manifest.ssh.mount_runtime } : {}),
          passphrase_configured: Boolean(
            resolved.manifest.ssh.passphrase_secret &&
            this.environmentSecrets.hasSecret(resolved.manifest.ssh.passphrase_secret)
          )
        }
      } : {}),
      repositories: resolved.repositories,
      skills,
      ...(resolved.manifest.runtime ? { runtime: resolved.manifest.runtime } : {}),
      ...(resolved.manifest.autonomy ? { autonomy: resolved.manifest.autonomy } : {}),
      fingerprint: resolved.fingerprint
    };
  }
}

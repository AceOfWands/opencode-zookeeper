import fs from "node:fs/promises";
import path from "node:path";
import yaml from "js-yaml";
import { z } from "zod";
import { config } from "../config.js";
import { IdentityEnvironmentSchema } from "./environment.js";
import {
  IdentityAlreadyExistsError,
  IdentityConflictError,
  IdentityNotFoundError
} from "./errors.js";

const IdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "ID must use lowercase letters, numbers and hyphens");
const RepositorySchema = z.object({
  url: z.string().trim().min(1).max(2048),
  branch: z.string().trim().max(255).optional().or(z.literal("")),
  destination: z.string().trim().min(1).max(512)
}).strict();

const PayloadSchema = z.object({
  id: IdSchema,
  name: z.string().trim().min(1).max(120),
  description: z.string().max(1000).optional().default(""),
  version: z.string().trim().min(1).max(64),
  instructions: z.string().max(200_000),
  userData: z.string().max(200_000).optional().default(""),
  opencodeConfig: z.record(z.string(), z.unknown()),
  outputs: z.object({
    text: z.literal(true),
    files: z.boolean(),
    git: z.object({
      update: z.boolean(),
      push: z.boolean(),
      checkout: z.boolean(),
      create_branch: z.boolean().default(false),
      branches: z.boolean().default(false)
    }).default({ update: false, push: false, checkout: false, create_branch: false, branches: false })
  }).default({ text: true, files: false, git: { update: false, push: false, checkout: false, create_branch: false, branches: false } }),
  environment: IdentityEnvironmentSchema.default({}),
  ssh: z.object({
    key_ref: z.string().trim().min(1).max(255),
    mount_path: z.string().trim().max(512).optional(),
    read_only: z.boolean().optional(),
    mount_runtime: z.boolean().optional(),
    passphrase_secret: z.string().regex(/^secret:\/\/[0-9a-f-]{36}$/i).optional()
  }).strict().optional(),
  repositories: z.array(RepositorySchema).max(30).default([]),
  skills: z.array(z.object({
    name: IdSchema,
    content: z.string().min(1).max(100_000)
  }).strict()).max(30).default([]),
  runtime: z.object({
    working_directory: z.string().trim().min(1).max(512)
      .refine(value => value.startsWith("/") && !value.split("/").includes("..") && !value.includes("\0"),
        "Working directory must be an absolute container path without '..'")
      .optional()
  }).optional(),
  autonomy: z.object({
    enabled: z.boolean().optional(),
    interval_seconds: z.number().int().positive().max(2_592_000).optional(),
    initial_prompt: z.string().max(10_000).optional()
  }).optional(),
  expectedFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional()
}).strict();

export type IdentityEditorPayload = z.infer<typeof PayloadSchema>;

function assertSafeRelative(value: string, label: string): void {
  if (path.isAbsolute(value) || value.split(/[\\/]/).includes("..") || value.includes("\0")) {
    throw new Error(`${label} must be a safe relative path`);
  }
}

function validatePayload(input: unknown): IdentityEditorPayload {
  const parsed = PayloadSchema.safeParse(input);
  if (!parsed.success) throw new Error(parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; "));
  const value = parsed.data;
  for (const repo of value.repositories) {
    assertSafeRelative(repo.destination, "Repository destination");
    if (/^https?:\/\//i.test(repo.url) === false && !/^(git@|ssh:\/\/|file:\/\/)/i.test(repo.url)) {
      throw new Error(`Unsupported repository URL: ${repo.url}`);
    }
  }
  if (value.ssh && (path.basename(value.ssh.key_ref) !== value.ssh.key_ref || value.ssh.key_ref.includes(".."))) {
    throw new Error("SSH key reference must be a filename, not a path");
  }
  const names = value.skills.map(s => s.name);
  if (new Set(names).size !== names.length) throw new Error("Skill names must be unique");
  return value;
}

export class IdentityCatalogWriter {
  private readonly identitiesRoot: string;

  constructor(private readonly root = config.identityCatalogPath) {
    this.identitiesRoot = path.resolve(root, "identities");
  }

  private identityPath(id: string): string {
    if (!IdSchema.safeParse(id).success) throw new Error("Invalid identity ID");
    const target = path.resolve(this.identitiesRoot, id);
    if (!target.startsWith(this.identitiesRoot + path.sep)) throw new Error("Invalid identity path");
    return target;
  }

  private async writeDirectory(target: string, value: IdentityEditorPayload): Promise<void> {
    const manifest: Record<string, unknown> = {
      id: value.id,
      name: value.name,
      description: value.description || undefined,
      version: value.version,
      files: { instructions: "AGENTS.md", opencode: "opencode.json" },
      outputs: value.outputs,
      ...(value.userData ? { user_data: value.userData } : {}),
      ...(Object.keys(value.environment).length ? { environment: value.environment } : {}),
      ...(value.ssh ? { ssh: value.ssh } : {}),
      repositories: value.repositories.map(r => ({ url: r.url, ...(r.branch ? { branch: r.branch } : {}), destination: r.destination })),
      skills: value.skills.map(s => s.name),
      ...(value.runtime ? { runtime: value.runtime } : {}),
      ...(value.autonomy ? { autonomy: value.autonomy } : {})
    };
    await fs.mkdir(path.join(target, "skills"), { recursive: true });
    await fs.writeFile(path.join(target, "identity.yaml"), yaml.dump(manifest, { noRefs: true, lineWidth: 120 }), { mode: 0o644 });
    await fs.writeFile(path.join(target, "AGENTS.md"), value.instructions, { mode: 0o644 });
    await fs.writeFile(path.join(target, "opencode.json"), JSON.stringify(value.opencodeConfig, null, 2) + "\n", { mode: 0o644 });
    await fs.writeFile(path.join(target, "repositories.yaml"), yaml.dump({ repositories: manifest.repositories }, { noRefs: true }), { mode: 0o644 });
    for (const skill of value.skills) {
      const skillDir = path.join(target, "skills", skill.name);
      await fs.mkdir(skillDir, { recursive: true });
      await fs.writeFile(path.join(skillDir, "SKILL.md"), skill.content, { mode: 0o644 });
    }
  }

  async create(input: unknown): Promise<void> {
    const value = validatePayload(input);
    const target = this.identityPath(value.id);
    await fs.mkdir(this.identitiesRoot, { recursive: true });
    try {
      await fs.access(target);
      throw new IdentityAlreadyExistsError(value.id);
    } catch (error) {
      if (error instanceof IdentityAlreadyExistsError) throw error;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const temp = `${target}.tmp-${process.pid}-${Date.now()}`;
    try {
      await this.writeDirectory(temp, value);
      await fs.rename(temp, target);
    } catch (error) {
      await fs.rm(temp, { recursive: true, force: true });
      throw error;
    }
  }

  async update(id: string, input: unknown, currentFingerprint: string): Promise<void> {
    const value = validatePayload(input);
    if (value.id !== id) throw new Error("Identity ID cannot be changed; duplicate the identity instead");
    if (value.expectedFingerprint && value.expectedFingerprint !== currentFingerprint) {
      throw new IdentityConflictError();
    }
    const target = this.identityPath(id);
    const temp = `${target}.tmp-${process.pid}-${Date.now()}`;
    const backup = `${target}.bak-${process.pid}-${Date.now()}`;
    try {
      await this.writeDirectory(temp, value);
      await fs.rename(target, backup);
      try { await fs.rename(temp, target); }
      catch (error) { await fs.rename(backup, target); throw error; }
      await fs.rm(backup, { recursive: true, force: true });
    } catch (error) {
      await fs.rm(temp, { recursive: true, force: true });
      throw error;
    }
  }

  async duplicate(sourceId: string, newId: string, payload: unknown): Promise<void> {
    if (!IdSchema.safeParse(newId).success) throw new Error("Invalid new identity ID");
    const value = validatePayload({ ...(payload as object), id: newId, expectedFingerprint: undefined });
    if (value.id !== newId) throw new Error("Invalid duplicate ID");
    await this.create(value);
  }

  async delete(id: string): Promise<void> {
    const target = this.identityPath(id);
    try {
      await fs.rm(target, { recursive: true, force: false });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new IdentityNotFoundError(id);
      throw error;
    }
  }
}

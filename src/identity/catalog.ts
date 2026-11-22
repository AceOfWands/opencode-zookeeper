import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import yaml from "js-yaml";
import { z } from "zod";
import { config } from "../config.js";
import { IdentityEnvironmentSchema } from "./environment.js";
import { IdentityNotFoundError } from "./errors.js";
import type { IdentityManifest, RepositorySpec, ResolvedIdentity } from "../types.js";

const RepositorySchema = z.object({
  url: z.string().min(1),
  branch: z.string().optional(),
  destination: z.string().min(1)
}).strict();

const ManifestSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  name: z.string().min(1),
  description: z.string().optional(),
  version: z.string().min(1),
  files: z.object({ instructions: z.string(), opencode: z.string() }),
  outputs: z.object({
    text: z.literal(true).default(true),
    files: z.boolean().default(false),
    git: z.object({
      update: z.boolean().default(false),
      push: z.boolean().default(false),
      checkout: z.boolean().default(false),
      create_branch: z.boolean().default(false),
      branches: z.boolean().default(false)
    }).default({ update: false, push: false, checkout: false, create_branch: false, branches: false })
  }).default({ text: true, files: false, git: { update: false, push: false, checkout: false, create_branch: false, branches: false } }),
  user_data: z.string().max(200_000).optional(),
  environment: IdentityEnvironmentSchema.default({}),
  ssh: z.object({
    key_ref: z.string().min(1),
    mount_path: z.string().optional(),
    read_only: z.boolean().optional(),
    mount_runtime: z.boolean().optional(),
    passphrase_secret: z.string().regex(/^secret:\/\/[0-9a-f-]{36}$/i).optional()
  }).optional(),
  repositories: z.array(RepositorySchema).optional(),
  skills: z.array(z.string()).optional(),
  runtime: z.object({
    working_directory: z.string().trim().min(1).max(512)
      .refine(value => value.startsWith("/") && !value.split("/").includes("..") && !value.includes("\0"),
        "Working directory must be an absolute container path without '..'")
      .optional()
  }).optional(),
  autonomy: z.object({
    enabled: z.boolean().optional(),
    interval_seconds: z.number().int().positive().optional(),
    initial_prompt: z.string().optional()
  }).optional()
});

function safeChild(root: string, relative: string): string {
  const resolved = path.resolve(root, relative);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error(`Path escapes identity root: ${relative}`);
  }
  return resolved;
}

async function readJson(file: string): Promise<Record<string, unknown>> {
  const parsed: unknown = JSON.parse(await fs.readFile(file, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${file}`);
  }
  return parsed as Record<string, unknown>;
}

async function fingerprintSkillDirectory(source: string): Promise<Array<{ path: string; content: string }>> {
  const files: Array<{ path: string; content: string }> = [];

  async function visit(directory: string): Promise<void> {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(source, absolute).split(path.sep).join("/");
      if (entry.isDirectory()) {
        files.push({ path: `${relative}/`, content: "directory:" });
        await visit(absolute);
      } else if (entry.isFile()) {
        files.push({ path: relative, content: `file:${(await fs.readFile(absolute)).toString("base64")}` });
      } else if (entry.isSymbolicLink()) {
        files.push({ path: relative, content: `symlink:${await fs.readlink(absolute)}` });
      }
    }
  }

  await visit(source);
  return files;
}

export class IdentityCatalog {
  constructor(private readonly root = config.identityCatalogPath) {}

  get rootPath(): string { return this.root; }

  async list(): Promise<Array<{ id: string; name: string; version: string; description?: string }>> {
    const base = path.join(this.root, "identities");
    await fs.mkdir(base, { recursive: true });
    const entries = await fs.readdir(base, { withFileTypes: true });
    const result = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        const identity = await this.resolve(entry.name);
        result.push({
          id: identity.manifest.id,
          name: identity.manifest.name,
          version: identity.manifest.version,
          description: identity.manifest.description
        });
      } catch {
        // Invalid identities are excluded from the listing; validate endpoint reports details.
      }
    }
    return result;
  }

  async resolve(id: string): Promise<ResolvedIdentity> {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new Error("Invalid identity id");
    const root = path.resolve(this.root, "identities", id);
    let manifestText: string;
    try {
      manifestText = await fs.readFile(path.join(root, "identity.yaml"), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new IdentityNotFoundError(id);
      throw error;
    }
    const raw = yaml.load(manifestText);
    const manifest = ManifestSchema.parse(raw) as IdentityManifest;
    if (manifest.id !== id) throw new Error(`Manifest id '${manifest.id}' does not match directory '${id}'`);

    const instructions = await fs.readFile(safeChild(root, manifest.files.instructions), "utf8");
    const opencodeConfig = await readJson(safeChild(root, manifest.files.opencode));

    let repositories: RepositorySpec[] = manifest.repositories ?? [];
    const repositoriesFile = path.join(root, "repositories.yaml");
    try {
      const repoDoc = yaml.load(await fs.readFile(repositoriesFile, "utf8")) as { repositories?: unknown };
      if (repoDoc && Array.isArray(repoDoc.repositories)) {
        repositories = z.array(RepositorySchema).parse(repoDoc.repositories);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    const skills: Array<{ name: string; source: string }> = [];
    const skillFingerprints: Array<{ name: string; files: Array<{ path: string; content: string }> }> = [];
    for (const skillName of manifest.skills ?? []) {
      if (!/^[a-z0-9][a-z0-9-]*$/.test(skillName)) throw new Error(`Invalid skill name: ${skillName}`);
      const source = safeChild(root, path.join("skills", skillName));
      const skillFile = path.join(source, "SKILL.md");
      await fs.access(skillFile);
      skills.push({ name: skillName, source });
      skillFingerprints.push({ name: skillName, files: await fingerprintSkillDirectory(source) });
    }

    for (const repo of repositories) {
      if (path.isAbsolute(repo.destination) || repo.destination.split(/[\\/]/).includes("..")) {
        throw new Error(`Unsafe repository destination: ${repo.destination}`);
      }
    }

    const fingerprint = crypto.createHash("sha256")
      .update(JSON.stringify({ manifest, instructions, opencodeConfig, repositories, skills: skillFingerprints }))
      .digest("hex");

    return { manifest, root, instructions, opencodeConfig, repositories, skills, fingerprint };
  }
}

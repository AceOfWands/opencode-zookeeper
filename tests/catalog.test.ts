import { describe, it, expect } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { IdentityCatalog } from "../src/identity/catalog.js";
import { IdentityCatalogWriter } from "../src/identity/catalog-writer.js";
import {
  IdentityAlreadyExistsError,
  IdentityConflictError,
  IdentityNotFoundError
} from "../src/identity/errors.js";

describe("IdentityCatalog", () => {
  it("throws a typed error when an identity is missing", async () => {
    const catalog = new IdentityCatalog("identity-catalog");
    await expect(catalog.resolve("missing-identity")).rejects.toBeInstanceOf(IdentityNotFoundError);
  });

  it("throws typed errors for duplicate identities and conflicts", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "identity-errors-"));
    try {
      const writer = new IdentityCatalogWriter(root);
      const payload = {
        id: "test-agent",
        name: "Test Agent",
        version: "1.0.0",
        instructions: "instructions",
        opencodeConfig: {},
        repositories: [],
        skills: []
      };
      await writer.create(payload);
      await expect(writer.create(payload)).rejects.toBeInstanceOf(IdentityAlreadyExistsError);
      await expect(writer.update(
        "test-agent",
        { ...payload, expectedFingerprint: "1".repeat(64) },
        "0".repeat(64)
      ))
        .rejects.toBeInstanceOf(IdentityConflictError);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  it("loads and validates the sample identity", async () => {
    const catalog = new IdentityCatalog("identity-catalog");
    const identity = await catalog.resolve("software-architect");
    expect(identity.manifest.name).toBe("Software Architect");
    expect(identity.skills.map(s => s.name)).toContain("architecture-review");
    expect(identity.fingerprint).toHaveLength(64);
  });

  it("changes the fingerprint when skill content changes", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "identity-catalog-"));
    try {
      const identityRoot = path.join(root, "identities", "test-agent");
      const skillRoot = path.join(identityRoot, "skills", "test-skill");
      await fs.mkdir(skillRoot, { recursive: true });
      await fs.writeFile(path.join(identityRoot, "identity.yaml"), [
        "id: test-agent",
        "name: Test Agent",
        "version: 1.0.0",
        "files:",
        "  instructions: AGENTS.md",
        "  opencode: opencode.json",
        "skills:",
        "  - test-skill",
        ""
      ].join("\n"));
      await fs.writeFile(path.join(identityRoot, "AGENTS.md"), "instructions");
      await fs.writeFile(path.join(identityRoot, "opencode.json"), "{}");
      await fs.writeFile(path.join(skillRoot, "SKILL.md"), "before");

      const catalog = new IdentityCatalog(root);
      const before = await catalog.resolve("test-agent");
      await fs.writeFile(path.join(skillRoot, "SKILL.md"), "after");
      const after = await catalog.resolve("test-agent");

      expect(after.fingerprint).not.toBe(before.fingerprint);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

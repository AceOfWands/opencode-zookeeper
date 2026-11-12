import Database from "better-sqlite3";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const originalDatabasePath = process.env.DATABASE_PATH;
let tempRoot: string | undefined;
let closeDatabase: (() => void) | undefined;

afterEach(async () => {
  closeDatabase?.();
  closeDatabase = undefined;
  vi.resetModules();
  if (originalDatabasePath === undefined) delete process.env.DATABASE_PATH;
  else process.env.DATABASE_PATH = originalDatabasePath;
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
  tempRoot = undefined;
});

it("generates unique persistent passwords and migrates existing databases", async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), "agent-password-"));
  const databasePath = path.join(tempRoot, "orchestrator.sqlite");
  const legacyDb = new Database(databasePath);
  legacyDb.exec(`
    CREATE TABLE identities (
      id TEXT NOT NULL, version TEXT NOT NULL, name TEXT NOT NULL, description TEXT,
      root_path TEXT NOT NULL, fingerprint TEXT NOT NULL, registered_at TEXT NOT NULL,
      PRIMARY KEY (id, version)
    );
    CREATE TABLE agent_instances (
      id TEXT PRIMARY KEY, identity_id TEXT NOT NULL, identity_version TEXT NOT NULL,
      display_name TEXT NOT NULL, status TEXT NOT NULL, container_id TEXT,
      container_name TEXT NOT NULL, workspace_path TEXT NOT NULL, state_path TEXT NOT NULL,
      slack_channel_id TEXT, opencode_url TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      FOREIGN KEY(identity_id, identity_version) REFERENCES identities(id, version)
    );
    CREATE INDEX idx_instances_channel ON agent_instances(slack_channel_id);
  `);
  legacyDb.prepare(`INSERT INTO identities
    (id, version, name, root_path, fingerprint, registered_at)
    VALUES('legacy', '1.0.0', 'Legacy', '/legacy', 'legacy', '2026-01-01')`).run();
  legacyDb.prepare(`INSERT INTO agent_instances
    (id, identity_id, identity_version, display_name, status, container_name, workspace_path,
     state_path, created_at, updated_at)
    VALUES('legacy-agent', 'legacy', '1.0.0', 'Legacy', 'stopped', 'agent-legacy',
      '/legacy', '/legacy/state', '2026-01-01', '2026-01-01')`).run();
  legacyDb.close();
  process.env.DATABASE_PATH = databasePath;
  vi.resetModules();

  const [{ AgentRegistry }, { closeDatabase: close }] = await Promise.all([
    import("../src/agents/registry.js"),
    import("../src/db.js")
  ]);
  closeDatabase = close;
  const registry = new AgentRegistry();
  registry.registerIdentity({
    id: "test-identity", version: "1.0.0", name: "Test", root: tempRoot, fingerprint: "test"
  });
  registry.create({
    id: "agent-one", identityId: "test-identity", identityVersion: "1.0.0",
    displayName: "One", containerName: "agent-one", workspacePath: "/one", statePath: "/one/state"
  });
  registry.create({
    id: "agent-two", identityId: "test-identity", identityVersion: "1.0.0",
    displayName: "Two", containerName: "agent-two", workspacePath: "/two", statePath: "/two/state"
  });

  const firstPassword = registry.getOpenCodePassword("agent-one");
  const secondPassword = registry.getOpenCodePassword("agent-two");
  const legacyPassword = registry.getOpenCodePassword("legacy-agent");
  expect(firstPassword).toHaveLength(43);
  expect(firstPassword).toMatch(/^[A-Za-z0-9_-]+$/);
  expect(secondPassword).not.toBe(firstPassword);
  expect(legacyPassword).not.toBe(firstPassword);
  expect(legacyPassword).not.toBe(secondPassword);
  expect(registry.getOpenCodePassword("agent-one")).toBe(firstPassword);
  expect(registry.getOpenCodePassword("legacy-agent")).toBe(legacyPassword);
});

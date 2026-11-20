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
    CREATE TABLE agent_questions (
      agent_id TEXT NOT NULL, question_id TEXT NOT NULL, session_id TEXT NOT NULL,
      channel_id TEXT NOT NULL, thread_ts TEXT, questions_json TEXT NOT NULL,
      status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY(agent_id, question_id),
      FOREIGN KEY(agent_id) REFERENCES agent_instances(id) ON DELETE CASCADE
    );
    CREATE TABLE agent_permissions (
      agent_id TEXT NOT NULL, permission_id TEXT NOT NULL, session_id TEXT NOT NULL,
      channel_id TEXT NOT NULL, thread_ts TEXT, permission TEXT NOT NULL,
      patterns_json TEXT NOT NULL, always_json TEXT NOT NULL, metadata_json TEXT NOT NULL,
      message TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY(agent_id, permission_id),
      FOREIGN KEY(agent_id) REFERENCES agent_instances(id) ON DELETE CASCADE
    );
  `);
  legacyDb.prepare(`INSERT INTO identities
    (id, version, name, root_path, fingerprint, registered_at)
    VALUES('legacy', '1.0.0', 'Legacy', '/legacy', 'legacy', '2026-01-01')`).run();
  legacyDb.prepare(`INSERT INTO agent_instances
    (id, identity_id, identity_version, display_name, status, container_name, workspace_path,
     state_path, slack_channel_id, created_at, updated_at)
    VALUES('legacy-agent', 'legacy', '1.0.0', 'Legacy', 'stopped', 'agent-legacy',
      '/legacy', '/legacy/state', 'C-legacy', '2026-01-01', '2026-01-01')`).run();
  legacyDb.prepare(`INSERT INTO agent_questions
    VALUES('legacy-agent', 'q1', 'session', 'C-legacy', '123.456', '[]',
      'pending', '2026-01-01', '2026-01-01')`).run();
  legacyDb.prepare(`INSERT INTO agent_permissions
    VALUES('legacy-agent', 'p1', 'session', 'C-legacy', '123.457', 'write',
      '[]', '[]', '{}', NULL, 'pending', '2026-01-01', '2026-01-01')`).run();
  legacyDb.close();
  process.env.DATABASE_PATH = databasePath;
  vi.resetModules();

  const [{ AgentRegistry }, { db, closeDatabase: close }] = await Promise.all([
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
    displayName: "One", containerName: "agent-one", workspacePath: "/one", statePath: "/one/state", topicId: "123"
  });
  registry.create({
    id: "agent-two", identityId: "test-identity", identityVersion: "1.0.0",
    displayName: "Two", containerName: "agent-two", workspacePath: "/two", statePath: "/two/state"
  });

  const firstPassword = registry.getOpenCodePassword("agent-one");
  expect(registry.get("legacy-agent")).toMatchObject({
    id: "legacy-agent", displayName: "Legacy", status: "stopped", telegramTopicId: undefined
  });
  const columns = db.prepare("PRAGMA table_info(agent_instances)").all() as Array<{ name: string }>;
  const indexes = db.prepare("PRAGMA index_list(agent_instances)").all() as Array<{ name: string }>;
  expect(columns.map(column => column.name)).not.toContain("slack_channel_id");
  expect(indexes.map(index => index.name)).not.toContain("idx_instances_channel");
  expect(db.prepare("SELECT channel_id FROM agent_questions WHERE agent_id = ?").get("legacy-agent"))
    .toEqual({ channel_id: "C-legacy" });
  expect(db.prepare("SELECT channel_id FROM agent_permissions WHERE agent_id = ?").get("legacy-agent"))
    .toEqual({ channel_id: "C-legacy" });
  expect(db.pragma("foreign_key_check")).toEqual([]);
  expect(registry.getByTopic("123")?.id).toBe("agent-one");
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

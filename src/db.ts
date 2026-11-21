import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { config } from "./config.js";

fs.mkdirSync(path.dirname(config.databasePath), { recursive: true });
export const db: Database.Database = new Database(config.databasePath);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
CREATE TABLE IF NOT EXISTS identities (
  id TEXT NOT NULL,
  version TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  root_path TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  registered_at TEXT NOT NULL,
  PRIMARY KEY (id, version)
);
CREATE TABLE IF NOT EXISTS agent_instances (
  id TEXT PRIMARY KEY,
  identity_id TEXT NOT NULL,
  identity_version TEXT NOT NULL,
  display_name TEXT NOT NULL,
  status TEXT NOT NULL,
  container_id TEXT,
  container_name TEXT NOT NULL,
  workspace_path TEXT NOT NULL,
  state_path TEXT NOT NULL,
  telegram_topic_id TEXT,
  opencode_url TEXT,
  opencode_password TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY(identity_id, identity_version) REFERENCES identities(id, version)
);
CREATE TABLE IF NOT EXISTS agent_questions (
  agent_id TEXT NOT NULL,
  question_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  thread_ts TEXT,
  questions_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending', 'answering', 'answered')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(agent_id, question_id),
  FOREIGN KEY(agent_id) REFERENCES agent_instances(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_agent_questions_thread
  ON agent_questions(channel_id, thread_ts, status);
CREATE TABLE IF NOT EXISTS agent_permissions (
  agent_id TEXT NOT NULL,
  permission_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  thread_ts TEXT,
  permission TEXT NOT NULL,
  patterns_json TEXT NOT NULL,
  always_json TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  message TEXT,
  status TEXT NOT NULL CHECK(status IN ('pending', 'answering', 'answered')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(agent_id, permission_id),
  FOREIGN KEY(agent_id) REFERENCES agent_instances(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_agent_permissions_thread
  ON agent_permissions(channel_id, thread_ts, status);
`);

const instanceColumns = db.prepare("PRAGMA table_info(agent_instances)").all() as Array<{ name: string }>;
if (!instanceColumns.some(column => column.name === "opencode_password")) {
  db.exec("ALTER TABLE agent_instances ADD COLUMN opencode_password TEXT");
}
if (!instanceColumns.some(column => column.name === "telegram_topic_id")) {
  db.exec("ALTER TABLE agent_instances ADD COLUMN telegram_topic_id TEXT");
}
if (instanceColumns.some(column => column.name === "slack_channel_id")) {
  db.transaction(() => {
    db.exec("DROP INDEX IF EXISTS idx_instances_channel");
    db.exec("ALTER TABLE agent_instances DROP COLUMN slack_channel_id");
  })();
}
db.exec(`
CREATE UNIQUE INDEX IF NOT EXISTS idx_instances_telegram_topic ON agent_instances(telegram_topic_id);
CREATE TABLE IF NOT EXISTS telegram_polling_offsets (
  bot_id TEXT PRIMARY KEY,
  next_offset INTEGER NOT NULL
);
`);

export function closeDatabase(): void {
  db.close();
}

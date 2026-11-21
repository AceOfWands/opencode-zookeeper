import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { db } from "../db.js";
import type { AgentInstance, AgentStatus } from "../types.js";

function isAgentStatus(value: unknown): value is AgentStatus {
  return typeof value === "string" && [
    "provisioning",
    "starting",
    "running",
    "idle",
    "stopped",
    "error",
    "paused",
  ].includes(value);
}

export class AgentRegistry {
  private readonly events = new EventEmitter();

  onChange(listener: () => void): () => void {
    this.events.on("change", listener);
    return () => this.events.off("change", listener);
  }

  registerIdentity(identity: { id: string; version: string; name: string; description?: string; root: string; fingerprint: string }): void {
    db.prepare(`INSERT OR IGNORE INTO identities(id,version,name,description,root_path,fingerprint,registered_at)
      VALUES(?,?,?,?,?,?,?)`).run(identity.id, identity.version, identity.name, identity.description ?? null,
      identity.root, identity.fingerprint, new Date().toISOString());
  }

  create(input: {
    id: string; identityId: string; identityVersion: string; displayName: string; containerName: string;
    workspacePath: string; statePath: string; topicId?: string;
  }): void {
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO agent_instances
      (id,identity_id,identity_version,display_name,status,container_name,workspace_path,state_path,telegram_topic_id,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(input.id, input.identityId, input.identityVersion, input.displayName,
      "provisioning", input.containerName, input.workspacePath, input.statePath, input.topicId ?? null, now, now);
    this.events.emit("change");
  }

  getOpenCodePassword(id: string): string {
    const selectPassword = db.prepare("SELECT opencode_password FROM agent_instances WHERE id = ?");
    const row = selectPassword.get(id) as { opencode_password: string | null } | undefined;
    if (!row) throw new Error("Agent not found");
    if (row.opencode_password) return row.opencode_password;

    const password = crypto.randomBytes(32).toString("base64url");
    db.prepare("UPDATE agent_instances SET opencode_password = ? WHERE id = ? AND opencode_password IS NULL")
      .run(password, id);
    const saved = selectPassword.get(id) as { opencode_password: string | null } | undefined;
    if (!saved?.opencode_password) throw new Error("Could not persist OpenCode password");
    return saved.opencode_password;
  }

  update(id: string, fields: Partial<Pick<AgentInstance, "status" | "containerId" | "opencodeUrl" | "displayName">>): void {
    const columns: string[] = [];
    const values: unknown[] = [];
    for (const [key, value] of Object.entries(fields)) {
      const column = ({
        status: "status",
        containerId: "container_id",
        opencodeUrl: "opencode_url",
        displayName: "display_name"
      } as const)[key as keyof typeof fields];
      if (column) { columns.push(`${column} = ?`); values.push(value ?? null); }
    }
    if (!columns.length) return;
    columns.push("updated_at = ?");
    values.push(new Date().toISOString(), id);
    const result = db.prepare(`UPDATE agent_instances SET ${columns.join(", ")} WHERE id = ?`).run(...values);
    if (result.changes > 0) this.events.emit("change");
  }

  updateContainerStatus(containerId: string, status: AgentStatus): boolean {
    const result = db.prepare(`UPDATE agent_instances SET status = ?, updated_at = ?
      WHERE container_id = ? AND status != ? AND NOT (status = 'idle' AND ? != 'running')`)
      .run(status, new Date().toISOString(), containerId, status, status);
    if (result.changes > 0) this.events.emit("change");
    return result.changes > 0;
  }

  get(id: string): AgentInstance | undefined {
    const row = db.prepare("SELECT * FROM agent_instances WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? this.map(row) : undefined;
  }
  getByTopic(topicId: string): AgentInstance | undefined {
    const row = db.prepare("SELECT * FROM agent_instances WHERE telegram_topic_id = ?").get(topicId) as Record<string, unknown> | undefined;
    return row ? this.map(row) : undefined;
  }
  list(): AgentInstance[] {
    return (db.prepare("SELECT * FROM agent_instances ORDER BY created_at DESC").all() as Record<string, unknown>[]).map(r => this.map(r));
  }
  remove(id: string): void {
    const result = db.prepare("DELETE FROM agent_instances WHERE id = ?").run(id);
    if (result.changes > 0) this.events.emit("change");
  }

  private map(row: Record<string, unknown>): AgentInstance {
    if (!isAgentStatus(row.status)) {
      throw new Error(`Unknown agent status '${String(row.status)}'`);
    }
    return {
      id: String(row.id), identityId: String(row.identity_id), identityVersion: String(row.identity_version),
      displayName: String(row.display_name), status: row.status,
      containerId: row.container_id ? String(row.container_id) : undefined,
      containerName: String(row.container_name),
      telegramTopicId: row.telegram_topic_id ? String(row.telegram_topic_id) : undefined,
      opencodeUrl: row.opencode_url ? String(row.opencode_url) : undefined,
      createdAt: String(row.created_at)
    };
  }
}

import { db } from "../db.js";
import type { OpenCodePermissionRequest } from "../opencode/client.js";

export interface PendingAgentPermission {
  agentId: string;
  permissionId: string;
  sessionId: string;
  channelId: string;
  threadTs?: string;
  permission: string;
  patterns: string[];
  always: string[];
  metadata: Record<string, unknown>;
  message?: string;
  status: "pending" | "answering" | "answered";
}

export class AgentPermissionRegistry {
  private readonly getPermission = db.prepare(`SELECT * FROM agent_permissions
    WHERE agent_id = ? AND permission_id = ?`);

  constructor() {
    db.prepare(`UPDATE agent_permissions SET status = 'pending', updated_at = ?
      WHERE status = 'answering'`).run(new Date().toISOString());
  }

  create(agentId: string, channelId: string, request: OpenCodePermissionRequest): boolean {
    const now = new Date().toISOString();
    return db.prepare(`INSERT OR IGNORE INTO agent_permissions
      (agent_id,permission_id,session_id,channel_id,permission,patterns_json,always_json,metadata_json,message,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,'pending',?,?)`).run(
      agentId,
      request.id,
      request.sessionID,
      channelId,
      request.permission,
      JSON.stringify(request.patterns),
      JSON.stringify(request.always),
      JSON.stringify(request.metadata),
      request.message ?? null,
      now,
      now
    ).changes > 0;
  }

  get(agentId: string, permissionId: string): PendingAgentPermission | undefined {
    const row = this.getPermission.get(agentId, permissionId) as Record<string, unknown> | undefined;
    return row ? this.map(row) : undefined;
  }

  getByThread(channelId: string, threadTs: string): PendingAgentPermission | undefined {
    const row = db.prepare(`SELECT * FROM agent_permissions
      WHERE channel_id = ? AND thread_ts = ? AND status IN ('pending', 'answering')`)
      .get(channelId, threadTs) as Record<string, unknown> | undefined;
    return row ? this.map(row) : undefined;
  }

  listUndelivered(agentId: string): PendingAgentPermission[] {
    const rows = db.prepare(`SELECT * FROM agent_permissions
      WHERE agent_id = ? AND thread_ts IS NULL AND status = 'pending' ORDER BY created_at`)
      .all(agentId) as Record<string, unknown>[];
    return rows.map(row => this.map(row));
  }

  setThreadTs(agentId: string, permissionId: string, threadTs: string): void {
    const result = db.prepare(`UPDATE agent_permissions SET thread_ts = ?, updated_at = ?
      WHERE agent_id = ? AND permission_id = ? AND status = 'pending' AND thread_ts IS NULL`)
      .run(threadTs, new Date().toISOString(), agentId, permissionId);
    if (result.changes !== 1) throw new Error("Could not save the Slack thread for the pending permission");
  }

  claim(agentId: string, permissionId: string): PendingAgentPermission | undefined {
    const claimPermission = db.transaction(() => {
      const current = this.get(agentId, permissionId);
      if (!current || current.status !== "pending" || !current.threadTs) return undefined;
      const result = db.prepare(`UPDATE agent_permissions SET status = 'answering', updated_at = ?
        WHERE agent_id = ? AND permission_id = ? AND status = 'pending'`)
        .run(new Date().toISOString(), agentId, permissionId);
      return result.changes === 1 ? this.get(agentId, permissionId) : undefined;
    });
    return claimPermission();
  }

  markReplied(agentId: string, permissionId: string): void {
    const result = db.prepare(`UPDATE agent_permissions SET status = 'answered', patterns_json = '[]',
      always_json = '[]', metadata_json = '{}', message = NULL, updated_at = ?
      WHERE agent_id = ? AND permission_id = ? AND status = 'answering'`)
      .run(new Date().toISOString(), agentId, permissionId);
    if (result.changes !== 1) throw new Error("Could not mark the agent permission as answered");
  }

  release(agentId: string, permissionId: string): void {
    db.prepare(`UPDATE agent_permissions SET status = 'pending', updated_at = ?
      WHERE agent_id = ? AND permission_id = ? AND status = 'answering'`)
      .run(new Date().toISOString(), agentId, permissionId);
  }

  private map(row: Record<string, unknown>): PendingAgentPermission {
    return {
      agentId: String(row.agent_id),
      permissionId: String(row.permission_id),
      sessionId: String(row.session_id),
      channelId: String(row.channel_id),
      threadTs: row.thread_ts ? String(row.thread_ts) : undefined,
      permission: String(row.permission),
      patterns: JSON.parse(String(row.patterns_json)) as string[],
      always: JSON.parse(String(row.always_json)) as string[],
      metadata: JSON.parse(String(row.metadata_json)) as Record<string, unknown>,
      message: row.message ? String(row.message) : undefined,
      status: String(row.status) as PendingAgentPermission["status"]
    };
  }
}

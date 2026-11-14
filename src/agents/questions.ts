import { db } from "../db.js";
import type { OpenCodeQuestion } from "../opencode/client.js";

export interface PendingAgentQuestion {
  agentId: string;
  questionId: string;
  sessionId: string;
  channelId: string;
  threadTs?: string;
  questions: OpenCodeQuestion[];
  status: "pending" | "answering" | "answered";
}

export class AgentQuestionRegistry {
  private readonly insertQuestion = db.prepare(`INSERT OR IGNORE INTO agent_questions
    (agent_id,question_id,session_id,channel_id,questions_json,status,created_at,updated_at)
    VALUES(?,?,?,?,?,'pending',?,?)`);
  private readonly getQuestion = db.prepare(`SELECT * FROM agent_questions
    WHERE agent_id = ? AND question_id = ?`);

  constructor() {
    db.prepare(`UPDATE agent_questions SET status = 'pending', updated_at = ?
      WHERE status = 'answering'`).run(new Date().toISOString());
  }

  create(question: PendingAgentQuestion): boolean {
    const now = new Date().toISOString();
    return this.insertQuestion.run(
      question.agentId,
      question.questionId,
      question.sessionId,
      question.channelId,
      JSON.stringify(question.questions),
      now,
      now
    ).changes > 0;
  }

  get(agentId: string, questionId: string): PendingAgentQuestion | undefined {
    const row = this.getQuestion.get(agentId, questionId) as Record<string, unknown> | undefined;
    return row ? this.map(row) : undefined;
  }

  getByThread(channelId: string, threadTs: string): PendingAgentQuestion | undefined {
    const row = db.prepare(`SELECT * FROM agent_questions
      WHERE channel_id = ? AND thread_ts = ? AND status IN ('pending', 'answering')`)
      .get(channelId, threadTs) as Record<string, unknown> | undefined;
    return row ? this.map(row) : undefined;
  }

  listUndelivered(agentId: string): PendingAgentQuestion[] {
    const rows = db.prepare(`SELECT * FROM agent_questions
      WHERE agent_id = ? AND thread_ts IS NULL AND status = 'pending' ORDER BY created_at`)
      .all(agentId) as Record<string, unknown>[];
    return rows.map(row => this.map(row));
  }

  setThreadTs(agentId: string, questionId: string, threadTs: string): void {
    const result = db.prepare(`UPDATE agent_questions SET thread_ts = ?, updated_at = ?
      WHERE agent_id = ? AND question_id = ? AND status = 'pending' AND thread_ts IS NULL`)
      .run(threadTs, new Date().toISOString(), agentId, questionId);
    if (result.changes !== 1) throw new Error("Could not save the Slack thread for the pending question");
  }

  claim(agentId: string, questionId: string): PendingAgentQuestion | undefined {
    const claimQuestion = db.transaction(() => {
      const current = this.get(agentId, questionId);
      if (!current || current.status !== "pending" || !current.threadTs) return undefined;
      const result = db.prepare(`UPDATE agent_questions SET status = 'answering', updated_at = ?
        WHERE agent_id = ? AND question_id = ? AND status = 'pending'`)
        .run(new Date().toISOString(), agentId, questionId);
      return result.changes === 1 ? this.get(agentId, questionId) : undefined;
    });
    return claimQuestion();
  }

  markAnswered(agentId: string, questionId: string): void {
    const result = db.prepare(`UPDATE agent_questions SET status = 'answered', questions_json = '[]', updated_at = ?
      WHERE agent_id = ? AND question_id = ? AND status = 'answering'`)
      .run(new Date().toISOString(), agentId, questionId);
    if (result.changes !== 1) throw new Error("Could not mark the agent question as answered");
  }

  release(agentId: string, questionId: string): void {
    db.prepare(`UPDATE agent_questions SET status = 'pending', updated_at = ?
      WHERE agent_id = ? AND question_id = ? AND status = 'answering'`)
      .run(new Date().toISOString(), agentId, questionId);
  }

  private map(row: Record<string, unknown>): PendingAgentQuestion {
    return {
      agentId: String(row.agent_id),
      questionId: String(row.question_id),
      sessionId: String(row.session_id),
      channelId: String(row.channel_id),
      threadTs: row.thread_ts ? String(row.thread_ts) : undefined,
      questions: JSON.parse(String(row.questions_json)) as OpenCodeQuestion[],
      status: String(row.status) as PendingAgentQuestion["status"]
    };
  }
}

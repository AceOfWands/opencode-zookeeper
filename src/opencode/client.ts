export interface OpenCodeSession {
  id: string;
  title?: string;
  createdAt?: string | number;
  time?: { created?: number; updated?: number };
  model?: {
    id: string;
    providerID: string;
    variant?: string;
  };
}
export interface OpenCodeSessionResponse { data: OpenCodeSession }
export interface OpenCodeSessionsResponse {
  data?: OpenCodeSession[];
  items?: OpenCodeSession[];
  sessions?: OpenCodeSession[];
  cursor?: { next?: string; previous?: string };
}
export interface OpenCodeMessage { info?: { id?: string; role?: string }; parts?: Array<{ type?: string; text?: string }> }
export interface OpenCodeModel { id?: string; name?: string }
export interface OpenCodeProvider { id: string; name: string; models?: Record<string, OpenCodeModel> }
export interface OpenCodeProviderList {
  all: OpenCodeProvider[];
  connected: string[];
}
export interface OpenCodeProviderAuthMethod {
  type: "oauth" | "api";
  label: string;
}
export interface OpenCodeOAuthAuthorization {
  url: string;
  method: "auto" | "code";
  instructions: string;
}
export interface OpenCodeQuestion {
  header?: string;
  question: string;
  options: Array<{ label: string; description?: string }>;
  multiple?: boolean;
  custom?: boolean;
}
export interface OpenCodeQuestionRequest {
  id: string;
  sessionID: string;
  questions: OpenCodeQuestion[];
}
export interface OpenCodePermissionRequest {
  id: string;
  sessionID: string;
  permission: string;
  patterns: string[];
  metadata: Record<string, unknown>;
  always: string[];
  message?: string;
  tool?: { messageID: string; callID: string };
}
export type OpenCodePermissionReply = "once" | "always" | "reject";
export interface OpenCodeEvent {
  type: string;
  properties: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isOpenCodeQuestionRequest(value: unknown): value is OpenCodeQuestionRequest {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.sessionID !== "string" ||
      !Array.isArray(value.questions) || value.questions.length === 0) return false;
  return value.questions.every(question =>
    isRecord(question) && typeof question.question === "string" && Array.isArray(question.options) &&
    question.options.every(option => isRecord(option) && typeof option.label === "string")
  );
}

export function isOpenCodePermissionRequest(value: unknown): value is OpenCodePermissionRequest {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.sessionID !== "string" ||
      typeof value.permission !== "string" || !Array.isArray(value.patterns) ||
      !value.patterns.every(pattern => typeof pattern === "string") ||
      !Array.isArray(value.always) || !value.always.every(pattern => typeof pattern === "string") ||
      !isRecord(value.metadata)) return false;
  if (value.message !== undefined && typeof value.message !== "string") return false;
  if (value.tool !== undefined &&
      (!isRecord(value.tool) || typeof value.tool.messageID !== "string" || typeof value.tool.callID !== "string")) {
    return false;
  }
  return true;
}

export class OpenCodeClient {
  constructor(private readonly baseUrl: string, private readonly password: string) {}

  private async request<T>(method: string, route: string, body?: unknown): Promise<T> {
    const auth = Buffer.from(`opencode:${this.password}`).toString("base64");
    const response = await fetch(`${this.baseUrl}${route}`, {
      method,
      headers: {
        Authorization: `Basic ${auth}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" })
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(120_000)
    });
    const responseText = await response.text().catch(() => "");
    if (!response.ok) {
      throw new Error(`OpenCode ${method} ${route} failed (${response.status}): ${responseText.slice(0, 1000)}`);
    }
    if (response.status === 204 || responseText.trim() === "") return undefined as T;
    try {
      return JSON.parse(responseText) as T;
    } catch {
      throw new Error(`OpenCode ${method} ${route} returned non-JSON content (${response.status})`);
    }
  }

  health(): Promise<{ healthy: boolean; version: string }> {
    return this.request("GET", "/global/health");
  }
  providers(): Promise<OpenCodeProviderList> {
    return this.request("GET", "/provider");
  }
  providerAuthMethods(): Promise<Record<string, OpenCodeProviderAuthMethod[]>> {
    return this.request("GET", "/provider/auth");
  }
  authorizeProviderOAuth(providerId: string, method: number): Promise<OpenCodeOAuthAuthorization | undefined> {
    return this.request("POST", `/provider/${encodeURIComponent(providerId)}/oauth/authorize`, { method });
  }
  providerOAuthCallback(providerId: string, method: number, code?: string): Promise<boolean> {
    return this.request("POST", `/provider/${encodeURIComponent(providerId)}/oauth/callback`, {
      method,
      ...(code === undefined ? {} : { code })
    });
  }
  createSession(title: string): Promise<OpenCodeSession> {
    return this.request("POST", "/session", { title });
  }
  session(sessionId: string): Promise<OpenCodeSessionResponse> {
    return this.request("GET", `/api/session/${encodeURIComponent(sessionId)}`);
  }
  async selectSession(sessionId: string): Promise<OpenCodeSession> {
    const response = await this.request<OpenCodeSessionResponse>("GET", `/api/session/${encodeURIComponent(sessionId)}`);
    return response.data;
  }
  sessions(limit = 100, cursor?: string, search?: string): Promise<OpenCodeSessionsResponse> {
    const params = new URLSearchParams({ limit: String(limit), order: "desc" });
    if (cursor) params.set("cursor", cursor);
    if (search?.trim()) params.set("search", search.trim());
    return this.request("GET", `/api/session?${params.toString()}`);
  }
  renameSession(sessionId: string, title: string): Promise<void> {
    return this.request("PATCH", `/api/session/${encodeURIComponent(sessionId)}`, { title });
  }
  switchSessionModel(sessionId: string, providerId: string, modelId: string): Promise<void> {
    return this.request("POST", `/api/session/${encodeURIComponent(sessionId)}/model`, {
      model: { providerID: providerId, id: modelId }
    });
  }
  prompt(sessionId: string, text: string): Promise<OpenCodeMessage> {
    return this.request("POST", `/session/${encodeURIComponent(sessionId)}/message`, {
      parts: [{ type: "text", text }]
    });
  }
  promptAsync(sessionId: string, text: string): Promise<void> {
    return this.request("POST", `/session/${encodeURIComponent(sessionId)}/prompt_async`, {
      parts: [{ type: "text", text }]
    });
  }
  abortSession(sessionId: string): Promise<void> {
    return this.request("POST", `/session/${encodeURIComponent(sessionId)}/abort`);
  }
  messages(sessionId: string, limit = 20): Promise<OpenCodeMessage[]> {
    return this.request("GET", `/session/${encodeURIComponent(sessionId)}/message?limit=${limit}`);
  }
  replyQuestion(questionId: string, answers: string[][]): Promise<boolean> {
    return this.request("POST", `/question/${encodeURIComponent(questionId)}/reply`, { answers });
  }
  replyPermission(sessionId: string, permissionId: string, reply: OpenCodePermissionReply): Promise<boolean> {
    return this.request(
      "POST",
      `/session/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(permissionId)}`,
      { response: reply }
    );
  }
  async *events(signal: AbortSignal): AsyncGenerator<OpenCodeEvent> {
    const auth = Buffer.from(`opencode:${this.password}`).toString("base64");
    const response = await fetch(`${this.baseUrl}/event`, {
      headers: { Authorization: `Basic ${auth}` },
      signal
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`OpenCode GET /event failed (${response.status}): ${detail.slice(0, 1000)}`);
    }
    if (!response.body) throw new Error("OpenCode GET /event returned no response body");

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let dataLines: string[] = [];
    const parseEvent = (data: string[]): OpenCodeEvent | undefined => {
      if (data.length === 0) return undefined;
      const parsed: unknown = JSON.parse(data.join("\n"));
      if (!isRecord(parsed)) throw new Error("OpenCode event is not a JSON object");
      const payload = isRecord(parsed.payload) ? parsed.payload : parsed;
      if (typeof payload.type !== "string" || !isRecord(payload.properties)) return undefined;
      return { type: payload.type, properties: payload.properties };
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (line === "") {
            const event = parseEvent(dataLines);
            dataLines = [];
            if (event) yield event;
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trimStart());
          }
        }
        if (done) {
          if (buffer.startsWith("data:")) dataLines.push(buffer.slice(5).trimStart());
          const event = parseEvent(dataLines);
          if (event) yield event;
          return;
        }
      }
    } finally {
      if (!signal.aborted) await reader.cancel();
    }
  }
  async waitForHealth(timeoutMs = 600_000, delayMs = 1500): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let last: unknown;
    do {
      try {
        const health = await this.health();
        if (health.healthy) return;
      } catch (error) { last = error; }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise(resolve => setTimeout(resolve, Math.min(delayMs, remaining)));
    } while (Date.now() < deadline);
    throw new Error(`OpenCode did not become healthy within ${timeoutMs}ms${last ? `: ${String(last)}` : ""}`);
  }
  static extractText(message: OpenCodeMessage): string {
    return (message.parts ?? [])
      .filter(part => part.type === "text" && typeof part.text === "string")
      .map(part => part.text)
      .join("\n").trim();
  }
}

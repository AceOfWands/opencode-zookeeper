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
export interface OpenCodeMessage {
  info?: {
    id?: string;
    role?: string;
    model?: OpenCodePromptModel;
    error?: unknown;
    tokens?: {
      input?: number;
      inputTokens?: number;
      output?: number;
      outputTokens?: number;
      cache?: { read?: number; write?: number };
    };
    usage?: {
      input?: number;
      inputTokens?: number;
      output?: number;
      outputTokens?: number;
      cachedInputTokens?: number;
    };
  };
  parts?: Array<{ type?: string; text?: string }>;
}
export interface OpenCodeModel {
  id?: string;
  name?: string;
  limit?: {
    context?: number;
    output?: number;
  };
  context_window?: number;
  contextWindow?: number;
}
export interface OpenCodePromptModel { providerID: string; modelID: string }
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

export type OpenCodeApiVersion = "v1" | "v2";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class OpenCodeInteractionError extends Error {
  constructor(error: unknown) {
    const authError = isRecord(error) && error.name === "ProviderAuthError";
    const accessError = isRecord(error) && error.name === "APIError" && isRecord(error.data)
      && (error.data.statusCode === 401 || error.data.statusCode === 403);
    const providerId = authError && isRecord(error.data) && typeof error.data.providerID === "string"
      && /^[a-zA-Z0-9._-]+$/.test(error.data.providerID) ? error.data.providerID : undefined;
    super(authError
      ? `OpenCode could not authenticate the${providerId ? ` '${providerId}'` : ""} provider. Authorize it with /agent_oauth${providerId ? ` authorize ${providerId}` : " providers"} or select another model with /models.`
      : accessError
        ? "The model provider rejected the request. Check its credentials and model access with /agent_oauth providers, or select another model with /models."
      : "OpenCode reported an error while processing the request. Check the provider configuration and OpenCode logs.");
    this.name = "OpenCodeInteractionError";
  }
}

function isOpenCodeSession(value: unknown): value is OpenCodeSession {
  return isRecord(value) && typeof value.id === "string";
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
  apiVersion: OpenCodeApiVersion | undefined;
  private apiVersionPromise: Promise<OpenCodeApiVersion> | undefined;

  constructor(private readonly baseUrl: string, private readonly password: string) {}

  get supportsV1(): boolean {
    return this.apiVersion === "v1";
  }

  get supportsV2(): boolean {
    return this.apiVersion === "v2";
  }

  private authHeader(): string {
    return `Basic ${Buffer.from(`opencode:${this.password}`).toString("base64")}`;
  }

  private async request<T>(method: string, route: string, body?: unknown): Promise<T> {
    const response = await fetch(`${this.baseUrl}${route}`, {
      method,
      headers: {
        Authorization: this.authHeader(),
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

  private classifyApiInfo(value: unknown): OpenCodeApiVersion | undefined {
    if (!isRecord(value)) return undefined;
    for (const key of ["apiVersion", "api", "apiType", "type"]) {
      const candidate = value[key];
      if (typeof candidate === "string") {
        const normalized = candidate.trim().toLowerCase();
        if (normalized === "v1" || normalized === "1" || normalized === "one") return "v1";
        if (normalized === "v2" || normalized === "2" || normalized === "two") return "v2";
      }
    }
    if (value.supportsV2 === true) return "v2";
    if (value.supportsV1 === true) return "v1";
    if (typeof value.version === "string") {
      const normalized = value.version.trim().toLowerCase();
      if (normalized === "v1" || normalized.startsWith("1.")) return "v1";
      if (normalized === "v2" || normalized.startsWith("2.")) return "v2";
    }
    return undefined;
  }

  private async detectApiVersion(): Promise<OpenCodeApiVersion> {
    if (this.apiVersion) return this.apiVersion;
    if (!this.apiVersionPromise) {
      this.apiVersionPromise = (async () => {
        try {
          await this.request<unknown>("GET", "/api/info");
          this.apiVersion = "v2";
          return this.apiVersion;
        } catch {
          // Legacy servers may not expose the v2 info route.
        }

        try {
          const legacy = await this.request<unknown>("GET", "/info");
          this.apiVersion = this.classifyApiInfo(legacy) ?? "v1";
        } catch {
          this.apiVersion = "v1";
        }
        return this.apiVersion;
      })();
    }
    return await this.apiVersionPromise;
  }

  private isVersionSensitiveRoute(route: string): boolean {
    return route === "/info"
      || route === "/api/info"
      || route === "/global/health"
      || route === "/event"
      || route.startsWith("/api/question/")
      || route.startsWith("/question/")
      || route === "/session"
      || route.startsWith("/session/")
      || route === "/api/session"
      || route.startsWith("/api/session/");
  }

  private async ensureApiVersion(route: string): Promise<OpenCodeApiVersion | undefined> {
    if (!this.isVersionSensitiveRoute(route)) return this.apiVersion;
    return await this.detectApiVersion();
  }

  getApiVersion(): Promise<OpenCodeApiVersion> {
    return this.detectApiVersion();
  }

  async info(): Promise<unknown> {
    try {
      const value = await this.request<unknown>("GET", "/api/info");
      this.apiVersion = "v2";
      this.apiVersionPromise = Promise.resolve(this.apiVersion);
      return value;
    } catch (error) {
      try {
        const value = await this.request<unknown>("GET", "/info");
        this.apiVersion = this.classifyApiInfo(value) ?? "v1";
        this.apiVersionPromise = Promise.resolve(this.apiVersion);
        return value;
      } catch {
        throw error;
      }
    }
  }

  async health(): Promise<{ healthy: boolean; version: string }> {
    await this.ensureApiVersion("/global/health");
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
  async createSession(title: string): Promise<OpenCodeSession> {
    const version = await this.ensureApiVersion("/session");
    const route = version === "v2" ? "/api/session" : "/session";
    return this.request("POST", route, { title });
  }
  async session(sessionId: string): Promise<OpenCodeSessionResponse> {
    const encodedId = encodeURIComponent(sessionId);
    const version = await this.ensureApiVersion(`/api/session/${encodedId}`);
    const route = version === "v2"
      ? `/api/session/${encodedId}`
      : `/session/${encodedId}`;
    const response = await this.request<unknown>("GET", route);
    if (isRecord(response) && isOpenCodeSession(response.data)) return { data: response.data };
    if (isOpenCodeSession(response)) return { data: response };
    throw new Error(`OpenCode GET ${route} returned an invalid session`);
  }
  async selectSession(sessionId: string): Promise<OpenCodeSession> {
    return (await this.session(sessionId)).data;
  }
  async sessions(limit = 100, cursor?: string, search?: string): Promise<OpenCodeSessionsResponse> {
    const params = new URLSearchParams({ limit: String(limit), order: "desc" });
    if (cursor) params.set("cursor", cursor);
    if (search?.trim()) params.set("search", search.trim());
    const version = await this.ensureApiVersion("/api/session");
    const baseRoute = version === "v2" ? "/api/session" : "/session";
    const response = await this.request<OpenCodeSession[] | OpenCodeSessionsResponse>(
      "GET", `${baseRoute}?${params.toString()}`
    );
    return Array.isArray(response) ? { data: response } : response;
  }
  async renameSession(sessionId: string, title: string): Promise<void> {
    const encodedId = encodeURIComponent(sessionId);
    const version = await this.ensureApiVersion(`/api/session/${encodedId}`);
    const route = version === "v2"
      ? `/api/session/${encodedId}`
      : `/session/${encodedId}`;
    return this.request("PATCH", route, { title });
  }
  async forkSession(sessionId: string): Promise<OpenCodeSession> {
    const encodedId = encodeURIComponent(sessionId);
    const version = await this.ensureApiVersion(`/api/session/${encodedId}/fork`);
    const route = version === "v2"
      ? `/api/session/${encodedId}/fork`
      : `/session/${encodedId}/fork`;
    const response = await this.request<unknown>("POST", route, {});
    if (isRecord(response) && isOpenCodeSession(response.data)) return response.data;
    if (isOpenCodeSession(response)) return response;
    throw new Error(`OpenCode POST ${route} returned an invalid forked session`);
  }
  async deleteSession(sessionId: string): Promise<void> {
    const encodedId = encodeURIComponent(sessionId);
    const version = await this.ensureApiVersion(`/api/session/${encodedId}`);
    const route = version === "v2" ? `/api/session/${encodedId}` : `/session/${encodedId}`;
    const result = await this.request<unknown>("DELETE", route);
    if (result === false || (isRecord(result) && result.data === false)) {
      throw new Error(`OpenCode DELETE ${route} did not delete the session`);
    }
  }
  async compactSession(sessionId: string, model?: OpenCodePromptModel): Promise<void> {
    const encodedId = encodeURIComponent(sessionId);
    const version = await this.ensureApiVersion(`/api/session/${encodedId}/compact`);
    if (version === "v2") {
      await this.request("POST", `/api/session/${encodedId}/compact`, {});
      return;
    }
    if (!model) throw new Error("A model is required to compact a legacy OpenCode session");
    const route = `/session/${encodedId}/summarize`;
    const result = await this.request<unknown>("POST", route, model);
    if (result === false || (isRecord(result) && result.data === false)) {
      throw new Error(`OpenCode POST ${route} did not compact the session`);
    }
  }
  async switchSessionModel(sessionId: string, providerId: string, modelId: string): Promise<void> {
    const encodedId = encodeURIComponent(sessionId);
    const version = await this.ensureApiVersion(`/api/session/${encodedId}/model`);
    if (version !== "v2") throw new Error("OpenCode v1 does not support switching the session model via API");
    return this.request("POST", `/api/session/${encodedId}/model`, {
      model: { providerID: providerId, id: modelId }
    });
  }
  async prompt(sessionId: string, text: string, model?: OpenCodePromptModel): Promise<OpenCodeMessage> {
    const encodedId = encodeURIComponent(sessionId);
    const version = await this.ensureApiVersion(`/api/session/${encodedId}/prompt`);
    if (version === "v2") {
      const response = await this.request<{ data?: OpenCodeMessage } | OpenCodeMessage>(
        "POST",
        `/api/session/${encodedId}/prompt`,
        { text }
      );
      return "data" in response && response.data ? response.data : response as OpenCodeMessage;
    }
    return this.request("POST", `/session/${encodedId}/message`, {
      ...(model ? { model } : {}),
      parts: [{ type: "text", text }]
    });
  }
  async promptAsync(sessionId: string, text: string, model?: OpenCodePromptModel): Promise<void> {
    const encodedId = encodeURIComponent(sessionId);
    const version = await this.ensureApiVersion(`/api/session/${encodedId}/prompt`);
    if (version === "v2") {
      await this.request("POST", `/api/session/${encodedId}/prompt`, { text });
      return;
    }
    return this.request("POST", `/session/${encodedId}/prompt_async`, {
      ...(model ? { model } : {}),
      parts: [{ type: "text", text }]
    });
  }
  async abortSession(sessionId: string): Promise<void> {
    const encodedId = encodeURIComponent(sessionId);
    const version = await this.ensureApiVersion(`/api/session/${encodedId}/interrupt`);
    const route = version === "v2"
      ? `/api/session/${encodedId}/interrupt`
      : `/session/${encodedId}/abort`;
    return this.request("POST", route);
  }
  async messages(sessionId: string, limit?: number): Promise<OpenCodeMessage[]> {
    const encodedId = encodeURIComponent(sessionId);
    const version = await this.ensureApiVersion(`/api/session/${encodedId}/message`);
    const baseRoute = version === "v2"
      ? `/api/session/${encodedId}/message`
      : `/session/${encodedId}/message`;
    return this.request("GET", limit === undefined ? baseRoute : `${baseRoute}?limit=${limit}`);
  }
  async replyQuestion(questionId: string, answers: string[][]): Promise<boolean> {
    const encodedId = encodeURIComponent(questionId);
    const version = this.apiVersion ?? "v1";
    const route = version === "v2"
      ? `/api/question/${encodedId}/reply`
      : `/question/${encodedId}/reply`;
    return this.request("POST", route, { answers });
  }
  async replyPermission(sessionId: string, permissionId: string, reply: OpenCodePermissionReply): Promise<boolean> {
    const encodedSessionId = encodeURIComponent(sessionId);
    const encodedPermissionId = encodeURIComponent(permissionId);
    const version = this.apiVersion ?? "v1";
    const route = version === "v2"
      ? `/api/session/${encodedSessionId}/permission/${encodedPermissionId}/reply`
      : `/session/${encodedSessionId}/permissions/${encodedPermissionId}`;
    return this.request(
      "POST",
      route,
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
  static extractContextUsage(message: OpenCodeMessage): number | undefined {
    const info = message.info;
    if (!info) return undefined;
    const candidates = [
      info.tokens?.inputTokens,
      info.tokens?.input,
      info.usage?.inputTokens,
      info.usage?.input,
      info.usage?.cachedInputTokens
    ];
    const value = candidates.find(candidate => typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0);
    return value;
  }
}

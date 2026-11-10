export interface OpenCodeSession { id: string; title?: string }
export interface OpenCodeMessage { info?: { id?: string; role?: string }; parts?: Array<{ type?: string; text?: string }> }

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
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`OpenCode ${method} ${route} failed (${response.status}): ${detail.slice(0, 1000)}`);
    }
    if (response.status === 204) return undefined as T;
    return await response.json() as T;
  }

  health(): Promise<{ healthy: boolean; version: string }> {
    return this.request("GET", "/global/health");
  }
  createSession(title: string): Promise<OpenCodeSession> {
    return this.request("POST", "/session", { title });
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
  messages(sessionId: string, limit = 20): Promise<OpenCodeMessage[]> {
    return this.request("GET", `/session/${encodeURIComponent(sessionId)}/message?limit=${limit}`);
  }
  async waitForHealth(attempts = 40, delayMs = 1500): Promise<void> {
    let last: unknown;
    for (let i = 0; i < attempts; i++) {
      try {
        const health = await this.health();
        if (health.healthy) return;
      } catch (error) { last = error; }
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
    throw new Error(`OpenCode did not become healthy: ${String(last)}`);
  }
  static extractText(message: OpenCodeMessage): string {
    return (message.parts ?? [])
      .filter(part => part.type === "text" && typeof part.text === "string")
      .map(part => part.text)
      .join("\n").trim();
  }
}

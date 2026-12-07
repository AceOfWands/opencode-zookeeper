import { expect, it, vi } from "vitest";
import { OpenCodeClient, OpenCodeInteractionError } from "../src/opencode/client.js";

it("extracts context usage from supported OpenCode token fields", () => {
  expect(OpenCodeClient.extractContextUsage({
    info: { role: "assistant", tokens: { input: 42000, output: 1200 } }
  })).toBe(42000);
  expect(OpenCodeClient.extractContextUsage({
    info: { role: "assistant", usage: { inputTokens: 55000, outputTokens: 900 } }
  })).toBe(55000);
  expect(OpenCodeClient.extractContextUsage({
    info: { role: "assistant" }
  })).toBeUndefined();
});

it.each([401, 403])("reports provider API access errors without exposing response details (%s)", statusCode => {
  const error = new OpenCodeInteractionError({
    name: "APIError", data: { statusCode, message: "private details", responseBody: "secret" }
  });
  expect(error.message).toContain("Check its credentials and model access");
  expect(error.message).not.toContain("private details");
  expect(error.message).not.toContain("secret");
});

it.each(["v1", "v2"] as const)("requests session compaction using the %s API", async version => {
  const fetchMock = vi.fn(async () => new Response(version === "v1" ? "true" : '{"data":{}}'));
  vi.stubGlobal("fetch", fetchMock);
  try {
    const client = new OpenCodeClient("http://localhost", "password");
    client.apiVersion = version;
    await client.compactSession("session/1", { providerID: "provider", modelID: "model" });
    expect(fetchMock).toHaveBeenCalledWith(
      `http://localhost${version === "v2" ? "/api/session/session%2F1/compact" : "/session/session%2F1/summarize"}`,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify(version === "v2" ? {} : { providerID: "provider", modelID: "model" })
      })
    );
    if (version === "v1") {
      fetchMock.mockResolvedValueOnce(new Response("false"));
      await expect(client.compactSession("session/1", { providerID: "provider", modelID: "model" }))
        .rejects.toThrow("did not compact");
      await expect(client.compactSession("session/1")).rejects.toThrow("model is required");
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each(["v1", "v2"] as const)("deletes an encoded session using the %s API and rejects a false result", async version => {
  const fetchMock = vi.fn(async () => new Response("true", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  try {
    const client = new OpenCodeClient("http://localhost", "password");
    client.apiVersion = version;
    await client.deleteSession("session/1");
    expect(fetchMock).toHaveBeenCalledWith(
      `http://localhost${version === "v2" ? "/api" : ""}/session/session%2F1`,
      expect.objectContaining({ method: "DELETE" })
    );
    fetchMock.mockResolvedValueOnce(new Response("false", { status: 200 }));
    await expect(client.deleteSession("session/1")).rejects.toThrow("did not delete");
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each(["v1", "v2"] as const)("forks and returns an encoded session using the %s API", async version => {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(
    version === "v2"
      ? { data: { id: "forked/1", title: "Forked session" } }
      : { id: "forked/1", title: "Forked session" }
  ), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  try {
    const client = new OpenCodeClient("http://localhost", "password");
    client.apiVersion = version;
    await expect(client.forkSession("session/1")).resolves.toEqual({
      id: "forked/1",
      title: "Forked session"
    });
    expect(fetchMock).toHaveBeenCalledWith(
      `http://localhost${version === "v2" ? "/api" : ""}/session/session%2F1/fork`,
      expect.objectContaining({ method: "POST", body: "{}" })
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

it("keeps polling for health until the configured timeout", async () => {
  const client = new OpenCodeClient("http://localhost", "password");
  const health = vi.spyOn(client, "health");
  for (let i = 0; i < 45; i++) {
    health.mockResolvedValueOnce({ healthy: false, version: "test" });
  }
  health.mockResolvedValueOnce({ healthy: true, version: "test" });

  await expect(client.waitForHealth(60_000, 0)).resolves.toBeUndefined();
  expect(health).toHaveBeenCalledTimes(46);
});

it("reports when OpenCode does not become healthy before the timeout", async () => {
  const client = new OpenCodeClient("http://localhost", "password");
  const health = vi.spyOn(client, "health").mockResolvedValue({ healthy: false, version: "test" });

  await expect(client.waitForHealth(0, 0)).rejects.toThrow("OpenCode did not become healthy within 0ms");
  expect(health).toHaveBeenCalledOnce();
});

it("prefers v2 when both info endpoints are available, even for concurrent requests", async () => {
  const fetchMock = vi.fn(async (input: unknown) => {
    if (String(input).endsWith("/api/info")) {
      return new Response(JSON.stringify({ version: "1.2.3", pid: 1, urls: [], paths: { tmp: "/tmp" } }));
    }
    return new Response(JSON.stringify({ apiVersion: "v1" }));
  });
  vi.stubGlobal("fetch", fetchMock);
  try {
    const client = new OpenCodeClient("http://localhost", "password");
    await expect(Promise.all([client.getApiVersion(), client.getApiVersion()])).resolves.toEqual(["v2", "v2"]);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(["http://localhost/api/info"]);
    expect(client.supportsV2).toBe(true);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("falls back to legacy info when v2 is unavailable", async () => {
  const fetchMock = vi.fn(async (input: unknown) => String(input).endsWith("/api/info")
    ? new Response("Not found", { status: 404 })
    : new Response(JSON.stringify({ apiVersion: "v1" })));
  vi.stubGlobal("fetch", fetchMock);
  try {
    const client = new OpenCodeClient("http://localhost", "password");
    await expect(client.getApiVersion()).resolves.toBe("v1");
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "http://localhost/api/info", "http://localhost/info"
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("prefers v2 info when requesting server information directly", async () => {
  const fetchMock = vi.fn(async (_input: unknown) => new Response(JSON.stringify({ version: "1.2.3" })));
  vi.stubGlobal("fetch", fetchMock);
  try {
    const client = new OpenCodeClient("http://localhost", "password");
    await expect(client.info()).resolves.toEqual({ version: "1.2.3" });
    expect(client.supportsV2).toBe(true);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(["http://localhost/api/info"]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("uses legacy info when requesting server information and v2 is unavailable", async () => {
  const fetchMock = vi.fn(async (input: unknown) => String(input).endsWith("/api/info")
    ? new Response("Not found", { status: 404 })
    : new Response(JSON.stringify({ apiVersion: "v1" })));
  vi.stubGlobal("fetch", fetchMock);
  try {
    const client = new OpenCodeClient("http://localhost", "password");
    await expect(client.info()).resolves.toEqual({ apiVersion: "v1" });
    expect(client.supportsV1).toBe(true);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "http://localhost/api/info", "http://localhost/info"
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("uses the provider and OAuth endpoints with the selected auth method", async () => {
  const responses: unknown[] = [
    { all: [{ id: "github-copilot", name: "GitHub Copilot" }], default: {}, connected: [] },
    { "github-copilot": [{ type: "oauth", label: "Login with GitHub" }] },
    { url: "https://github.com/login/device", method: "code", instructions: "Enter the device code." },
    true
  ];
  const fetchMock = vi.fn(async (_input: unknown, _init?: unknown) =>
    new Response(JSON.stringify(responses.shift()), { status: 200 })
  );
  vi.stubGlobal("fetch", fetchMock);

  try {
    const client = new OpenCodeClient("http://localhost", "password");
    await client.providers();
    await client.providerAuthMethods();
    await client.authorizeProviderOAuth("github-copilot", 0);
    await client.providerOAuthCallback("github-copilot", 0, "device-code");

    expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual([
      "http://localhost/provider",
      "http://localhost/provider/auth",
      "http://localhost/provider/github-copilot/oauth/authorize",
      "http://localhost/provider/github-copilot/oauth/callback"
    ]);
    expect(JSON.parse(String(fetchMock.mock.calls[2][1] && (fetchMock.mock.calls[2][1] as RequestInit).body)))
      .toEqual({ method: 0 });
    expect(JSON.parse(String(fetchMock.mock.calls[3][1] && (fetchMock.mock.calls[3][1] as RequestInit).body)))
      .toEqual({ method: 0, code: "device-code" });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("searches sessions by title using the API search parameter", async () => {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({
    data: [{ id: "session-1", title: "Research auth", time: { created: 1700000000 } }]
  }), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);

  try {
    const client = new OpenCodeClient("http://localhost", "password");
    client.apiVersion = "v1";
    await client.sessions(100, undefined, "auth");

    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe("http://localhost/session?limit=100&order=desc&search=auth");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("passes the session cursor to the API for the next page", async () => {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({
    data: [{ id: "session-101", title: "One hundred and one", time: { created: 1699999999 } }],
    cursor: { next: "cursor-202", previous: "cursor-100" }
  }), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);

  try {
    const client = new OpenCodeClient("http://localhost", "password");
    client.apiVersion = "v1";
    await client.sessions(100, "cursor-101", "auth");

    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(
      "http://localhost/session?limit=100&order=desc&cursor=cursor-101&search=auth"
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

it("lists sessions ordered descending by creation", async () => {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({
    data: [{ id: "session-1", title: "One", time: { created: 1700000000 } }]
  }), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);

  try {
    const client = new OpenCodeClient("http://localhost", "password");
    client.apiVersion = "v1";
    const result = await client.sessions(100);

    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe("http://localhost/session?limit=100&order=desc");
    expect(result.data?.[0]?.id).toBe("session-1");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("normalizes the legacy session array for session list consumers", async () => {
  const sessions = [
    { id: "session-1", title: "First", time: { created: 1700000000 } },
    { id: "session-2", title: "Second", time: { created: 1700000001 } }
  ];
  const fetchMock = vi.fn(async (input: unknown) => {
    if (String(input).endsWith("/info")) return new Response("Not found", { status: 404 });
    return new Response(JSON.stringify(sessions), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);

  try {
    const client = new OpenCodeClient("http://localhost", "password");
    await expect(client.sessions()).resolves.toEqual({ data: sessions });
    expect(client.apiVersion).toBe("v1");
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe("http://localhost/session?limit=100&order=desc");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("reads the current model from session details", async () => {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({
    data: {
      id: "session-1",
      model: { id: "big-pickle", providerID: "opencode", variant: "default" }
    }
  }), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);

  try {
    const client = new OpenCodeClient("http://localhost", "password");
    client.apiVersion = "v1";
    const result = await client.session("session-1");

    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe("http://localhost/session/session-1");
    expect(result.data.model).toEqual({
      id: "big-pickle",
      providerID: "opencode",
      variant: "default"
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("normalizes legacy session details for both reading and selection", async () => {
  const session = { id: "session-1", title: "Legacy session" };
  const fetchMock = vi.fn(async (input: unknown) => {
    if (String(input).endsWith("/info")) return new Response("Not found", { status: 404 });
    return new Response(JSON.stringify(session), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);

  try {
    const client = new OpenCodeClient("http://localhost", "password");
    await expect(client.session("session-1")).resolves.toEqual({ data: session });
    await expect(client.selectSession("session-1")).resolves.toEqual(session);
    expect(client.supportsV1).toBe(true);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("preserves wrapped v2 session details and rejects malformed responses", async () => {
  const fetchMock = vi.fn(async (input: unknown) => {
    if (String(input).endsWith("/info")) {
      return new Response(JSON.stringify({ apiVersion: "v2" }), { status: 200 });
    }
    return new Response(JSON.stringify({ data: { id: "session-1" } }), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);

  try {
    const client = new OpenCodeClient("http://localhost", "password");
    await expect(client.session("session-1")).resolves.toEqual({ data: { id: "session-1" } });
    await expect(client.selectSession("session-1")).resolves.toEqual({ id: "session-1" });
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe("http://localhost/api/session/session-1");
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ data: null }), { status: 200 }));
    await expect(client.session("session-1")).rejects.toThrow("returned an invalid session");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("switches the model for a session", async () => {
  const fetchMock = vi.fn(async (input: unknown, _init?: unknown) =>
    String(input).endsWith("/info")
      ? new Response(JSON.stringify({ apiVersion: "v2" }), { status: 200 })
      : new Response(null, { status: 204 })
  );
  vi.stubGlobal("fetch", fetchMock);

  try {
    const client = new OpenCodeClient("http://localhost", "password");
    await client.switchSessionModel("session-1", "github-copilot", "gpt-4o");

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe("http://localhost/api/session/session-1/model");
    expect(JSON.parse(String((fetchMock.mock.calls.at(-1)?.[1] as RequestInit).body))).toEqual({
      model: { providerID: "github-copilot", id: "gpt-4o" }
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("rejects direct model switching on v1 rather than calling an unsupported endpoint", async () => {
  const fetchMock = vi.fn(async (_input: unknown) => new Response(null, { status: 404 }));
  vi.stubGlobal("fetch", fetchMock);
  try {
    const client = new OpenCodeClient("http://localhost", "password");
    await expect(client.switchSessionModel("session-1", "provider", "model"))
      .rejects.toThrow("OpenCode v1 does not support switching");
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "http://localhost/api/info", "http://localhost/info"
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("includes the selected v1 model in both prompt formats", async () => {
  const fetchMock = vi.fn(async (input: unknown, _init?: unknown) => {
    if (String(input).endsWith("/info")) return new Response(null, { status: 404 });
    return new Response(JSON.stringify({ parts: [] }), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  try {
    const client = new OpenCodeClient("http://localhost", "password");
    const model = { providerID: "provider", modelID: "model" };
    await client.prompt("session-1", "one", model);
    await client.promptAsync("session-1", "two", model);
    expect(fetchMock.mock.calls.slice(-2).map(([url, init]) => [
      url, JSON.parse(String((init as RequestInit).body))
    ])).toEqual([
      ["http://localhost/session/session-1/message", { model, parts: [{ type: "text", text: "one" }] }],
      ["http://localhost/session/session-1/prompt_async", { model, parts: [{ type: "text", text: "two" }] }]
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("treats a successful session rename as success", async () => {
  const fetchMock = vi.fn(async () =>
    new Response(null, { status: 200, headers: { "content-type": "text/plain" } })
  );
  vi.stubGlobal("fetch", fetchMock);

  try {
    const client = new OpenCodeClient("http://localhost", "password");
    client.apiVersion = "v1";
    await expect(client.renameSession("session-1", "Old session")).resolves.toBeUndefined();
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe("http://localhost/session/session-1");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("submits prompts asynchronously without waiting for the generated response", async () => {
  const fetchMock = vi.fn(async (_input: unknown, _init?: unknown) =>
    new Response(null, { status: 204 })
  );
  vi.stubGlobal("fetch", fetchMock);

  try {
    const client = new OpenCodeClient("http://localhost", "password");
    client.apiVersion = "v1";
    await client.promptAsync("session-1", "Analyze this repository");

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe("http://localhost/session/session-1/prompt_async");
    expect(JSON.parse(String((fetchMock.mock.calls.at(-1)?.[1] as RequestInit).body))).toEqual({
      parts: [{ type: "text", text: "Analyze this repository" }]
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("aborts an asynchronous session prompt", async () => {
  const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetchMock);

  try {
    const client = new OpenCodeClient("http://localhost", "password");
    client.apiVersion = "v1";
    await client.abortSession("session-1");
    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost/session/session-1/abort",
      expect.objectContaining({ method: "POST" })
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

it("detects v2 from /api/info and uses v2 prompt routes and body", async () => {
  const fetchMock = vi.fn(async (input: unknown) => {
    const url = String(input);
    if (url === "http://localhost/api/info") {
      return new Response(JSON.stringify({ apiVersion: "v2" }), { status: 200 });
    }
    return new Response(JSON.stringify({ data: { parts: [{ type: "text", text: "ok" }] } }), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);

  try {
    const client = new OpenCodeClient("http://localhost", "password");
    expect(client.apiVersion).toBeUndefined();

    const legacyModel = { providerID: "legacy", modelID: "legacy-model" };
    await client.prompt("session-1", "Hello", legacyModel);
    await client.promptAsync("session-1", "Hello again", legacyModel);

    expect(client.apiVersion).toBe("v2");
    expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual([
      "http://localhost/api/info",
      "http://localhost/api/session/session-1/prompt",
      "http://localhost/api/session/session-1/prompt"
    ]);
    expect(JSON.parse(String((fetchMock.mock.calls[1][1] as RequestInit).body))).toEqual({ text: "Hello" });
    expect(JSON.parse(String((fetchMock.mock.calls[2][1] as RequestInit).body))).toEqual({ text: "Hello again" });
  } finally {
    vi.unstubAllGlobals();
  }
});

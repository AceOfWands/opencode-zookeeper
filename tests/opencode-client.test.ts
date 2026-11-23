import { expect, it, vi } from "vitest";
import { OpenCodeClient } from "../src/opencode/client.js";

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
    await client.sessions(100, undefined, "auth");

    expect(fetchMock.mock.calls[0][0]).toBe("http://localhost/api/session?limit=100&order=desc&search=auth");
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
    await client.sessions(100, "cursor-101", "auth");

    expect(fetchMock.mock.calls[0][0]).toBe(
      "http://localhost/api/session?limit=100&order=desc&cursor=cursor-101&search=auth"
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
    const result = await client.sessions(100);

    expect(fetchMock.mock.calls[0][0]).toBe("http://localhost/api/session?limit=100&order=desc");
    expect(result.data?.[0]?.id).toBe("session-1");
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
    const result = await client.session("session-1");

    expect(fetchMock.mock.calls[0][0]).toBe("http://localhost/api/session/session-1");
    expect(result.data.model).toEqual({
      id: "big-pickle",
      providerID: "opencode",
      variant: "default"
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("switches the model for a session", async () => {
  const fetchMock = vi.fn(async (_input: unknown, _init?: unknown) =>
    new Response(null, { status: 204 })
  );
  vi.stubGlobal("fetch", fetchMock);

  try {
    const client = new OpenCodeClient("http://localhost", "password");
    await client.switchSessionModel("session-1", "github-copilot", "gpt-4o");

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toBe("http://localhost/api/session/session-1/model");
    expect(JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body))).toEqual({
      model: { providerID: "github-copilot", id: "gpt-4o" }
    });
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
    await expect(client.renameSession("session-1", "Old session")).resolves.toBeUndefined();
    expect(fetchMock.mock.calls[0][0]).toBe("http://localhost/session/session-1");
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
    await client.promptAsync("session-1", "Analyze this repository");

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toBe("http://localhost/session/session-1/prompt_async");
    expect(JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body))).toEqual({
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
    await client.abortSession("session-1");
    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost/session/session-1/abort",
      expect.objectContaining({ method: "POST" })
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

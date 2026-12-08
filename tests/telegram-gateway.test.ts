import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../src/config.js";
import { TelegramGateway } from "../src/telegram/gateway.js";
import { OAuthUnsupportedError } from "../src/agents/interactions.js";
import { OpenCodeInteractionError } from "../src/opencode/client.js";

const offsets = vi.hoisted(() => new Map<string, number>());
vi.mock("../src/db.js", () => ({
  db: {
    prepare: () => ({
      get: (botId: string) => offsets.has(botId) ? { next_offset: offsets.get(botId) } : undefined,
      run: (botId: string, offset: number) => offsets.set(botId, offset)
    })
  }
}));

const originalToken = config.TELEGRAM_BOT_TOKEN;
const originalOwner = config.TELEGRAM_OWNER_USER_ID;
const originalTranscriptionKey = config.TRANSCRIPTION_API_KEY;
const originalTranscriptionUrl = config.TRANSCRIPTION_API_BASE_URL;
const originalMessageFormatMode = config.TELEGRAM_MESSAGE_FORMAT_MODE;

function message(topic: number, text: string, extra: Record<string, unknown> = {}) {
  return {
    update_id: 1,
    message: {
      message_id: 10, message_thread_id: topic,
      chat: { id: 123, type: "private" }, from: { id: 123, is_bot: false },
      text, ...extra
    }
  };
}

function menuCallback(data: string, topicId: number | null = 7) {
  return {
    update_id: 1,
    callback_query: {
      id: `menu-${data}`,
      from: { id: 123, is_bot: false },
      message: {
        message_id: 501,
        ...(topicId === null ? {} : { message_thread_id: topicId }),
        chat: { id: 123, type: "private" }
      },
      data
    }
  };
}

function setup() {
  let messageId = 100;
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
    new Response(JSON.stringify({ ok: true, result: { message_id: messageId++ } }), {
      status: 200, headers: { "content-type": "application/json" }
    }));
  vi.stubGlobal("fetch", fetchMock);
  const registry = {
    getByTopic: vi.fn((id: string) => id === "7"
      ? { id: "agent-7", displayName: "Agent", status: "running" }
      : id === "8" ? { id: "agent-8", displayName: "Other", status: "idle" } : undefined),
    update: vi.fn()
  };
  const onMessage = vi.fn(async (_id: string, text: string, _draft?: { onText: (text: string) => void | Promise<void> },
    _attachment?: { filename: string; content: Buffer }) => `response: ${text}`);
  const callbacks = {
    getPendingByThread: vi.fn(),
    submitAnswer: vi.fn(async () => {}),
    getPendingPermissionByThread: vi.fn(),
    submitPermissionReply: vi.fn(async () => {}),
    listProviderAuth: vi.fn(),
    listModels: vi.fn(),
    setModel: vi.fn(),
    getCurrentModel: vi.fn(),
    authorizeProviderOAuth: vi.fn(),
    completeProviderOAuth: vi.fn(),
    createNewSession: vi.fn(async () => ({ id: "session-new", title: "Agent - agent-7" })),
    compactSession: vi.fn(async () => {}),
    forkSession: vi.fn(async () => ({ id: "session-forked", title: "Forked session" })),
    renameSession: vi.fn(async (_instanceId: string, title: string) => ({ id: "session-current", title })),
    listSessions: vi.fn(async () => ({ data: [] })),
    selectSession: vi.fn(async (_instanceId: string, sessionId: string) => ({ id: sessionId, title: "Selected session" })),
    deleteSession: vi.fn(async (_instanceId: string, _sessionId: string): Promise<{ id: string; title?: string } | undefined> => undefined),
    startAgent: vi.fn(async () => {}),
    restartAgent: vi.fn(async () => {}),
    stopAgent: vi.fn(async () => {}),
    isProcessingInteraction: vi.fn(() => false)
  };
  const catalog = { list: vi.fn().mockResolvedValue([]) };
  const createAgent = vi.fn().mockResolvedValue({
    id: "agent-new", displayName: "New Agent", identityId: "test", identityVersion: "1"
  });
  const gateway = new TelegramGateway(registry as never, catalog as never,
    onMessage, createAgent, callbacks);
  const sent = () => fetchMock.mock.calls.map(([, options]) =>
    options?.body instanceof FormData ? options.body : JSON.parse(String(options?.body)));
  return { gateway, registry, catalog, createAgent, onMessage, callbacks, fetchMock, sent };
}

beforeEach(() => {
  offsets.clear();
  config.TELEGRAM_BOT_TOKEN = "test-token";
  config.TELEGRAM_OWNER_USER_ID = "123";
  config.TELEGRAM_MESSAGE_FORMAT_MODE = "markdown";
});

afterEach(() => {
  config.TELEGRAM_BOT_TOKEN = originalToken;
  config.TELEGRAM_OWNER_USER_ID = originalOwner;
  config.TRANSCRIPTION_API_KEY = originalTranscriptionKey;
  config.TRANSCRIPTION_API_BASE_URL = originalTranscriptionUrl;
  config.TELEGRAM_MESSAGE_FORMAT_MODE = originalMessageFormatMode;
  vi.unstubAllGlobals();
});

describe("Telegram private topics", () => {
  it("pins and edits a topic context message", async () => {
    const { gateway, sent } = setup();

    await expect(gateway.postPinnedMessage("7", "244 / 200k token (0%) | Identita: software-architect@1.0.0 | Provider/modello: opencode/big-pickle"))
      .resolves.toBeGreaterThan(0);
    await expect(gateway.editPinnedMessage("7", 100, "111 / 300k token (0%) | Identita: id-reg@1.2.0 | Provider/modello: opencode/boh-free"))
      .resolves.toBe(true);

    expect(sent()).toContainEqual(expect.objectContaining({
      chat_id: "123",
      message_id: expect.any(Number),
      disable_notification: true
    }));
    expect(sent()).toContainEqual(expect.objectContaining({
      chat_id: "123",
      message_thread_id: 7,
      message_id: 100,
      text: "111 / 300k token (0%) | Identita: id-reg@1.2.0 | Provider/modello: opencode/boh-free"
    }));
  });

  it("shows an in-progress draft while an orchestrator response is pending", async () => {
    const { gateway, onMessage, sent } = setup();
    let finish: ((value: string) => void) | undefined;
    onMessage.mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; }));

    const pending = gateway.handleUpdate(message(7, "wait for response"));
    await new Promise(resolve => setTimeout(resolve, 1050));

    expect(sent()).toContainEqual(expect.objectContaining({
      draft_id: expect.any(Number),
      text: ""
    }));

    finish?.("completed");
    await pending;
  });

  it("reports provider authentication failures and allows the next prompt", async () => {
    const { gateway, onMessage, sent } = setup();
    onMessage.mockRejectedValueOnce(new OpenCodeInteractionError({
      name: "ProviderAuthError", data: { providerID: "github-copilot", message: "private details" }
    }));
    await gateway.handleUpdate(message(7, "first"));
    expect(sent().at(-1).text).toContain("/agent_oauth authorize github-copilot");
    expect(sent().at(-1).text).not.toContain("private details");
    await gateway.handleUpdate(message(7, "second"));
    expect(sent().at(-1).text).toBe("response: second");
  });

  it("throttles draft updates and ignores Telegram Too Many Requests retries", async () => {
    const { gateway, fetchMock } = setup();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      ok: false,
      description: "Too Many Requests: retry after 0"
    }), { status: 429 }));
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      ok: true,
      result: true
    }), { status: 200 }));

    const sendDraft = (gateway as unknown as {
      sendDraft(topicId: string, draftId: number, text: string): Promise<void>;
    }).sendDraft.bind(gateway);

    await expect(sendDraft("7", 1, "draft")).resolves.toBeUndefined();
  });

  it("falls back to plain draft text if Telegram rejects its HTML markup", async () => {
    const { gateway, fetchMock, sent } = setup();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      ok: false,
      description: "Bad Request: can't parse entities"
    }), { status: 400 }));
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      ok: true,
      result: true
    }), { status: 200 }));

    const sendDraft = (gateway as unknown as {
      sendDraft(topicId: string, draftId: number, text: string, htmlText?: string): Promise<void>;
    }).sendDraft.bind(gateway);

    await expect(sendDraft("7", 1, "Let me think\n> Reasoning", "Let me think\n<blockquote>Reasoning"))
      .resolves.toBeUndefined();
    expect(sent()).toEqual([
      expect.objectContaining({ text: "Let me think\n<blockquote>Reasoning", parse_mode: "HTML" }),
      expect.objectContaining({ text: "Let me think\n> Reasoning" })
    ]);
  });

  it("streams recent reasoning as a quote and sends the final text unchanged", async () => {
    const { gateway, onMessage, sent } = setup();
    const reasoning = Array.from({ length: 17 }, (_value, index) => `Reasoning line ${index + 1}`).join("\n");
    onMessage.mockImplementation(async (_instanceId: string, _text: string, draft?: {
      onText: (text: string, kind?: "reasoning") => Promise<void>;
    }) => {
      await draft?.onText(reasoning, "reasoning");
      await new Promise(resolve => setTimeout(resolve, 350));
      await draft?.onText("Risposta finale");
      await new Promise(resolve => setTimeout(resolve, 350));
      return "Risposta finale";
    });

    await gateway.handleUpdate(message(7, "domanda"));

    const draftPayloads = sent().filter(payload => "draft_id" in payload);
    const reasoningDraft = draftPayloads.find(payload => payload.parse_mode === "HTML");
    expect(reasoningDraft?.text).toBe(
      `Let me think\n<blockquote>${Array.from({ length: 15 }, (_value, index) => `Reasoning line ${index + 3}`).join("\n")}</blockquote>`
    );
    expect(draftPayloads.findIndex(payload => payload.parse_mode === "HTML"))
      .toBeLessThan(draftPayloads.findIndex(payload => payload.text === "Risposta finale"));

    const finalDraft = draftPayloads.find(payload => payload.text === "Risposta finale");
    expect(finalDraft?.parse_mode).toBeUndefined();
    const finalPayload = sent().find(payload =>
      !("draft_id" in payload) && payload.text === "Risposta finale");
    expect(finalPayload).toBeDefined();
  });

  it("posts question and permission choices as inline Telegram buttons", async () => {
    const { gateway, callbacks, fetchMock, sent } = setup();
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({
      ok: true, result: { message_id: 501 }
    })));
    callbacks.getPendingByThread.mockReturnValue({
      agentId: "agent-7", questionId: "question-1", sessionId: "session",
      channelId: "7", threadTs: "501"
    });
    callbacks.getPendingPermissionByThread.mockReturnValue({
      agentId: "agent-7", permissionId: "permission-1", sessionId: "session",
      channelId: "7", threadTs: "502", permission: "write", patterns: ["x"],
      always: ["x"], metadata: {}, status: "pending"
    });
    await expect(gateway.postQuestion("7", "Agent", {
      id: "question-1", sessionID: "session",
      questions: [{ question: "Continue?", options: [{ label: "Yes" }, { label: "No" }], custom: true }]
    })).resolves.toBe("501");
    await expect(gateway.postPermission("7", "Agent", {
      id: "permission-1", sessionID: "session", permission: "write",
      patterns: ["x"], always: ["x"], metadata: {}
    })).resolves.toBe("501");
    await gateway.handleUpdate({
      update_id: 2,
      callback_query: {
        id: "q-option", from: { id: 123, is_bot: false },
        message: { message_id: 501, message_thread_id: 7, chat: { id: 123, type: "private" } },
        data: "aq:1:0:0"
      }
    } as never);
    await gateway.handleUpdate({
      update_id: 3,
      callback_query: {
        id: "p-choice", from: { id: 123, is_bot: false },
        message: { message_id: 501, message_thread_id: 7, chat: { id: 123, type: "private" } },
        data: "ap:2:always"
      }
    } as never);
    expect(callbacks.submitAnswer).toHaveBeenCalledWith(
      expect.objectContaining({ questionId: "question-1" }), "123", "Yes"
    );
    expect(callbacks.submitPermissionReply).toHaveBeenCalledWith(
      expect.objectContaining({ permissionId: "permission-1" }), "123", "always"
    );
    expect(sent()).toContainEqual(expect.objectContaining({
      chat_id: "123",
      message_thread_id: 7,
      message_id: 501,
      text: "Permission granted for the persistent scope.",
      reply_markup: { inline_keyboard: [] }
    }));
  });

  it("formats permission requests with Markdown sections and code resources", async () => {
    const { gateway, fetchMock } = setup();

    await gateway.postPermission("7", "Agent", {
      id: "permission-1", sessionID: "session", permission: "write",
      patterns: ["/workspace/README.md"], always: ["/workspace/*"],
      metadata: { tool: "edit" }, message: "Update the README"
    });

    const sentMessage = fetchMock.mock.calls
      .map(([, options]) => options?.body ? JSON.parse(String(options.body)) : undefined)
      .find(payload => payload?.text?.includes("needs permission"));

    expect(sentMessage).toMatchObject({
      parse_mode: "HTML",
      text: expect.stringContaining("<b>Action:</b> <code>write</code>")
    });
  });

  it("attaches permission buttons to the final message for long requests", async () => {
    const { gateway, callbacks, sent } = setup();
    callbacks.getPendingPermissionByThread.mockImplementation((_topicId: string, messageId: string) => ({
      agentId: "agent-7",
      permissionId: "permission-long",
      sessionId: "session",
      channelId: "7",
      threadTs: messageId,
      permission: "bash",
      patterns: ["x".repeat(5000)],
      always: ["bash"],
      metadata: { command: "x".repeat(5000) },
      status: "pending"
    }));

    const messageId = await gateway.postPermission("7", "Agent", {
      id: "permission-long",
      sessionID: "session",
      permission: "bash",
      patterns: ["x".repeat(5000)],
      always: ["bash"],
      metadata: { command: "x".repeat(5000) }
    });
    expect(Number(messageId)).toBeGreaterThan(100);

    const messages = sent();
    const finalMessage = messages.at(-1);
    expect(finalMessage).toEqual(expect.objectContaining({
      text: expect.stringContaining("Choose an action below"),
      reply_markup: {
        inline_keyboard: [[
          expect.objectContaining({ text: "Allow once", callback_data: expect.stringContaining(":once") }),
          expect.objectContaining({ text: "Deny", callback_data: expect.stringContaining(":reject") }),
          expect.objectContaining({ text: "Always allow", callback_data: expect.stringContaining(":always") })
        ]]
      }
    }));

    await gateway.handleUpdate({
      update_id: 2,
      callback_query: {
        id: "p-long",
        from: { id: 123, is_bot: false },
        message: {
          message_id: Number(messageId),
          message_thread_id: 7,
          chat: { id: 123, type: "private" }
        },
        data: `ap:1:once`
      }
    } as never);
    expect(callbacks.submitPermissionReply).toHaveBeenCalledWith(
      expect.objectContaining({ permissionId: "permission-long" }),
      "123",
      "once"
    );
  });

  it("shows slash commands and an inline main menu", async () => {
    const { gateway, fetchMock } = setup();
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith("/getMe")) return new Response(JSON.stringify({ ok: true, result: { id: 999 } }));
      if (target.endsWith("/getWebhookInfo")) return new Response(JSON.stringify({ ok: true, result: { url: "" } }));
      return new Response(JSON.stringify({ ok: true, result: {} }));
    });
    await gateway.start();
    await gateway.stop();
    await gateway.handleUpdate({
      update_id: 1,
      message: {
        message_id: 200, chat: { id: 123, type: "private" },
        from: { id: 123, is_bot: false }, text: "/start"
      }
    } as never);
    const calls = fetchMock.mock.calls.map(([url, options]) => ({
      url: String(url),
      body: options?.body ? JSON.parse(String(options.body)) : undefined
    }));
    expect(calls).toContainEqual(expect.objectContaining({
      url: expect.stringContaining("/setMyCommands"),
      body: expect.objectContaining({
        commands: expect.arrayContaining([
          expect.objectContaining({ command: "create" }),
          expect.objectContaining({ command: "identities" }),
          expect.objectContaining({ command: "models" }),
          expect.objectContaining({ command: "model" }),
          expect.objectContaining({ command: "status" }),
          expect.objectContaining({ command: "agent_oauth" }),
          expect.objectContaining({ command: "agent_restart" }),
          expect.objectContaining({ command: "agent_stop" }),
          expect.objectContaining({ command: "agent_start" }),
          expect.objectContaining({ command: "help" })
        ])
      })
    }));
    expect(calls).toContainEqual(expect.objectContaining({
      url: expect.stringContaining("/setChatMenuButton"),
      body: expect.objectContaining({ chat_id: "123", menu_button: { type: "commands" } })
    }));
    expect(calls).toContainEqual(expect.objectContaining({
      url: expect.stringContaining("/sendMessage"),
      body: expect.objectContaining({
        text: "Menu",
        reply_markup: expect.objectContaining({
          inline_keyboard: expect.arrayContaining([
            [
              { text: "Agent menu", callback_data: "menu:category:agent" },
              { text: "Sessions menu", callback_data: "menu:category:sessions" }
            ],
            [
              { text: "Models menu", callback_data: "menu:category:models" },
              { text: "Providers menu", callback_data: "menu:category:providers" }
            ]
          ])
        })
      })
    }));
  });

  it("generates help from the command registry and resolves aliases", async () => {
    const { gateway, callbacks, sent } = setup();
    await gateway.handleUpdate(message(7, "/help") as never);
    await gateway.handleUpdate(message(7, "/list-sessions") as never);

    expect(sent().some(payload =>
      payload.text?.includes("Available commands:")
      && payload.text.includes("/list_sessions")
      && payload.text.includes("/search-session")
    )).toBe(true);
    expect(callbacks.listSessions).toHaveBeenCalledWith("agent-7", 100);
  });

  it.each([
    "/status", "/agent_restart", "/agent_stop", "/agent_start", "/model", "/models", "/new_session",
    "/list_sessions", "/search_session query", "/delete_session", "/compact", "/agent_oauth providers"
  ])("rejects %s outside an agent topic", async command => {
    const { gateway, sent } = setup();
    await gateway.handleUpdate(message(99, command));
    await gateway.handleUpdate(message(7, command, { message_thread_id: undefined }));
    expect(sent().map(payload => payload.text)).toEqual([
      "Use this command in an agent topic.", "Use this command in an agent topic."
    ]);
  });

  it.each([
    ["/status extra", "Usage: /status"],
    ["/agent_restart extra", "Usage: /agent_restart"],
    ["/agent_stop extra", "Usage: /agent_stop"],
    ["/agent_start extra", "Usage: /agent_start"],
    ["/model extra", "Usage: /model"],
    ["/new_session extra", "Usage: /new_session"],
    ["/compact extra", "Usage: /compact"],
    ["/fork extra", "Usage: /fork"],
    ["/list_sessions extra", "Usage: /list_sessions"],
    ["/search_session", "Usage: /search_session QUERY"],
    ["/models set invalid", "Usage: /models set <provider>/<model-id>"],
    ["/agent_oauth unknown", "Usage: /agent_oauth [providers] | authorize <provider-id> | callback <provider-id> [code]"],
    ["/agent_create INVALID Name", "Usage: /agent_create <identity-id> <agent name> (name: 1-60 characters)."]
  ])("reports usage for %s", async (command, expected) => {
    const { gateway, sent } = setup();
    config.TELEGRAM_MESSAGE_FORMAT_MODE = "plain";
    await gateway.handleUpdate(message(7, command));
    expect(sent().at(-1).text).toBe(expected);
  });

  it.each([
    ["getCurrentModel", "/model", "Could not get the current model. Check the orchestrator logs."],
    ["restartAgent", "/agent_restart", "Could not reboot the agent. Check the orchestrator logs."],
    ["stopAgent", "/agent_stop", "Could not stop the agent. Check the orchestrator logs."],
    ["startAgent", "/agent_start", "Could not start the agent. Check the orchestrator logs."],
    ["listSessions", "/list_sessions", "Could not list sessions. Check the orchestrator logs."],
    ["listSessions", "/search_session query", "Could not search sessions. Check the orchestrator logs."],
    ["listSessions", "/delete_session", "Could not list sessions for deletion. Check the orchestrator logs."],
    ["compactSession", "/compact", "Could not compact the session. Check the orchestrator logs and select a model if needed."],
    ["forkSession", "/fork", "Could not fork the session. Check the orchestrator logs."],
    ["renameSession", "/rename_session Renamed", "Could not rename the session. Check the orchestrator logs."],
    ["setModel", "/models set provider/model", "Could not set the model. Check the orchestrator logs."],
    ["listModels", "/models", "I could not process that message. Please check the format and orchestrator logs."],
    ["listProviderAuth", "/agent_oauth providers", "I could not process that message. Please check the format and orchestrator logs."],
    ["authorizeProviderOAuth", "/agent_oauth authorize p", "I could not process that message. Please check the format and orchestrator logs."],
    ["completeProviderOAuth", "/agent_oauth callback p", "I could not process that message. Please check the format and orchestrator logs."]
  ] as const)("reports callback failures for %s via %s", async (callback, command, expected) => {
    const { gateway, callbacks, sent } = setup();
    callbacks[callback].mockRejectedValueOnce(new Error("failure"));
    await gateway.handleUpdate(message(7, command));
    expect(sent().at(-1).text).toBe(expected);
  });

  it("requests compaction for the agent in the topic and registers it in the menu", async () => {
    const { gateway, callbacks, sent } = setup();
    await gateway.handleUpdate(message(7, "/compact"));
    expect(callbacks.compactSession).toHaveBeenCalledWith("agent-7");
    expect(sent().at(-1).text).toBe("Session compaction requested.");
    const { findTelegramCommand, getTelegramMenuCategories } = await import("../src/telegram/commands/registry.js");
    expect(findTelegramCommand("compact")).toBeDefined();
    expect(getTelegramMenuCategories().find(category => category.name === "Sessions")?.commands)
      .toContainEqual({ id: "compact-session", label: "Compact session", command: "/compact" });
  });

  it("forks and switches to the new session for the agent in the topic", async () => {
    const { gateway, callbacks, sent } = setup();
    await gateway.handleUpdate(message(7, "/fork"));
    expect(callbacks.forkSession).toHaveBeenCalledWith("agent-7");
    expect(sent().at(-1).text).toBe("Session forked and selected: Forked session — session-forked");
    const { findTelegramCommand, getTelegramMenuCategories } = await import("../src/telegram/commands/registry.js");
    expect(findTelegramCommand("fork")).toBeDefined();
    expect(getTelegramMenuCategories().find(category => category.name === "Sessions")?.commands)
      .toContainEqual({ id: "fork-session", label: "Fork session", command: "/fork" });
  });

  it("renames the current session for the agent in the topic", async () => {
    const { gateway, callbacks, sent } = setup();
    await gateway.handleUpdate(message(7, "/rename-session Project plan"));
    expect(callbacks.renameSession).toHaveBeenCalledWith("agent-7", "Project plan");
    expect(sent().at(-1).text).toBe("Session renamed: Project plan — session-current");
    const { findTelegramCommand, getTelegramMenuCategories } = await import("../src/telegram/commands/registry.js");
    expect(findTelegramCommand("rename_session")).toBeDefined();
    expect(findTelegramCommand("rename-session")).toBeDefined();
    expect(getTelegramMenuCategories().find(category => category.name === "Sessions")?.commands)
      .toContainEqual({ id: "rename-session", label: "Rename session", suggestion: "Use /rename_session <title> to rename the current session." });
  });

  it("asks for the new session name when rename is used without arguments", async () => {
    const { gateway, callbacks, sent } = setup();
    await gateway.handleUpdate(message(7, "/rename_session"));
    expect(sent().at(-1).text).toBe("Send the new name for this session (1-100 characters).");

    await gateway.handleUpdate(message(7, "Release planning"));
    expect(callbacks.renameSession).toHaveBeenCalledWith("agent-7", "Release planning");
    expect(sent().at(-1).text).toBe("Session renamed: Release planning — session-current");
  });

  it("blocks compaction while an agent prompt is running", async () => {
    const { gateway, callbacks, onMessage, sent } = setup();
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    onMessage.mockImplementationOnce(async () => { await pending; return "done"; });
    const prompt = gateway.handleUpdate(message(7, "hello"));
    await vi.waitFor(() => expect(onMessage).toHaveBeenCalled());
    await gateway.handleUpdate(message(7, "/compact"));
    expect(callbacks.compactSession).not.toHaveBeenCalled();
    expect(sent().at(-1).text).toBe("Wait for the current interaction to finish before compacting the session.");
    finish();
    await prompt;
  });

  it("explains when a provider does not support OAuth", async () => {
    const { gateway, callbacks, sent } = setup();
    callbacks.authorizeProviderOAuth.mockRejectedValueOnce(new OAuthUnsupportedError("anthropic"));
    await gateway.handleUpdate(message(7, "/agent_oauth authorize anthropic"));
    expect(sent().at(-1).text).toContain("Provider 'anthropic' does not support OAuth authentication");
  });

  it("reports a status callback failure through the message error handler", async () => {
    const { gateway, callbacks, sent } = setup();
    callbacks.isProcessingInteraction.mockImplementationOnce(() => { throw new Error("failure"); });
    await gateway.handleUpdate(message(7, "/status"));
    expect(sent().at(-1).text).toBe("I could not process that message. Please check the format and orchestrator logs.");
  });

  it("reports creation and catalog failures through the message error handler", async () => {
    const { gateway, catalog, createAgent, sent } = setup();
    catalog.list.mockRejectedValueOnce(new Error("failure")).mockRejectedValueOnce(new Error("failure"));
    createAgent.mockRejectedValueOnce(new Error("failure"));
    await gateway.handleUpdate(message(7, "/identities"));
    await gateway.handleUpdate(message(7, "/create"));
    await gateway.handleUpdate(message(7, "/agent_create test Name"));
    expect(sent().map(payload => payload.text)).toEqual([
      "I could not process that message. Please check the format and orchestrator logs.",
      "I could not process that message. Please check the format and orchestrator logs.",
      "Creating Name...",
      "I could not process that message. Please check the format and orchestrator logs."
    ]);
  });

  it("reports a new-session callback failure", async () => {
    const { gateway, callbacks, sent } = setup();
    callbacks.createNewSession.mockRejectedValueOnce(new Error("failure"));
    await gateway.handleUpdate(message(7, "/new_session"));
    await gateway.handleUpdate(message(7, "Old session"));
    expect(sent().at(-1).text).toBe("Could not create a new session. Check the orchestrator logs.");
  });

  it("preserves bot suffixes, aliases, and argument parsing", async () => {
    const { gateway, callbacks, sent } = setup();
    await gateway.handleUpdate(message(7, "/status@mybot"));
    await gateway.handleUpdate(message(7, "/search-session@mybot   two   words "));
    expect(sent()[0].text).toBe("Agent: Agent\nRuntime status: running\nOrchestrator interaction: none");
    expect(callbacks.listSessions).toHaveBeenCalledWith("agent-7", 100, undefined, "two words");
  });

  it("allows identities, explicit creation, cancellation and help outside topics", async () => {
    const { gateway, catalog, createAgent, sent } = setup();
    catalog.list.mockResolvedValue([{ id: "test", name: "Test", version: "1" }]);
    for (const command of ["/identities", "/agent_create test New Agent", "/cancel", "/help"]) {
      await gateway.handleUpdate(message(7, command, { message_thread_id: undefined }));
    }
    expect(createAgent).toHaveBeenCalledWith("test", "New Agent");
    expect(sent().map(payload => payload.text)).toEqual([
      "Available identities:\ntest - Test (v1)",
      "Creating New Agent...",
      "Created New Agent (test@1).",
      "Agent creation cancelled.",
      expect.stringContaining("Available commands:")
    ]);
  });

  it("lists identities from the main menu without sending into the callback topic", async () => {
    const { gateway, catalog, sent } = setup();
    catalog.list.mockResolvedValue([{ id: "test", name: "Test", version: "1" }]);
    await gateway.handleUpdate(message(7, "/start", { message_thread_id: undefined }) as never);
    await gateway.handleUpdate(menuCallback("menu:category:providers", null) as never);
    const providersMenu = sent().find(payload =>
      payload.reply_markup?.inline_keyboard?.some(row => row.some(button => button.text === "List identities"))
    );
    expect(providersMenu?.reply_markup.inline_keyboard).toContainEqual([
      { text: "List identities", callback_data: "menu:action:list-identities" }
    ]);
    expect(providersMenu?.reply_markup.inline_keyboard).toContainEqual([
      { text: "Provider OAuth", callback_data: "menu:action:provider-oauth" }
    ]);

    await gateway.handleUpdate(menuCallback("menu:action:list-identities", null) as never);
    expect(sent()).toContainEqual(expect.objectContaining({ text: "Available identities:\ntest - Test (v1)" }));
    expect(sent().at(-1)).not.toHaveProperty("message_thread_id");
  });

  it("navigates inline menu categories and runs the selected session command", async () => {
    const { gateway, callbacks, sent } = setup();
    await gateway.handleUpdate(message(7, "/start") as never);
    await gateway.handleUpdate(menuCallback("menu:category:sessions") as never);
    expect(sent()).toContainEqual(expect.objectContaining({
      chat_id: "123",
      message_id: 501,
      text: "Menu",
      reply_markup: expect.objectContaining({
        inline_keyboard: expect.arrayContaining([
          [{ text: "New session", callback_data: "menu:action:new-session" }],
          [{ text: "List sessions", callback_data: "menu:action:list-sessions" }],
          [{ text: "Search sessions: /search_session <query>", callback_data: "menu:action:search-sessions" }],
          [{ text: "Delete sessions", callback_data: "menu:action:delete-sessions" }],
          [{ text: "Back to categories", callback_data: "menu:categories" }]
        ])
      })
    }));

    await gateway.handleUpdate(menuCallback("menu:action:list-sessions") as never);
    expect(callbacks.listSessions).toHaveBeenCalledWith("agent-7", 100);
    expect(sent()).toContainEqual(expect.objectContaining({ text: "No sessions are available." }));

    await gateway.handleUpdate(menuCallback("menu:categories") as never);
    expect(sent().at(-1)).toMatchObject({
      message_id: 501,
      text: "Menu",
      reply_markup: expect.objectContaining({ inline_keyboard: expect.any(Array) })
    });
  });

  it("shows separate model browsing and model-setting actions", async () => {
    const { gateway, sent } = setup();
    await gateway.handleUpdate(message(7, "/start") as never);
    await gateway.handleUpdate(menuCallback("menu:category:models") as never);
    const modelsMenu = sent().find(payload =>
      payload.reply_markup?.inline_keyboard?.some(row => row.some(button => button.text === "List models"))
    );
    expect(modelsMenu?.reply_markup.inline_keyboard).toContainEqual([
      { text: "List models", callback_data: "menu:action:list-models" }
    ]);
    expect(modelsMenu?.reply_markup.inline_keyboard).toContainEqual([
      { text: "Search models: /models <query>", callback_data: "menu:action:search-models" }
    ]);
    expect(modelsMenu?.reply_markup.inline_keyboard).toContainEqual([
      { text: "Set model by provider/model", callback_data: "menu:action:set-model" }
    ]);

    await gateway.handleUpdate(menuCallback("menu:action:search-models") as never);
    expect(sent().at(-1).text).toBe("Use /models &lt;query&gt; to search available models.");
    await gateway.handleUpdate(menuCallback("menu:action:set-model") as never);
    expect(sent().at(-1).text).toBe("Usage: /models set &lt;provider&gt;/&lt;model-id&gt;");
  });

  it("does not interpret ordinary messages matching menu labels as menu selections", async () => {
    const { gateway, callbacks, onMessage } = setup();
    await gateway.handleUpdate(message(7, "List sessions") as never);
    expect(onMessage).toHaveBeenCalledWith("agent-7", "List sessions", expect.any(Object), undefined);
    expect(callbacks.listSessions).not.toHaveBeenCalled();
  });

  it("executes provider OAuth operations", async () => {
    const { gateway, callbacks, sent } = setup();
    callbacks.listProviderAuth.mockResolvedValue({
      providers: [{ id: "p", name: "Provider" }], connected: ["p"], oauthProviders: ["p"]
    });
    callbacks.authorizeProviderOAuth.mockResolvedValue({
      url: "https://example.com",
      method: "code",
      instructions: "Sign in and copy the verification code."
    });
    await gateway.handleUpdate(message(7, "/agent_oauth"));
    await gateway.handleUpdate(message(7, "/agent_oauth providers"));
    await gateway.handleUpdate(message(7, "/agent_oauth authorize p"));
    await gateway.handleUpdate(message(7, "/agent_oauth callback p code"));
    expect(callbacks.authorizeProviderOAuth).toHaveBeenCalledWith("agent-7", "p");
    expect(callbacks.completeProviderOAuth).toHaveBeenCalledWith("agent-7", "p", "code");
    expect(sent().map(payload => payload.text)).toEqual([
      "Loading providers...",
      "OAuth providers (page 1):\np - Provider (connected) (OAuth)",
      "Loading providers...",
      "OAuth providers (page 1):\np - Provider (connected) (OAuth)",
      "Starting provider authorization...",
      "<b>OAuth authorization for 'p'</b>\n\n<a href=\"https://example.com\">Open authorization page</a>\n\nSign in and copy the verification code.\n\nAfter authorizing, send the returned code with:\n<code>/agent_oauth callback p &lt;code&gt;</code>",
      "Completing provider authorization...",
      "Provider OAuth completed."
    ]);
    expect(sent().find(payload => payload.text.includes("OAuth authorization for 'p'"))?.reply_markup.inline_keyboard).toEqual([
      [{ text: "Enter OAuth code", callback_data: "aoauth_code:p" }]
    ]);
  });

  it("completes provider OAuth from an inline callback button", async () => {
    const { gateway, callbacks, sent } = setup();
    callbacks.authorizeProviderOAuth.mockResolvedValue({
      url: "https://example.com",
      method: "auto",
      instructions: "Complete the authorization in your browser."
    });

    await gateway.handleUpdate(message(7, "/agent_oauth authorize p"));
    await gateway.handleUpdate(menuCallback("aoauth_callback:p"));

    expect(callbacks.completeProviderOAuth).toHaveBeenCalledWith("agent-7", "p");
    expect(sent().at(-1)).toEqual(expect.objectContaining({
      chat_id: "123",
      message_thread_id: 7,
      text: "Provider OAuth completed."
    }));
  });

  it("requests and submits an OAuth code from the next user message", async () => {
    const { gateway, callbacks, sent } = setup();
    callbacks.authorizeProviderOAuth.mockResolvedValue({
      url: "https://example.com",
      method: "code",
      instructions: "Sign in and copy the verification code."
    });

    await gateway.handleUpdate(message(7, "/agent_oauth authorize p"));
    await gateway.handleUpdate(menuCallback("aoauth_code:p"));
    expect(sent().at(-1).text).toBe("Reply here with the OAuth code for 'p'.");

    await gateway.handleUpdate(message(7, "authorization-code"));

    expect(callbacks.completeProviderOAuth).toHaveBeenCalledWith(
      "agent-7",
      "p",
      "authorization-code"
    );
    expect(sent().at(-1).text).toBe("Provider OAuth completed.");
  });

  it("reports when provider OAuth has not been completed before callback", async () => {
    const { gateway, callbacks, sent } = setup();
    callbacks.authorizeProviderOAuth.mockResolvedValue({
      url: "https://example.com",
      method: "auto",
      instructions: "Complete the authorization in your browser."
    });
    callbacks.completeProviderOAuth.mockRejectedValueOnce(
      new Error("Provider 'p' did not accept the OAuth callback")
    );

    await gateway.handleUpdate(message(7, "/agent_oauth authorize p"));
    await gateway.handleUpdate(menuCallback("aoauth_callback:p"));

    expect(sent().at(-1)).toEqual(expect.objectContaining({
      chat_id: "123",
      message_thread_id: 7,
      text: "Could not complete OAuth for 'p'. Complete the provider authorization first, then try the callback again."
    }));
  });

  it("paginates provider OAuth lists", async () => {
    const { gateway, callbacks, sent } = setup();
    callbacks.listProviderAuth.mockResolvedValue({
      providers: Array.from({ length: 13 }, (_, index) => ({
        id: `provider-${index + 1}`,
        name: `Provider ${index + 1}`
      })),
      connected: [],
      oauthProviders: Array.from({ length: 12 }, (_, index) => `provider-${index + 1}`)
    });
    await gateway.handleUpdate(message(7, "/agent_authorize"));
    expect(sent().at(-1).text).toContain("OAuth providers (page 1)");
    expect(sent().at(-1).text).toContain("provider-10");
    expect(sent().at(-1).text).not.toContain("provider-11");
    expect(sent().at(-1).text).not.toContain("provider-13");
    expect(sent().at(-1).reply_markup.inline_keyboard).toEqual([
      [{ text: "Load next page", callback_data: "aprovider:1" }]
    ]);

    await gateway.handleUpdate(menuCallback("aprovider:1"));
    expect(sent().at(-1).text).toContain("OAuth providers (page 2)");
    expect(sent().at(-1).text).toContain("provider-11");
    expect(sent().at(-1).text).toContain("provider-12");
  });

  it("restarts the agent associated with its Telegram topic", async () => {
    const { gateway, callbacks, sent } = setup();
    await gateway.handleUpdate(message(7, "/agent_restart"));
    expect(callbacks.restartAgent).toHaveBeenCalledWith("agent-7");
    expect(sent()).toContainEqual(expect.objectContaining({
      chat_id: "123",
      message_thread_id: 7,
      text: "Agent rebooted."
    }));
  });

  it("stops the agent associated with its Telegram topic", async () => {
    const { gateway, callbacks, sent } = setup();
    await gateway.handleUpdate(message(7, "/agent_stop"));
    expect(callbacks.stopAgent).toHaveBeenCalledWith("agent-7");
    expect(sent()).toContainEqual(expect.objectContaining({
      chat_id: "123",
      message_thread_id: 7,
      text: "Agent stopped."
    }));
  });

  it("starts the agent associated with its Telegram topic", async () => {
    const { gateway, callbacks, sent } = setup();
    await gateway.handleUpdate(message(7, "/agent_start"));
    expect(callbacks.startAgent).toHaveBeenCalledWith("agent-7");
    expect(sent()).toContainEqual(expect.objectContaining({
      chat_id: "123",
      message_thread_id: 7,
      text: "Agent started."
    }));
  });

  it("does not recognize the old reboot command", async () => {
    const { gateway, callbacks, sent } = setup();
    await gateway.handleUpdate(message(7, "/reboot"));
    expect(callbacks.restartAgent).not.toHaveBeenCalled();
    expect(sent().map(payload => payload.text)).toContain("Unknown command.");
  });

  it("reports the topic agent's runtime status and ongoing orchestrator interaction", async () => {
    const { gateway, callbacks, onMessage, sent } = setup();
    callbacks.isProcessingInteraction.mockReturnValueOnce(true);

    await gateway.handleUpdate(message(7, "/status"));
    await gateway.handleUpdate(message(8, "/status"));

    expect(callbacks.isProcessingInteraction.mock.calls).toEqual([["agent-7"], ["agent-8"]]);
    expect(sent()).toContainEqual(expect.objectContaining({
      message_thread_id: 7,
      text: "Agent: Agent\nRuntime status: running\nOrchestrator interaction: in progress"
    }));
    expect(sent()).toContainEqual(expect.objectContaining({
      message_thread_id: 8,
      text: "Agent: Other\nRuntime status: idle\nOrchestrator interaction: none"
    }));
    expect(onMessage).not.toHaveBeenCalled();
  });

  it("rejects status requests outside an agent topic or with arguments", async () => {
    const { gateway, callbacks, sent } = setup();

    await gateway.handleUpdate(message(9, "/status"));
    await gateway.handleUpdate({
      update_id: 1,
      message: {
        message_id: 10, chat: { id: 123, type: "private" },
        from: { id: 123, is_bot: false }, text: "/status"
      }
    });
    await gateway.handleUpdate(message(7, "/status extra"));
    await gateway.handleUpdate(message(7, "/status", { from: { id: 456, is_bot: false } }));

    expect(callbacks.isProcessingInteraction).not.toHaveBeenCalled();
    expect(sent()).toEqual([
      expect.objectContaining({ message_thread_id: 9, text: "Use this command in an agent topic." }),
      expect.objectContaining({ text: "Use this command in an agent topic." }),
      expect.objectContaining({ message_thread_id: 7, text: "Usage: /status" })
    ]);
  });

  it("asks for the old session name before creating a new session", async () => {
    const { gateway, callbacks, sent } = setup();

    await gateway.handleUpdate(message(7, "/new-session") as never);

    expect(callbacks.createNewSession).not.toHaveBeenCalled();
    expect(sent()).toContainEqual(expect.objectContaining({
      message_thread_id: 7,
      text: expect.stringContaining("How should the current session be named"),
      reply_markup: expect.objectContaining({ inline_keyboard: [[expect.objectContaining({ text: "Skip" })]] })
    }));

    await gateway.handleUpdate(message(7, "Research on auth") as never);

    expect(callbacks.createNewSession).toHaveBeenCalledWith("agent-7", "Research on auth");
  });

  it("creates and selects a new session through the Skip button", async () => {
    const { gateway, callbacks, sent } = setup();

    await gateway.handleUpdate(message(7, "/new-session") as never);
    await gateway.handleUpdate({
      update_id: 2,
      callback_query: {
        id: "new-session-skip",
        from: { id: 123, is_bot: false },
        message: {
          message_id: 501,
          message_thread_id: 7,
          chat: { id: 123, type: "private" }
        },
        data: "ans_skip"
      }
    } as never);

    expect(callbacks.createNewSession).toHaveBeenCalledWith("agent-7", undefined);
    expect(sent()).toContainEqual(expect.objectContaining({
      message_thread_id: 7,
      text: expect.stringContaining("New session created and selected")
    }));
  });

  it("keeps the session wizard active when its skip button is blocked by a pending question", async () => {
    const { gateway, callbacks, sent } = setup();
    await gateway.handleUpdate(message(7, "/new_session"));
    await gateway.postQuestion("7", "Agent", {
      id: "question-blocked", sessionID: "session",
      questions: [{ question: "Continue?", options: [{ label: "Yes" }], custom: false }]
    });
    await gateway.handleUpdate({
      update_id: 2,
      callback_query: {
        id: "skip-blocked", from: { id: 123, is_bot: false },
        message: { message_id: 501, message_thread_id: 7, chat: { id: 123, type: "private" } },
        data: "ans_skip"
      }
    });
    expect(sent()).toContainEqual(expect.objectContaining({
      callback_query_id: "skip-blocked",
      text: "Session switching is unavailable while this agent has an active turn, queued message, or pending question/permission.",
      show_alert: true
    }));
    await gateway.handleUpdate(message(7, "Old session"));
    expect(sent().at(-1).text).toBe("Session switching is unavailable while this agent has an active turn, queued message, or pending question/permission.");
    expect(callbacks.createNewSession).not.toHaveBeenCalled();
  });

  it("creates and selects a new session for the agent topic", async () => {
    const { gateway, callbacks, sent } = setup();

    await gateway.handleUpdate(message(7, "/new-session") as never);
    await gateway.handleUpdate(message(7, "Named session") as never);

    expect(callbacks.createNewSession).toHaveBeenCalledWith("agent-7", "Named session");
    expect(sent()).toContainEqual(expect.objectContaining({
      message_thread_id: 7,
      text: expect.stringContaining("New session created and selected: session-new - Agent - agent-7")
    }));
  });

  it("searches sessions by title and displays matching results", async () => {
    const { gateway, callbacks, sent } = setup();
    callbacks.listSessions.mockResolvedValue({
      data: [{ id: "session-auth", title: "Research auth", time: { created: 1700000001 } }]
    });

    await gateway.handleUpdate(message(7, "/search-session auth") as never);

    expect(callbacks.listSessions).toHaveBeenCalledWith("agent-7", 100, undefined, "auth");
    expect(sent()).toContainEqual(expect.objectContaining({
      message_thread_id: 7,
      text: expect.stringContaining('Sessions matching "auth" (newest first, page 1)')
    }));

    callbacks.listSessions.mockResolvedValue({ data: [] });
    await gateway.handleUpdate(message(7, "/search-session missing") as never);
    expect(sent()).toContainEqual(expect.objectContaining({
      message_thread_id: 7,
      text: 'No sessions match "missing".'
    }));
  });

  it("lists and filters sessions for deletion, rejecting stale and repeated buttons", async () => {
      const { gateway, callbacks, sent } = setup();
      callbacks.listSessions.mockResolvedValue({
        data: [{ id: "session-a", title: "Auth" }, { id: "session-b", title: "Auth design" }]
      });
      const click = async (data: string) => gateway.handleUpdate({
        update_id: 2,
        callback_query: {
          id: "delete", from: { id: 123, is_bot: false },
          message: { message_id: 501, message_thread_id: 7, chat: { id: 123, type: "private" } }, data
        }
      } as never);

      await gateway.handleUpdate(message(7, "/delete_session") as never);
      expect(callbacks.listSessions).toHaveBeenCalledWith("agent-7", 100);
      const oldButton = sent().at(-1).reply_markup.inline_keyboard[0][0].callback_data as string;
      await gateway.handleUpdate(message(7, "/delete_session Auth design") as never);
      expect(callbacks.listSessions).toHaveBeenLastCalledWith("agent-7", 100, undefined, "Auth design");
      const buttons = sent().at(-1).reply_markup.inline_keyboard;
      expect(buttons[0][0].text).toBe("Delete Auth");
      await click(oldButton);
      expect(callbacks.deleteSession).not.toHaveBeenCalled();
      await click(buttons[1][0].callback_data);
      expect(callbacks.deleteSession).toHaveBeenCalledWith("agent-7", "session-b");
      await click(buttons[1][0].callback_data);
      expect(callbacks.deleteSession).toHaveBeenCalledTimes(1);
      expect(sent().some(payload => payload.text?.includes("Session deleted: Auth design"))).toBe(true);
  });

  it("keeps the filter on delete-list pagination and blocks deletion during an interaction", async () => {
      const { gateway, callbacks, sent } = setup();
      callbacks.listSessions.mockResolvedValueOnce({
        data: Array.from({ length: 10 }, (_, index) => ({ id: `session-${index}`, title: "Auth" })),
        cursor: { next: "next", previous: undefined }
      }).mockResolvedValueOnce({ data: [{ id: "session-next", title: "Auth next" }] });
      await gateway.handleUpdate(message(7, "/delete_session auth") as never);
      const keyboard = sent().at(-1).reply_markup.inline_keyboard;
      const click = async (data: string) => gateway.handleUpdate({
        update_id: 2,
        callback_query: {
          id: "delete", from: { id: 123, is_bot: false },
          message: { message_id: 501, message_thread_id: 7, chat: { id: 123, type: "private" } }, data
        }
      } as never);
      callbacks.isProcessingInteraction.mockReturnValue(true);
      await click(keyboard[0][0].callback_data);
      expect(callbacks.deleteSession).not.toHaveBeenCalled();
      callbacks.isProcessingInteraction.mockReturnValue(false);
      await click(keyboard.at(-1)[0].callback_data);
      expect(callbacks.listSessions).toHaveBeenLastCalledWith("agent-7", 100, "next", "auth");
      expect(sent().at(-1).text).toContain("Auth next");
  });

  it("blocks messages and session switches only during deletion and releases the guard on failure", async () => {
    const { gateway, callbacks, onMessage, sent } = setup();
    callbacks.listSessions.mockResolvedValue({ data: [{ id: "session-a", title: "Session" }] });
    await gateway.handleUpdate(message(7, "/delete_session"));
    const data = sent().at(-1).reply_markup.inline_keyboard[0][0].callback_data as string;
    let failDeletion!: (error: Error) => void;
    callbacks.deleteSession.mockImplementationOnce(() => new Promise((_resolve, reject) => { failDeletion = reject; }));
    const click = (id: string) => gateway.handleUpdate({
      update_id: 2,
      callback_query: {
        id, from: { id: 123, is_bot: false },
        message: { message_id: 501, message_thread_id: 7, chat: { id: 123, type: "private" } }, data
      }
    });
    const deletion = click("delete");
    await vi.waitFor(() => expect(callbacks.deleteSession).toHaveBeenCalledOnce());
    await gateway.handleUpdate(message(7, "during deletion"));
    await gateway.handleUpdate(message(7, "/new_session"));
    await click("second-delete");
    expect(onMessage).not.toHaveBeenCalled();
    expect(sent()).toContainEqual(expect.objectContaining({
      message_thread_id: 7, text: "A session deletion is in progress. Please try again shortly."
    }));
    expect(sent()).toContainEqual(expect.objectContaining({
      callback_query_id: "second-delete",
      text: "Session switching is unavailable while this agent has an active turn, queued message, or pending question/permission.",
      show_alert: true
    }));
    failDeletion(new Error("failure"));
    await deletion;
    await gateway.handleUpdate(message(7, "after deletion"));
    expect(onMessage).toHaveBeenCalledWith("agent-7", "after deletion", expect.any(Object), undefined);
  });

  it("blocks session switching while a prompt turn or queued message is active", async () => {
    const { gateway, callbacks, onMessage, sent } = setup();
    let finish!: (value: string) => void;
    onMessage.mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; }));

    const first = gateway.handleUpdate(message(7, "first prompt"));
    await Promise.resolve();
    callbacks.isProcessingInteraction.mockReturnValue(true);
    await gateway.handleUpdate(message(7, "/status"));
    expect(sent()).toContainEqual(expect.objectContaining({
      message_thread_id: 7,
      text: expect.stringContaining("Orchestrator interaction: in progress")
    }));
    callbacks.listSessions.mockResolvedValue({
      data: [{ id: "session-blocked", title: "Blocked", time: { created: 1700000000 } }]
    });
    await gateway.handleUpdate(message(7, "/list-sessions"));

    await gateway.handleUpdate({
      update_id: 2,
      callback_query: {
        id: "blocked-select",
        from: { id: 123, is_bot: false },
        message: { message_id: 502, message_thread_id: 7, chat: { id: 123, type: "private" } },
        data: "asession:0:0"
      }
    } as never);

    expect(callbacks.selectSession).not.toHaveBeenCalled();
    finish("done");
    await first;
  });

  it("blocks session switching while a question is pending but still accepts its answer", async () => {
    const { gateway, callbacks, sent } = setup();
    await gateway.postQuestion("7", "Agent", {
      id: "question-blocked",
      sessionID: "session",
      questions: [{ question: "Continue?", options: [{ label: "Yes" }, { label: "No" }], custom: false }]
    });
    callbacks.listSessions.mockResolvedValue({
      data: [{ id: "session-blocked", title: "Blocked", time: { created: 1700000000 } }]
    });
    await gateway.handleUpdate(message(7, "/list-sessions"));

    await gateway.handleUpdate({
      update_id: 2,
      callback_query: {
        id: "blocked-select",
        from: { id: 123, is_bot: false },
        message: { message_id: 502, message_thread_id: 7, chat: { id: 123, type: "private" } },
        data: "asession:0:0"
      }
    } as never);
    expect(callbacks.selectSession).not.toHaveBeenCalled();
    expect(sent().some(payload => payload.text?.includes("Session switching is unavailable"))).toBe(true);
  });

  it("rejects search-session outside agent topics and with no query", async () => {
    const { gateway, callbacks, sent } = setup();

    await gateway.handleUpdate(message(99, "/search-session auth") as never);
    await gateway.handleUpdate(message(7, "/search-session") as never);

    expect(callbacks.listSessions).not.toHaveBeenCalled();
    expect(sent().map(payload => payload.text)).toContain("Use this command in an agent topic.");
    expect(sent()).toContainEqual(expect.objectContaining({
      message_thread_id: 7,
      text: "Usage: /search_session QUERY"
    }));
  });

  it("lists sessions newest first with pagination", async () => {
    const { gateway, callbacks, sent } = setup();
    callbacks.listSessions.mockResolvedValue({
      data: Array.from({ length: 12 }, (_, index) => ({
        id: `session-${12 - index}`,
        title: `Session ${12 - index}`,
        time: { created: 1_700_000_000 + (12 - index) }
      }))
    });

    await gateway.handleUpdate(message(7, "/list-sessions") as never);

    expect(callbacks.listSessions).toHaveBeenCalledWith("agent-7", 100);
    expect(sent()).toContainEqual(expect.objectContaining({
      message_thread_id: 7,
      text: expect.stringContaining("Sessions (newest first, page 1)"),
      reply_markup: expect.objectContaining({ inline_keyboard: expect.arrayContaining([[expect.objectContaining({ text: "Load next page" })]]) })
    }));

    await gateway.handleUpdate({
      update_id: 2,
      callback_query: {
        id: "sessions-select",
        from: { id: 123, is_bot: false },
        message: { message_id: 502, message_thread_id: 7, chat: { id: 123, type: "private" } },
        data: "asession:0:0"
      }
    } as never);

    expect(callbacks.selectSession).toHaveBeenCalledWith("agent-7", "session-12");
    expect(sent()).toContainEqual(expect.objectContaining({
      message_thread_id: 7,
      text: "Session selected: Selected session — session-12"
    }));

    await gateway.handleUpdate({
      update_id: 2,
      callback_query: {
        id: "sessions-next",
        from: { id: 123, is_bot: false },
        message: { message_id: 501, message_thread_id: 7, chat: { id: 123, type: "private" } },
        data: "alist_sessions:1"
      }
    } as never);

    expect(sent()).toContainEqual(expect.objectContaining({
      message_thread_id: 7,
      text: expect.stringContaining("Sessions (newest first, page 2)")
    }));
  });

  it("loads the next OpenCode session batch when Telegram reaches a cursor boundary", async () => {
    const { gateway, callbacks, sent } = setup();
    callbacks.listSessions
      .mockResolvedValueOnce({
        data: Array.from({ length: 100 }, (_, index) => ({
          id: `session-${100 - index}`,
          title: `Session ${100 - index}`
        })),
        cursor: { next: "cursor-100", previous: undefined }
      })
      .mockResolvedValueOnce({
        data: Array.from({ length: 10 }, (_, index) => ({
          id: `session-${101 + index}`,
          title: `Session ${101 + index}`
        })),
        cursor: { next: undefined, previous: "cursor-100" }
      });

    await gateway.handleUpdate(message(7, "/list-sessions") as never);
    await gateway.handleUpdate({
      update_id: 2,
      callback_query: {
        id: "sessions-cursor-next",
        from: { id: 123, is_bot: false },
        message: { message_id: 501, message_thread_id: 7, chat: { id: 123, type: "private" } },
        data: "alist_sessions:10"
      }
    } as never);

    expect(callbacks.listSessions).toHaveBeenNthCalledWith(2, "agent-7", 100, "cursor-100");
    expect(sent()).toContainEqual(expect.objectContaining({
      message_thread_id: 7,
      text: expect.stringContaining("Sessions (newest first, page 11)")
    }));
    expect(sent()).toContainEqual(expect.objectContaining({
      message_thread_id: 7,
      reply_markup: expect.objectContaining({
        inline_keyboard: expect.arrayContaining([[
          expect.objectContaining({ text: "Previous page" })
        ]])
      })
    }));

    await gateway.handleUpdate({
      update_id: 3,
      callback_query: {
        id: "sessions-cursor-back",
        from: { id: 123, is_bot: false },
        message: { message_id: 502, message_thread_id: 7, chat: { id: 123, type: "private" } },
        data: "alist_sessions:9"
      }
    } as never);

    expect(callbacks.listSessions).toHaveBeenCalledTimes(2);
    expect(sent()).toContainEqual(expect.objectContaining({
      message_thread_id: 7,
      text: expect.stringContaining("Sessions (newest first, page 10)")
    }));
  });

  it("only creates a session from an agent topic and accepts no arguments", async () => {
    const { gateway, callbacks, sent } = setup();

    await gateway.handleUpdate(message(99, "/new-session") as never);
    await gateway.handleUpdate(message(7, "/new-session now") as never);

    expect(callbacks.createNewSession).not.toHaveBeenCalled();
    expect(sent().map(payload => payload.text)).toContain("Use this command in an agent topic.");
    expect(sent().map(payload => payload.text)).toContain("Usage: /new_session");
  });

  it("only restarts an agent from its topic and accepts no arguments", async () => {
    const { gateway, callbacks, sent } = setup();
    await gateway.handleUpdate(message(99, "/agent_restart"));
    await gateway.handleUpdate(message(7, "/agent_restart now"));
    expect(callbacks.restartAgent).not.toHaveBeenCalled();
    expect(sent().map(payload => payload.text)).toContain("Use this command in an agent topic.");
    expect(sent().map(payload => payload.text)).toContain("Usage: /agent_restart");
  });

  it("only stops an agent from its topic and accepts no arguments", async () => {
    const { gateway, callbacks, sent } = setup();
    await gateway.handleUpdate(message(99, "/agent_stop"));
    await gateway.handleUpdate(message(7, "/agent_stop now"));
    expect(callbacks.stopAgent).not.toHaveBeenCalled();
    expect(sent().map(payload => payload.text)).toContain("Use this command in an agent topic.");
    expect(sent().map(payload => payload.text)).toContain("Usage: /agent_stop");
  });

  it("only starts an agent from its topic and accepts no arguments", async () => {
    const { gateway, callbacks, sent } = setup();
    await gateway.handleUpdate(message(99, "/agent_start"));
    await gateway.handleUpdate(message(7, "/agent_start now"));
    expect(callbacks.startAgent).not.toHaveBeenCalled();
    expect(sent().map(payload => payload.text)).toContain("Use this command in an agent topic.");
    expect(sent().map(payload => payload.text)).toContain("Usage: /agent_start");
  });

  it("lists available models in an agent topic", async () => {
    const { gateway, callbacks, sent } = setup();
    callbacks.listModels.mockResolvedValue([
      { providerId: "github-copilot", providerName: "GitHub Copilot", modelId: "gpt-4o", modelName: "GPT-4o" },
      { providerId: "anthropic", providerName: "Anthropic", modelId: "claude-sonnet", modelName: "Claude Sonnet" }
    ]);

    await gateway.handleUpdate(message(7, "/models") as never);

    expect(callbacks.listModels).toHaveBeenCalledWith("agent-7");
    expect(sent()).toContainEqual(expect.objectContaining({
      message_thread_id: 7,
      text: "Available models (page 1):\ngithub-copilot/gpt-4o - GPT-4o\nanthropic/claude-sonnet - Claude Sonnet"
    }));
  });

  it("shows the current model in an agent topic", async () => {
    const { gateway, callbacks, sent } = setup();
    callbacks.getCurrentModel.mockResolvedValue({
      providerId: "github-copilot",
      modelId: "gpt-4o",
      modelName: "GPT-4o"
    });

    await gateway.handleUpdate(message(7, "/model") as never);

    expect(callbacks.getCurrentModel).toHaveBeenCalledWith("agent-7");
    expect(sent()).toContainEqual(expect.objectContaining({
      message_thread_id: 7,
      text: "Current model: github-copilot/gpt-4o - GPT-4o"
    }));
  });

  it("reports when model information is unavailable", async () => {
    const { gateway, callbacks, sent } = setup();
    callbacks.getCurrentModel.mockResolvedValue(undefined);

    await gateway.handleUpdate(message(7, "/model") as never);

    expect(sent()).toContainEqual(expect.objectContaining({
      message_thread_id: 7,
      text: "No model information is available for this agent."
    }));
  });

  it("searches available models by provider, ID or name", async () => {
    const { gateway, callbacks, sent } = setup();
    callbacks.listModels.mockResolvedValue([
      { providerId: "github-copilot", providerName: "GitHub Copilot", modelId: "gpt-4o", modelName: "GPT-4o" },
      { providerId: "anthropic", providerName: "Anthropic", modelId: "claude-sonnet", modelName: "Claude Sonnet" }
    ]);

    await gateway.handleUpdate(message(7, "/models GPT") as never);

    expect(sent()).toContainEqual(expect.objectContaining({
      message_thread_id: 7,
      text: 'Models matching "GPT" (page 1):\ngithub-copilot/gpt-4o - GPT-4o'
    }));
  });

  it("sets a model through the models command", async () => {
    const { gateway, callbacks, sent } = setup();

    await gateway.handleUpdate(message(7, "/models set github-copilot/gpt-4o") as never);

    expect(callbacks.setModel).toHaveBeenCalledWith("agent-7", "github-copilot", "gpt-4o");
    expect(sent()).toContainEqual(expect.objectContaining({
      message_thread_id: 7,
      text: "Model set to github-copilot/gpt-4o."
    }));
  });

  it("loads another page of available models from the inline button", async () => {
    const { gateway, callbacks, sent } = setup();
    callbacks.listModels.mockResolvedValue(Array.from({ length: 12 }, (_, index) => ({
      providerId: "provider",
      providerName: "Provider",
      modelId: `model-${index + 1}`,
      modelName: `Model ${index + 1}`
    })));

    await gateway.handleUpdate(message(7, "/models") as never);

    const initialCall = sent().find(payload => payload.text?.startsWith("Available models"));
    const firstModelCallback = initialCall?.reply_markup.inline_keyboard
      .find(row => row[0]?.text === "Set Model 1")?.[0]?.callback_data;
    expect(firstModelCallback).toMatch(/^ams:[\da-f-]{36}$/);
    expect(initialCall?.reply_markup.inline_keyboard).toContainEqual([
      { text: "Load next page", callback_data: "amodel:1" }
    ]);

    await gateway.handleUpdate({
      update_id: 2,
      callback_query: {
        id: "models-next",
        from: { id: 123, is_bot: false },
        message: {
          message_id: 501,
          message_thread_id: 7,
          chat: { id: 123, type: "private" }
        },
        data: "amodel:1"
      }
    } as never);

    expect(callbacks.listModels).toHaveBeenCalledTimes(1);
    expect(sent()).toContainEqual(expect.objectContaining({
      message_thread_id: 7,
      text: expect.stringContaining("Available models (page 2):\nprovider/model-11 - Model 11\nprovider/model-12 - Model 12")
    }));

    await gateway.handleUpdate({
      update_id: 3,
      callback_query: {
        id: "models-set-first-page",
        from: { id: 123, is_bot: false },
        message: {
          message_id: 500,
          message_thread_id: 7,
          chat: { id: 123, type: "private" }
        },
        data: firstModelCallback
      }
    } as never);
    expect(callbacks.setModel).toHaveBeenCalledWith("agent-7", "provider", "model-1");
  });

  it("sets a model through the inline model button", async () => {
    const { gateway, callbacks, sent } = setup();
    callbacks.listModels.mockResolvedValue([
      { providerId: "github-copilot", providerName: "GitHub Copilot", modelId: "gpt-4o", modelName: "GPT-4o" }
    ]);
    await gateway.handleUpdate(message(7, "/models") as never);
    const initialCall = sent().find(payload => payload.text?.startsWith("Available models"));
    const modelCallback = initialCall?.reply_markup.inline_keyboard[0]?.[0]?.callback_data;

    await gateway.handleUpdate({
      update_id: 2,
      callback_query: {
        id: "models-set",
        from: { id: 123, is_bot: false },
        message: {
          message_id: 501,
          message_thread_id: 7,
          chat: { id: 123, type: "private" }
        },
        data: modelCallback
      }
    } as never);

    expect(callbacks.setModel).toHaveBeenCalledWith("agent-7", "github-copilot", "gpt-4o");
    expect(sent()).toContainEqual(expect.objectContaining({
      message_thread_id: 7,
      text: "Model set to github-copilot/gpt-4o - GPT-4o."
    }));
  });

  it("creates an agent through the guided inline-keyboard wizard", async () => {
    const catalog = { list: vi.fn().mockResolvedValue([
      { id: "software-architect", name: "Software Architect" }
    ]) };
    const onMessage = vi.fn();
    const createAgent = vi.fn().mockResolvedValue({
      id: "agent-1", displayName: "Alex", identityId: "software-architect", identityVersion: "1.0"
    });
    const callbacks = {
      getPendingByThread: vi.fn(), submitAnswer: vi.fn(), getPendingPermissionByThread: vi.fn(),
      submitPermissionReply: vi.fn(), listProviderAuth: vi.fn(), listModels: vi.fn(), setModel: vi.fn(), getCurrentModel: vi.fn(), authorizeProviderOAuth: vi.fn(),
      completeProviderOAuth: vi.fn()
    };
    let messageId = 200;
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response(JSON.stringify({
      ok: true, result: { message_id: messageId++ }
    }))));
    const gateway = new TelegramGateway(
      { getByTopic: vi.fn() } as never, catalog as never, onMessage, createAgent, callbacks
    );
    await gateway.handleUpdate({
      update_id: 1,
      message: {
        message_id: 200, chat: { id: 123, type: "private" },
        from: { id: 123, is_bot: false }, text: "/create"
      }
    } as never);
    await gateway.handleUpdate({
      update_id: 2,
      callback_query: {
        id: "query-1", from: { id: 123, is_bot: false },
        message: { message_id: 201, chat: { id: 123, type: "private" } } as never,
        data: "ac_identity:0"
      }
    } as never);
    await gateway.handleUpdate({
      update_id: 3,
      message: {
        message_id: 202, chat: { id: 123, type: "private" },
        from: { id: 123, is_bot: false }, text: "Alex"
      }
    } as never);
    await gateway.handleUpdate({
      update_id: 3,
      callback_query: {
        id: "query-2", from: { id: 123, is_bot: false },
        message: { message_id: 202, chat: { id: 123, type: "private" } } as never,
        data: "ac_confirm"
      }
    } as never);
    expect(createAgent).toHaveBeenCalledWith("software-architect", "Alex");
  });

  it("shares creation state between the menu, name messages and cancel callback", async () => {
    const { gateway, catalog, createAgent, sent } = setup();
    catalog.list.mockResolvedValue([{ id: "test", name: "Test", version: "1" }]);
    const click = async (data: string) => gateway.handleUpdate({
      update_id: 2,
      callback_query: {
        id: data, from: { id: 123, is_bot: false },
        message: { message_id: 501, chat: { id: 123, type: "private" } }, data
      }
    });
    await gateway.handleUpdate(message(7, "/start", { message_thread_id: undefined }) as never);
    await gateway.handleUpdate(message(7, "Agent menu", { message_thread_id: undefined }) as never);
    await gateway.handleUpdate(message(7, "/create", { message_thread_id: undefined }) as never);
    await click("ac_identity:0");
    await gateway.handleUpdate(message(7, " Alex ", { message_thread_id: undefined }));
    await click("ac_cancel");
    await click("ac_confirm");
    expect(createAgent).not.toHaveBeenCalled();
    expect(sent()).toContainEqual(expect.objectContaining({
      callback_query_id: "ac_confirm", text: "The creation request expired.", show_alert: true
    }));
  });

  it("routes only the configured owner in the correct private topic", async () => {
    const { gateway, onMessage, sent } = setup();
    await gateway.handleUpdate(message(7, "hello"));
    await gateway.handleUpdate(message(8, "second"));
    await gateway.handleUpdate(message(7, "intruder", { from: { id: 456, is_bot: false } }));
    await gateway.handleUpdate(message(7, "group", { chat: { id: 123, type: "supergroup" } }));
    await gateway.handleUpdate(message(99, "unknown"));
    expect(onMessage.mock.calls.map(([instanceId, text]) => [instanceId, text]))
      .toEqual([["agent-7", "hello"], ["agent-8", "second"]]);
    expect(sent().filter(payload => !("draft_id" in payload))).toEqual([
      { chat_id: "123", message_thread_id: 7, text: "response: hello", parse_mode: "HTML" },
      { chat_id: "123", message_thread_id: 8, text: "response: second", parse_mode: "HTML" }
    ]);
  });

  it("renames the agent when its Telegram topic is renamed", async () => {
    const { gateway, registry, onMessage } = setup();
    await gateway.handleUpdate({
      update_id: 1,
      message: {
        message_id: 10,
        message_thread_id: 7,
        chat: { id: 123, type: "private" },
        from: { id: 123, is_bot: false },
        forum_topic_edited: { name: "Renamed Agent" }
      }
    } as never);
    expect(registry.update).toHaveBeenCalledWith("agent-7", { displayName: "Renamed Agent" });
    expect(onMessage).not.toHaveBeenCalled();
  });

  it("sends plain text when Telegram rich text mode is disabled", async () => {
    config.TELEGRAM_MESSAGE_FORMAT_MODE = "raw";
    const { gateway, onMessage, sent } = setup();
    onMessage.mockResolvedValueOnce("**bold** and `code`");
    await gateway.handleUpdate(message(7, "hello"));
    expect(sent()).toContainEqual({
      chat_id: "123",
      message_thread_id: 7,
      text: "**bold** and `code`"
    });
  });

  it("falls back to plain text when Telegram rejects rich text", async () => {
    const { gateway, onMessage, fetchMock, sent } = setup();
    onMessage.mockResolvedValueOnce("<tag> & **bold**");
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body));
      if (payload.parse_mode === "HTML") {
        return new Response(JSON.stringify({ ok: false, description: "Bad Request: can't parse entities" }), { status: 400 });
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 101 } }), { status: 200 });
    });
    await gateway.handleUpdate(message(7, "hello"));
    expect(sent()).toContainEqual({
      chat_id: "123",
      message_thread_id: 7,
      text: "<tag> & **bold**"
    });
  });

  it("routes replies to the exact pending question or permission, not to the prompt", async () => {
    const { gateway, callbacks, onMessage, sent } = setup();
    const question = { agentId: "agent-7", questionId: "q", channelId: "7" };
    const permission = { agentId: "agent-7", permissionId: "p", channelId: "7", always: ["scope"] };
    callbacks.getPendingByThread.mockReturnValueOnce(question);
    await gateway.handleUpdate(message(7, "2", { reply_to_message: { message_id: 45 } }));
    callbacks.getPendingPermissionByThread.mockReturnValueOnce(permission);
    await gateway.handleUpdate(message(7, "always allow", { reply_to_message: { message_id: 46 } }));
    expect(callbacks.getPendingByThread).toHaveBeenNthCalledWith(1, "7", "45");
    expect(callbacks.submitAnswer).toHaveBeenCalledWith(question, "123", "2");
    expect(callbacks.submitPermissionReply).toHaveBeenCalledWith(permission, "123", "always");
    expect(onMessage).not.toHaveBeenCalled();
    expect(sent()[0]).toMatchObject({ message_thread_id: 7, reply_parameters: { message_id: 45 } });
  });

  it("rejects persistent permission when no persistent scope exists", async () => {
    const { gateway, callbacks, onMessage, sent } = setup();
    callbacks.getPendingPermissionByThread.mockReturnValue({ permissionId: "p", always: [] });
    await gateway.handleUpdate(message(7, "always allow", { reply_to_message: { message_id: 46 } }));
    expect(callbacks.submitPermissionReply).not.toHaveBeenCalled();
    expect(onMessage).not.toHaveBeenCalled();
    expect(sent()[0].text).toContain("allow once, deny");
  });

  it("allows question replies while an agent prompt is still running", async () => {
    const { gateway, callbacks, onMessage } = setup();
    let finish!: (value: string) => void;
    onMessage.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const prompt = gateway.handleUpdate(message(7, "long request"));
    await vi.waitFor(() => expect(onMessage).toHaveBeenCalled());
    const question = { agentId: "agent-7", questionId: "q", channelId: "7" };
    callbacks.getPendingByThread.mockReturnValue(question);
    await gateway.handleUpdate(message(7, "yes", { reply_to_message: { message_id: 45 } }));
    expect(callbacks.submitAnswer).toHaveBeenCalledWith(question, "123", "yes");
    finish("done");
    await prompt;
  });

  it("continues queued prompts after a previous prompt fails", async () => {
    const { gateway, onMessage } = setup();
    let fail!: (error: Error) => void;
    onMessage.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    const first = gateway.handleUpdate(message(7, "first"));
    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledTimes(1));
    const second = gateway.handleUpdate(message(7, "second"));
    fail(new Error("prompt failed"));
    await Promise.all([first, second]);
    expect(onMessage).toHaveBeenCalledTimes(2);
  });

  it("creates topics, chunks long responses and uploads files into the topic", async () => {
    const { gateway, fetchMock, sent } = setup();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, result: { message_thread_id: 7 } })));
    await expect(gateway.createTopic("Agent")).resolves.toBe("7");
    await gateway.postMessage("7", "x".repeat(4097));
    await gateway.uploadFile("7", "report.txt", Buffer.from("ok"), "done");
    expect(sent()[0]).toEqual({ chat_id: "123", name: "Agent" });
    expect(sent()[1].text).toHaveLength(4096);
    expect(sent()[2].text).toHaveLength(1);
    const form = sent()[3] as FormData;
    expect(form.get("chat_id")).toBe("123");
    expect(form.get("message_thread_id")).toBe("7");
    expect(form.get("caption")).toBe("done");
  });

  it("rejects invalid topic IDs and reports Telegram API errors", async () => {
    const { gateway, fetchMock } = setup();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, result: {} })));
    await expect(gateway.createTopic("Agent")).rejects.toThrow("valid topic ID");
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, description: "topics disabled" }), { status: 400 }));
    await expect(gateway.createTopic("Agent")).rejects.toThrow("topics disabled");
  });

  it("preserves long questions and associates the final reply message", async () => {
    const { gateway, sent } = setup();
    const request = {
      id: "q", sessionID: "s",
      questions: [{ question: "x".repeat(5000), options: [{ label: "yes" }] }]
    };
    await expect(gateway.postQuestion("7", "Agent", request)).resolves.toBe("102");
    const messages = sent();
    expect(messages).toHaveLength(3);
    expect(messages[0].text.length).toBeLessThanOrEqual(4096);
    expect(messages[1].text.length).toBeLessThanOrEqual(4096);
    expect(messages[0].text + messages[1].text).toContain("x".repeat(5000));
    expect(messages[2].text).toContain("Reply to this message");
  });

  it("downloads and transcribes a voice message before sending the prompt", async () => {
    config.TRANSCRIPTION_API_KEY = "transcription-test";
    config.TRANSCRIPTION_API_BASE_URL = "https://transcription.example/v1";
    const { gateway, onMessage, fetchMock } = setup();
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith("/getFile")) {
        return new Response(JSON.stringify({ ok: true, result: { file_path: "voice/file.ogg", file_size: 4 } }));
      }
      if (target.includes("/file/bot")) return new Response(Buffer.from("data"));
      if (target.includes("transcription.example")) return new Response(JSON.stringify({ text: "spoken words" }));
      expect(init?.method).toBe("POST");
      return new Response(JSON.stringify({ ok: true, result: { message_id: 100 } }));
    });
    await gateway.handleUpdate(message(7, "", { voice: { file_id: "voice-id", mime_type: "audio/ogg", file_size: 4 } }));
    expect(onMessage.mock.calls[0]?.slice(0, 2)).toEqual(["agent-7", "spoken words"]);
    expect(onMessage.mock.calls[0]?.[3]).toEqual({ filename: "audio.ogg", content: Buffer.from("data") });
  });

  it("forwards a document and its caption to the agent", async () => {
    const { gateway, onMessage, fetchMock } = setup();
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith("/getFile")) return new Response(JSON.stringify({ ok: true, result: { file_path: "documents/a.pdf" } }));
      if (url.includes("/file/bot")) return new Response(Buffer.from("pdf"));
      return new Response(JSON.stringify({ ok: true, result: { message_id: 100 } }));
    });
    await gateway.handleUpdate(message(7, "", {
      text: undefined, caption: "/analyze this", document: { file_id: "doc", file_name: "a.pdf" }
    }));
    expect(onMessage).toHaveBeenCalledWith("agent-7", "/analyze this", expect.any(Object), {
      filename: "a.pdf", content: Buffer.from("pdf")
    });
  });

  it("downloads the largest photo without requiring a caption", async () => {
    const { gateway, onMessage, fetchMock } = setup();
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/getFile")) {
        expect(JSON.parse(String(init?.body))).toEqual({ file_id: "large" });
        return new Response(JSON.stringify({ ok: true, result: { file_path: "photos/image.jpg" } }));
      }
      if (url.includes("/file/bot")) return new Response(Buffer.from("image"));
      return new Response(JSON.stringify({ ok: true, result: { message_id: 100 } }));
    });
    await gateway.handleUpdate(message(7, "", { photo: [{ file_id: "small" }, { file_id: "large" }] }));
    expect(onMessage.mock.calls[0]?.[3]).toEqual({ filename: "photo.jpg", content: Buffer.from("image") });
  });

  it("forwards audio even when transcription is not configured", async () => {
    config.TRANSCRIPTION_API_KEY = undefined;
    config.TRANSCRIPTION_API_BASE_URL = undefined;
    const { gateway, onMessage, fetchMock } = setup();
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith("/getFile")) return new Response(JSON.stringify({ ok: true, result: { file_path: "voice/a.ogg" } }));
      if (url.includes("/file/bot")) return new Response(Buffer.from("audio"));
      return new Response(JSON.stringify({ ok: true, result: { message_id: 100 } }));
    });
    await gateway.handleUpdate(message(7, "", { voice: { file_id: "voice" } }));
    expect(onMessage).toHaveBeenCalledWith("agent-7", "", expect.any(Object), {
      filename: "audio.ogg", content: Buffer.from("audio")
    });
  });

  it("rejects oversized downloads even when Telegram omits the size", async () => {
    const { gateway, onMessage, fetchMock } = setup();
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith("/getFile")) return new Response(JSON.stringify({ ok: true, result: { file_path: "documents/a" } }));
      if (url.includes("/file/bot")) return new Response(Buffer.alloc(20 * 1024 * 1024 + 1));
      return new Response(JSON.stringify({ ok: true, result: { message_id: 100 } }));
    });
    await gateway.handleUpdate(message(7, "", { document: { file_id: "doc" } }));
    expect(onMessage).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(([, init]) => init?.body &&
      JSON.parse(String(init.body)).text === "Telegram files cannot exceed 20 MB.")).toBe(true);
  });

  it("rejects file attachments to a pending question without answering it", async () => {
    const { gateway, callbacks, onMessage, sent } = setup();
    callbacks.getPendingByThread.mockReturnValue({ questionId: "q" });
    await gateway.handleUpdate(message(7, "", {
      reply_to_message: { message_id: 501 }, document: { file_id: "doc" }
    }));
    expect(callbacks.submitAnswer).not.toHaveBeenCalled();
    expect(onMessage).not.toHaveBeenCalled();
    expect(sent()).toContainEqual(expect.objectContaining({ text: expect.stringContaining("not a file") }));
  });

  it("persists polling offsets per bot and keeps polling while a prompt is running", async () => {
    const { gateway, onMessage, fetchMock } = setup();
    let finish!: (value: string) => void;
    onMessage.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    let pollCount = 0;
    const pollPayloads: Array<Record<string, unknown>> = [];
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/getMe")) return new Response(JSON.stringify({ ok: true, result: { id: 999 } }));
      if (url.endsWith("/getWebhookInfo")) return new Response(JSON.stringify({ ok: true, result: { url: "" } }));
      if (url.endsWith("/getUpdates")) {
        pollPayloads.push(JSON.parse(String(init?.body)));
        pollCount++;
        if (pollCount === 1) return new Response(JSON.stringify({ ok: true, result: [message(7, "long")] }));
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 100 } }));
    });
    await gateway.start();
    await vi.waitFor(() => expect(pollPayloads).toHaveLength(2));
    expect(pollPayloads[0]).not.toHaveProperty("offset");
    expect(pollPayloads[1].offset).toBe(2);
    expect(offsets.get("999")).toBe(2);
    expect(onMessage.mock.calls[0]?.slice(0, 2)).toEqual(["agent-7", "long"]);
    finish("done");
    await gateway.stop();

    await gateway.start();
    await vi.waitFor(() => expect(pollPayloads).toHaveLength(3));
    expect(pollPayloads[2].offset).toBe(2);
    await gateway.stop();
  });

  it("fails startup when a webhook would prevent long polling", async () => {
    const { gateway, fetchMock } = setup();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, result: { id: 999 } })));
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, result: { url: "https://example.test/hook" } })));
    await expect(gateway.start()).rejects.toThrow("webhook is configured");
  });

  it("creates agents and restricts management commands to the owner", async () => {
    const { registry, callbacks } = setup();
    const createAgent = vi.fn().mockResolvedValue({ id: "agent-7", displayName: "Agent", identityId: "test", identityVersion: "1" });
    const gateway = new TelegramGateway(registry as never, { list: vi.fn().mockResolvedValue([]) } as never,
      vi.fn(), createAgent, callbacks);
    await gateway.handleUpdate(message(7, "/agent_create test Agent"));
    await gateway.handleUpdate(message(7, "/agent_create test Intruder", { from: { id: 456, is_bot: false } }));
    expect(createAgent).toHaveBeenCalledOnce();
    expect(createAgent).toHaveBeenCalledWith("test", "Agent");
  });
});

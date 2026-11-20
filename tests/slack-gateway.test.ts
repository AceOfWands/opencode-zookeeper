import { beforeEach, describe, expect, it, vi } from "vitest";

const { app, appConstructor, eventHandlers, messageHandlers } = vi.hoisted(() => {
  const handlers = new Map<string, (payload: {
    event: {
      channel: string;
      user?: string;
      reaction?: string;
      item?: { type?: string; channel?: string; ts?: string };
    };
  }) => Promise<void>>();
  const messages = new Map<string, (payload: unknown) => Promise<void>>();
  const mockedApp = {
    command: vi.fn(),
    event: vi.fn((name: string, handler: unknown) => {
      handlers.set(name, handler as (payload: { event: { channel: string } }) => Promise<void>);
    }),
    message: vi.fn((handler: unknown) => messages.set("message", handler as (payload: unknown) => Promise<void>)),
    client: {
      conversations: { list: vi.fn(), replies: vi.fn() },
      files: { info: vi.fn(), uploadV2: vi.fn().mockResolvedValue({ ok: true }) },
      chat: { postMessage: vi.fn().mockResolvedValue({ ts: "question-ts" }) }
    },
    start: vi.fn(),
    stop: vi.fn()
  };
  return {
    app: mockedApp,
    appConstructor: vi.fn(function () { return mockedApp; }),
    eventHandlers: handlers,
    messageHandlers: messages
  };
});

vi.mock("@slack/bolt", () => ({ App: appConstructor }));
vi.mock("../src/config.js", () => ({
  config: {
    SLACK_BOT_TOKEN: "bot-token",
    SLACK_APP_TOKEN: "app-token",
    SLACK_OWNER_USER_ID: "owner",
    TRANSCRIPTION_API_KEY: "transcription-key",
    TRANSCRIPTION_API_BASE_URL: "https://transcription.example/v1",
    TRANSCRIPTION_MODEL: "whisper-1"
  },
  slackConfigured: () => true
}));
vi.mock("../src/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { SlackGateway } from "../src/slack/gateway.js";

describe("SlackGateway channel lifecycle", () => {
  beforeEach(() => {
    eventHandlers.clear();
    messageHandlers.clear();
    app.event.mockClear();
    app.message.mockClear();
    app.client.files.info.mockReset();
    app.client.files.uploadV2.mockReset();
    app.client.conversations.replies.mockReset();
    app.client.chat.postMessage.mockClear();
  });

  it("handles private and public channel deletion and archive events", async () => {
    const onArchived = vi.fn().mockResolvedValue(undefined);
    const onDeleted = vi.fn().mockResolvedValue(undefined);
    new SlackGateway({} as never, {} as never, vi.fn(), vi.fn(), onArchived, onDeleted, {
      getPendingByThread: vi.fn(),
      submitAnswer: vi.fn(),
      getPendingPermissionByThread: vi.fn(),
      submitPermissionReply: vi.fn()
    });

    await eventHandlers.get("channel_archive")!({ event: { channel: "C-archived" } });
    await eventHandlers.get("channel_deleted")!({ event: { channel: "C-deleted" } });
    await eventHandlers.get("group_deleted")!({ event: { channel: "G-deleted" } });

    expect(onArchived).toHaveBeenCalledWith("C-archived");
    expect(onDeleted).toHaveBeenCalledWith("C-deleted");
    expect(onDeleted).toHaveBeenCalledWith("G-deleted");
  });

  it("passes messages from stopped agents to the message handler", async () => {
    const onMessage = vi.fn().mockResolvedValue(undefined);
    const registry = {
      getByChannel: vi.fn().mockReturnValue({ id: "agent-1", status: "stopped" })
    };
    new SlackGateway(registry as never, {} as never, onMessage, vi.fn(), vi.fn(), vi.fn(), {
      getPendingByThread: vi.fn(),
      submitAnswer: vi.fn(),
      getPendingPermissionByThread: vi.fn(),
      submitPermissionReply: vi.fn()
    });

    await messageHandlers.get("message")!({
      message: { channel: "C-stopped", user: "U-human", text: "Hello" },
      say: vi.fn()
    });

    expect(onMessage).toHaveBeenCalledWith("agent-1", "Hello", "C-stopped");
  });

  it("posts an agent response to the channel even when the user message is in a thread", async () => {
    const onMessage = vi.fn().mockResolvedValue("Final answer");
    const registry = {
      getByChannel: vi.fn().mockReturnValue({ id: "agent-1", status: "running" })
    };
    new SlackGateway(registry as never, {} as never, onMessage, vi.fn(), vi.fn(), vi.fn(), {
      getPendingByThread: vi.fn(),
      submitAnswer: vi.fn(),
      getPendingPermissionByThread: vi.fn(),
      submitPermissionReply: vi.fn()
    });

    await messageHandlers.get("message")!({
      message: { channel: "C-agent", user: "U-human", text: "Continue", thread_ts: "existing-thread" },
      say: vi.fn()
    });

    expect(onMessage).toHaveBeenCalledWith("agent-1", "Continue", "C-agent");
    expect(app.client.chat.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      channel: "C-agent",
      text: "Final answer"
    }));
    expect(app.client.chat.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({
      thread_ts: "existing-thread"
    }));
  });

  it("transcribes Slack audio and forwards the transcript as text", async () => {
    const onMessage = vi.fn().mockResolvedValue(undefined);
    const registry = {
      getByChannel: vi.fn().mockReturnValue({ id: "agent-1", status: "running" })
    };
    app.client.files.info.mockResolvedValue({
      file: {
        id: "F-audio",
        name: "request.m4a",
        mimetype: "audio/mp4",
        size: 12,
        url_private_download: "https://files.slack.com/files-pri/F-audio/download"
      }
    });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3])))
      .mockResolvedValueOnce(new Response(JSON.stringify({ text: "Please review the deployment." })));
    vi.stubGlobal("fetch", fetchMock);
    try {
      new SlackGateway(registry as never, {} as never, onMessage, vi.fn(), vi.fn(), vi.fn(), {
        getPendingByThread: vi.fn(),
        submitAnswer: vi.fn(),
        getPendingPermissionByThread: vi.fn(),
        submitPermissionReply: vi.fn()
      });

      await messageHandlers.get("message")!({
        message: {
          channel: "C-agent",
          user: "U-human",
          text: "Context",
          subtype: "file_share",
          files: [{ id: "F-audio", name: "request.m4a", mimetype: "audio/mp4" }]
        },
        say: vi.fn(),
        client: app.client
      });

      expect(fetchMock).toHaveBeenNthCalledWith(1,
        new URL("https://files.slack.com/files-pri/F-audio/download"),
        { headers: { authorization: "Bearer bot-token" } }
      );
      expect(fetchMock).toHaveBeenNthCalledWith(2, new URL("https://transcription.example/v1/audio/transcriptions"), expect.objectContaining({
        method: "POST",
        headers: { authorization: "Bearer transcription-key" },
        body: expect.any(FormData)
      }));
      const requestForm = fetchMock.mock.calls[1][1].body as FormData;
      expect(requestForm.get("model")).toBe("whisper-1");
      expect(onMessage).toHaveBeenCalledWith(
        "agent-1",
        "Context\n\nPlease review the deployment.",
        "C-agent"
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("routes an owner reply in the question thread to OpenCode instead of starting another prompt", async () => {
    const onMessage = vi.fn().mockResolvedValue(undefined);
    const pending = {
      agentId: "agent-1",
      questionId: "question-1",
      sessionId: "session-1",
      channelId: "C-agent",
      threadTs: "question-ts",
      questions: [],
      status: "pending" as const
    };
    const submitAnswer = vi.fn().mockResolvedValue(undefined);
    const registry = {
      getByChannel: vi.fn().mockReturnValue({ id: "agent-1", status: "running" })
    };
    new SlackGateway(registry as never, {} as never, onMessage, vi.fn(), vi.fn(), vi.fn(), {
      getPendingByThread: vi.fn().mockReturnValue(pending),
      submitAnswer,
      getPendingPermissionByThread: vi.fn(),
      submitPermissionReply: vi.fn()
    });
    const say = vi.fn();

    await messageHandlers.get("message")!({
      message: { channel: "C-agent", user: "owner", text: "Use TypeScript", thread_ts: "question-ts" },
      say
    });

    expect(submitAnswer).toHaveBeenCalledWith(pending, "owner", "Use TypeScript");
    expect(onMessage).not.toHaveBeenCalled();
    expect(app.client.chat.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      channel: "C-agent",
      thread_ts: "question-ts",
      text: "Answer sent. The agent is continuing."
    }));
    expect(say).not.toHaveBeenCalled();
  });

  it("accepts only explicit permission decisions in the mapped Slack thread", async () => {
    const onMessage = vi.fn().mockResolvedValue(undefined);
    const pending = {
      agentId: "agent-1",
      permissionId: "per-1",
      sessionId: "session-1",
      channelId: "C-agent",
      threadTs: "permission-ts",
      permission: "bash",
      patterns: ["npm test"],
      always: ["npm test"],
      metadata: {},
      status: "pending" as const
    };
    const submitPermissionReply = vi.fn().mockResolvedValue(undefined);
    const registry = {
      getByChannel: vi.fn().mockReturnValue({ id: "agent-1", status: "running" })
    };
    new SlackGateway(registry as never, {} as never, onMessage, vi.fn(), vi.fn(), vi.fn(), {
      getPendingByThread: vi.fn(),
      submitAnswer: vi.fn(),
      getPendingPermissionByThread: vi.fn().mockReturnValue(pending),
      submitPermissionReply
    });

    await messageHandlers.get("message")!({
      message: { channel: "C-agent", user: "owner", text: "always allow", thread_ts: "permission-ts" },
      say: vi.fn()
    });

    expect(submitPermissionReply).toHaveBeenCalledWith(pending, "owner", "always");
    expect(onMessage).not.toHaveBeenCalled();
    expect(app.client.chat.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      channel: "C-agent",
      thread_ts: "permission-ts",
      text: "Permission granted for the listed persistent scope."
    }));
  });

  it("allows a pending permission request when the owner adds a check mark reaction", async () => {
    const pending = {
      agentId: "agent-1",
      permissionId: "per-reaction",
      sessionId: "session-1",
      channelId: "C-agent",
      threadTs: "permission-ts",
      permission: "bash",
      patterns: ["npm test"],
      always: [],
      metadata: {},
      status: "pending" as const
    };
    const submitPermissionReply = vi.fn().mockResolvedValue(undefined);
    const registry = {
      getByChannel: vi.fn().mockReturnValue({ id: "agent-1", status: "running" })
    };
    const getPendingPermissionByThread = vi.fn().mockReturnValue(pending);
    new SlackGateway(registry as never, {} as never, vi.fn(), vi.fn(), vi.fn(), vi.fn(), {
      getPendingByThread: vi.fn(),
      submitAnswer: vi.fn(),
      getPendingPermissionByThread,
      submitPermissionReply
    });

    await eventHandlers.get("reaction_added")!({
      event: {
        reaction: "white_check_mark",
        user: "owner",
        item: { type: "message", channel: "C-agent", ts: "permission-ts" }
      }
    });

    expect(getPendingPermissionByThread).toHaveBeenCalledWith("C-agent", "permission-ts");
    expect(submitPermissionReply).toHaveBeenCalledWith(pending, "owner", "once");
    expect(app.client.chat.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      channel: "C-agent",
      thread_ts: "permission-ts",
      text: "Permission granted for this request only."
    }));
  });

  it("resolves a reaction on a Slack thread reply to the permission root", async () => {
    const pending = {
      agentId: "agent-1",
      permissionId: "per-reaction-reply",
      sessionId: "session-1",
      channelId: "C-agent",
      threadTs: "permission-ts",
      permission: "bash",
      patterns: ["npm test"],
      always: [],
      metadata: {},
      status: "pending" as const
    };
    const submitPermissionReply = vi.fn().mockResolvedValue(undefined);
    const getPendingPermissionByThread = vi.fn()
      .mockReturnValueOnce(undefined)
      .mockReturnValueOnce(pending);
    const registry = {
      getByChannel: vi.fn().mockReturnValue({ id: "agent-1", status: "running" })
    };
    app.client.conversations.replies.mockResolvedValue({
      messages: [{ ts: "reply-ts", thread_ts: "permission-ts" }]
    });
    new SlackGateway(registry as never, {} as never, vi.fn(), vi.fn(), vi.fn(), vi.fn(), {
      getPendingByThread: vi.fn(),
      submitAnswer: vi.fn(),
      getPendingPermissionByThread,
      submitPermissionReply
    });

    await eventHandlers.get("reaction_added")!({
      event: {
        reaction: "white_check_mark",
        user: "owner",
        item: { type: "message", channel: "C-agent", ts: "reply-ts" }
      }
    });

    expect(app.client.conversations.replies).toHaveBeenCalledWith({
      channel: "C-agent",
      ts: "reply-ts",
      limit: 1
    });
    expect(getPendingPermissionByThread).toHaveBeenNthCalledWith(2, "C-agent", "permission-ts");
    expect(submitPermissionReply).toHaveBeenCalledWith(pending, "owner", "once");
  });

  it("does not allow another Slack user to decide a permission with a check mark reaction", async () => {
    const pending = {
      agentId: "agent-1",
      permissionId: "per-reaction-owner",
      sessionId: "session-1",
      channelId: "C-agent",
      threadTs: "permission-ts",
      permission: "edit",
      patterns: ["src/app.ts"],
      always: [],
      metadata: {},
      status: "pending" as const
    };
    const submitPermissionReply = vi.fn().mockResolvedValue(undefined);
    const registry = {
      getByChannel: vi.fn().mockReturnValue({ id: "agent-1", status: "running" })
    };
    new SlackGateway(registry as never, {} as never, vi.fn(), vi.fn(), vi.fn(), vi.fn(), {
      getPendingByThread: vi.fn(),
      submitAnswer: vi.fn(),
      getPendingPermissionByThread: vi.fn().mockReturnValue(pending),
      submitPermissionReply
    });

    await eventHandlers.get("reaction_added")!({
      event: {
        reaction: "white_check_mark",
        user: "U-other",
        item: { type: "message", channel: "C-agent", ts: "permission-ts" }
      }
    });

    expect(submitPermissionReply).not.toHaveBeenCalled();
    expect(app.client.chat.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      channel: "C-agent",
      thread_ts: "permission-ts",
      text: "Only the configured Slack owner can answer this permission request."
    }));
  });

  it("does not grant a persistent permission when OpenCode provided no persistent scope", async () => {
    const pending = {
      agentId: "agent-1",
      permissionId: "per-2",
      sessionId: "session-1",
      channelId: "C-agent",
      threadTs: "permission-ts",
      permission: "edit",
      patterns: ["src/app.ts"],
      always: [],
      metadata: {},
      status: "pending" as const
    };
    const submitPermissionReply = vi.fn().mockResolvedValue(undefined);
    const registry = {
      getByChannel: vi.fn().mockReturnValue({ id: "agent-1", status: "running" })
    };
    new SlackGateway(registry as never, {} as never, vi.fn(), vi.fn(), vi.fn(), vi.fn(), {
      getPendingByThread: vi.fn(),
      submitAnswer: vi.fn(),
      getPendingPermissionByThread: vi.fn().mockReturnValue(pending),
      submitPermissionReply
    });
    const say = vi.fn();

    await messageHandlers.get("message")!({
      message: { channel: "C-agent", user: "owner", text: "always allow", thread_ts: "permission-ts" },
      say
    });

    expect(submitPermissionReply).not.toHaveBeenCalled();
    expect(say).toHaveBeenCalledWith(expect.objectContaining({
      text: expect.stringContaining("allow once"),
      thread_ts: "permission-ts"
    }));
  });

  it("posts the action, resources, persistent scope, and full metadata for review", async () => {
    const gateway = new SlackGateway({} as never, {} as never, vi.fn(), vi.fn(), vi.fn(), vi.fn(), {
      getPendingByThread: vi.fn(),
      submitAnswer: vi.fn(),
      getPendingPermissionByThread: vi.fn(),
      submitPermissionReply: vi.fn()
    });

    await expect(gateway.postPermission("C-agent", "Agent", {
      id: "per-3",
      sessionID: "session-1",
      permission: "bash",
      patterns: ["npm test"],
      always: ["npm test"],
      metadata: { input: { command: "npm test" } }
    })).resolves.toBe("question-ts");

    expect(app.client.chat.postMessage).toHaveBeenNthCalledWith(1, expect.objectContaining({
      channel: "C-agent",
      mrkdwn: false,
      text: expect.stringContaining("✅")
    }));
    expect(app.client.chat.postMessage).toHaveBeenNthCalledWith(2, expect.objectContaining({
      channel: "C-agent",
      thread_ts: "question-ts",
      text: expect.stringContaining('"command": "npm test"')
    }));
  });

  it("uploads a file to the requested Slack channel", async () => {
    const gateway = new SlackGateway({} as never, {} as never, vi.fn(), vi.fn(), vi.fn(), vi.fn(), {
      getPendingByThread: vi.fn(),
      submitAnswer: vi.fn(),
      getPendingPermissionByThread: vi.fn(),
      submitPermissionReply: vi.fn()
    });
    const content = Buffer.from("report");

    await gateway.uploadFile("C-agent", "report.txt", content, "The report is ready");

    expect(app.client.files.uploadV2).toHaveBeenCalledWith({
      channel_id: "C-agent",
      filename: "report.txt",
      file: content,
      initial_comment: "The report is ready"
    });
  });

  it("does not let another Slack user decide a pending permission request", async () => {
    const pending = {
      agentId: "agent-1",
      permissionId: "per-4",
      sessionId: "session-1",
      channelId: "C-agent",
      threadTs: "permission-ts",
      permission: "edit",
      patterns: ["src/app.ts"],
      always: [],
      metadata: {},
      status: "pending" as const
    };
    const submitPermissionReply = vi.fn().mockResolvedValue(undefined);
    const registry = {
      getByChannel: vi.fn().mockReturnValue({ id: "agent-1", status: "running" })
    };
    new SlackGateway(registry as never, {} as never, vi.fn(), vi.fn(), vi.fn(), vi.fn(), {
      getPendingByThread: vi.fn(),
      submitAnswer: vi.fn(),
      getPendingPermissionByThread: vi.fn().mockReturnValue(pending),
      submitPermissionReply
    });
    const say = vi.fn();

    await messageHandlers.get("message")!({
      message: { channel: "C-agent", user: "U-other", text: "allow once", thread_ts: "permission-ts" },
      say
    });

    expect(submitPermissionReply).not.toHaveBeenCalled();
    expect(say).toHaveBeenCalledWith(expect.objectContaining({
      text: "Only the configured Slack owner can answer this permission request.",
      thread_ts: "permission-ts"
    }));
  });
});

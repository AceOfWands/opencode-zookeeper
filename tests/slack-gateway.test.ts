import { beforeEach, describe, expect, it, vi } from "vitest";

const { app, appConstructor, eventHandlers, messageHandlers } = vi.hoisted(() => {
  const handlers = new Map<string, (payload: { event: { channel: string } }) => Promise<void>>();
  const messages = new Map<string, (payload: unknown) => Promise<void>>();
  const mockedApp = {
    command: vi.fn(),
    event: vi.fn((name: string, handler: unknown) => {
      handlers.set(name, handler as (payload: { event: { channel: string } }) => Promise<void>);
    }),
    message: vi.fn((handler: unknown) => messages.set("message", handler as (payload: unknown) => Promise<void>)),
    client: { conversations: { list: vi.fn() } },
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
  config: { SLACK_BOT_TOKEN: "bot-token", SLACK_APP_TOKEN: "app-token", SLACK_OWNER_USER_ID: "owner" },
  slackConfigured: () => true
}));
vi.mock("../src/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { SlackGateway } from "../src/slack/gateway.js";

describe("SlackGateway channel lifecycle", () => {
  beforeEach(() => {
    eventHandlers.clear();
    messageHandlers.clear();
    app.event.mockClear();
    app.message.mockClear();
  });

  it("handles private and public channel deletion and archive events", async () => {
    const onArchived = vi.fn().mockResolvedValue(undefined);
    const onDeleted = vi.fn().mockResolvedValue(undefined);
    new SlackGateway({} as never, {} as never, vi.fn(), vi.fn(), onArchived, onDeleted);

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
    new SlackGateway(registry as never, {} as never, onMessage, vi.fn(), vi.fn(), vi.fn());

    await messageHandlers.get("message")!({
      message: { channel: "C-stopped", user: "U-human", text: "Hello" },
      say: vi.fn()
    });

    expect(onMessage).toHaveBeenCalledWith("agent-1", "Hello", "C-stopped");
  });
});

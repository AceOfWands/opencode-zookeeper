import { beforeEach, describe, expect, it, vi } from "vitest";

const { app, appConstructor, eventHandlers } = vi.hoisted(() => {
  const handlers = new Map<string, (payload: { event: { channel: string } }) => Promise<void>>();
  const mockedApp = {
    command: vi.fn(),
    event: vi.fn((name: string, handler: unknown) => {
      handlers.set(name, handler as (payload: { event: { channel: string } }) => Promise<void>);
    }),
    message: vi.fn(),
    client: { conversations: { list: vi.fn() } },
    start: vi.fn(),
    stop: vi.fn()
  };
  return {
    app: mockedApp,
    appConstructor: vi.fn(function () { return mockedApp; }),
    eventHandlers: handlers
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
    app.event.mockClear();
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
});

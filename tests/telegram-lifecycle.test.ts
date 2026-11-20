import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { config } from "../src/config.js";
import { AgentLifecycleService } from "../src/agents/lifecycle.js";
import { AgentActivityCoordinator } from "../src/agents/activity.js";
import { OpenCodeClient } from "../src/opencode/client.js";

const originalRoot = config.instanceRoot;
const originalHostRoot = config.hostInstanceRoot;
let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "telegram-lifecycle-"));
  config.instanceRoot = root;
  config.hostInstanceRoot = root;
  vi.spyOn(OpenCodeClient.prototype, "waitForHealth").mockResolvedValue(undefined);
  vi.spyOn(OpenCodeClient.prototype, "createSession").mockResolvedValue({ id: "session" });
});

afterEach(async () => {
  vi.restoreAllMocks();
  config.instanceRoot = originalRoot;
  config.hostInstanceRoot = originalHostRoot;
  await rm(root, { recursive: true, force: true });
});

function setup() {
  const identity = {
    manifest: { id: "test", name: "Test", version: "1.0", environment: {} },
    root, fingerprint: "fingerprint"
  };
  let agent: Record<string, unknown> | undefined;
  const registry = {
    registerIdentity: vi.fn(),
    create: vi.fn((input: { id: string; topicId?: string }) => {
      agent = { ...input, telegramTopicId: input.topicId, status: "provisioning" };
    }),
    update: vi.fn((_id: string, fields: object) => { agent = { ...agent, ...fields }; }),
    get: vi.fn(() => agent),
    getByTopic: vi.fn((topicId: string) =>
      (agent as { telegramTopicId?: string } | undefined)?.telegramTopicId === topicId ? agent : undefined),
    getOpenCodePassword: vi.fn(() => "password"),
    remove: vi.fn(() => { agent = undefined; })
  };
  const runtime = {
    create: vi.fn().mockResolvedValue("container"),
    start: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
    endpointFor: vi.fn().mockResolvedValue("http://opencode")
  };
  const telegram = {
    createTopic: vi.fn().mockResolvedValue("77"),
    postMessage: vi.fn().mockResolvedValue(undefined),
    deleteTopic: vi.fn().mockResolvedValue(undefined)
  };
  const interactions = {
    startOpenCodeEventWatcher: vi.fn(),
    stopOpenCodeEventWatcher: vi.fn()
  };
  const service = new AgentLifecycleService(
    { resolve: vi.fn().mockResolvedValue(identity) } as never,
    { prepare: vi.fn(async (_identity: unknown, id: string) => ({
      root: path.join(root, id), workspace: path.join(root, id, "workspace"), state: path.join(root, id, "state")
    })) } as never,
    runtime as never, registry as never, telegram as never,
    { resolve: vi.fn().mockReturnValue({}) } as never,
    new AgentActivityCoordinator(), interactions as never
  );
  return { service, registry, runtime, telegram, interactions };
}

describe("Telegram agent lifecycle", () => {
  it("creates and persists a topic before starting the agent", async () => {
    const { service, registry, telegram, interactions } = setup();
    const instance = await service.create("test", "Agent");
    expect(telegram.createTopic).toHaveBeenCalledWith("Agent");
    expect(registry.create).toHaveBeenCalledWith(expect.objectContaining({ topicId: "77" }));
    expect(instance).toMatchObject({ telegramTopicId: "77", status: "running" });
    expect(interactions.startOpenCodeEventWatcher).toHaveBeenCalledOnce();
    expect(telegram.postMessage).toHaveBeenCalledWith("77", expect.stringContaining("Agent"));
  });

  it("removes the topic, container and record if startup fails after provisioning", async () => {
    const { service, registry, runtime, telegram, interactions } = setup();
    telegram.postMessage.mockRejectedValueOnce(new Error("delivery failed"));
    await expect(service.create("test", "Agent")).rejects.toThrow("delivery failed");
    expect(runtime.remove).toHaveBeenCalledWith("container");
    expect(telegram.deleteTopic).toHaveBeenCalledWith("77");
    expect(registry.remove).toHaveBeenCalledOnce();
    expect(interactions.stopOpenCodeEventWatcher).toHaveBeenCalledOnce();
  });

  it("does not start a messaging watcher when no topic is configured", async () => {
    const { service, telegram, interactions } = setup();
    telegram.createTopic.mockResolvedValueOnce(undefined);
    await service.create("test", "Agent");
    expect(interactions.startOpenCodeEventWatcher).not.toHaveBeenCalled();
    expect(telegram.postMessage).not.toHaveBeenCalled();
  });

  it("destroys local resources without deleting an already deleted topic", async () => {
    const { service, registry, runtime, telegram } = setup();
    await service.create("test", "Agent");
    await service.destroyByTopic("77");
    expect(runtime.remove).toHaveBeenCalledWith("container");
    expect(telegram.deleteTopic).not.toHaveBeenCalled();
    expect(registry.remove).toHaveBeenCalledOnce();
  });
});

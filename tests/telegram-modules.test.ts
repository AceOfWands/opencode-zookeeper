import { describe, expect, it, vi } from "vitest";
import { CallbackRouter } from "../src/telegram/callbacks/router.js";
import { ExpiringCache } from "../src/telegram/state/expiring-cache.js";
import { filterList, paginate } from "../src/telegram/ui/list.js";
import { agentCreate, identities, model, reboot, status } from "../src/telegram/commands/agent.js";
import { help } from "../src/telegram/commands/help.js";
import type { AgentInstance } from "../src/types.js";

describe("Telegram reusable modules", () => {
  it("routes callback data to the matching registered prefix", async () => {
    const router = new CallbackRouter<[string]>();
    const handler = vi.fn(async () => {});
    router.registerPrefix("sessions:", handler);

    await expect(router.dispatch("sessions:next", "topic-1")).resolves.toBe(true);
    await expect(router.dispatch("models:next", "topic-1")).resolves.toBe(false);
    expect(handler).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledWith("topic-1");
  });

  describe("Telegram agent commands", () => {
    const instance: AgentInstance = {
      id: "agent-1", identityId: "identity", identityVersion: "1",
      displayName: "Agent", status: "running", containerName: "container", createdAt: "2026-01-01"
    };
    function context(agent: AgentInstance | undefined = instance) {
      return {
        send: vi.fn(async () => {}),
        requireAgent: vi.fn(async () => agent),
        callbacks: {
          isProcessingInteraction: vi.fn(() => true),
          getCurrentModel: vi.fn(async (): Promise<{ providerId: string; modelId: string; modelName?: string } | undefined> =>
            ({ providerId: "provider", modelId: "model" })),
          restartAgent: vi.fn(async () => {})
        }
      };
    }
    const input = { topicId: "7", args: [], text: "/command" };

    it("uses the supplied context for status, model and reboot", async () => {
      const ctx = context();
      await status(ctx, input);
      await model(ctx, input);
      await reboot(ctx, input);
      expect(ctx.callbacks.isProcessingInteraction).toHaveBeenCalledWith("agent-1");
      expect(ctx.callbacks.getCurrentModel).toHaveBeenCalledWith("agent-1");
      expect(ctx.callbacks.restartAgent).toHaveBeenCalledWith("agent-1");
      expect(ctx.send.mock.calls).toEqual([
        ["7", "Agent: Agent\nRuntime status: running\nOrchestrator interaction: in progress"],
        ["7", "Current model: provider/model"],
        ["7", "Agent rebooted."]
      ]);
    });

    it.each([
      [status, "status"], [model, "model"], [reboot, "reboot"]
    ] as const)("validates %s before invoking callbacks", async (handler, name) => {
      const ctx = context();
      await handler(ctx, { ...input, args: ["extra"] });
      expect(ctx.send).toHaveBeenCalledWith("7", `Usage: /${name}`);
      expect(ctx.callbacks.isProcessingInteraction).not.toHaveBeenCalled();
      expect(ctx.callbacks.getCurrentModel).not.toHaveBeenCalled();
      expect(ctx.callbacks.restartAgent).not.toHaveBeenCalled();
      ctx.requireAgent.mockResolvedValueOnce(undefined);
      ctx.send.mockClear();
      await handler(ctx, input);
      expect(ctx.send).not.toHaveBeenCalled();
    });

    it("reports model and reboot failures", async () => {
      const ctx = context();
      ctx.callbacks.getCurrentModel.mockRejectedValueOnce(new Error("failure"));
      ctx.callbacks.restartAgent.mockRejectedValueOnce(new Error("failure"));
      await model(ctx, input);
      await reboot(ctx, input);
      expect(ctx.send.mock.calls).toEqual([
        ["7", "Could not get the current model. Check the orchestrator logs."],
        ["7", "Could not reboot the agent. Check the orchestrator logs."]
      ]);
    });

    it("lists identities outside a topic, including an empty catalog", async () => {
      const ctx = {
        send: vi.fn(async () => {}),
        catalog: { list: vi.fn(async (): Promise<Array<{ id: string; name: string; version: string }>> => []) }
      };
      await identities(ctx, { args: [], text: "/identities" });
      ctx.catalog.list.mockResolvedValueOnce([{ id: "test", name: "Test", version: "1" }]);
      await identities(ctx, { args: [], text: "/identities" });
      expect(ctx.send.mock.calls).toEqual([
        [undefined, "No valid identities are available."],
        [undefined, "Available identities:\ntest - Test (v1)"]
      ]);
    });

    it("creates an agent outside a topic with a 60-character name", async () => {
      const ctx = { send: vi.fn(async () => {}), createAgent: vi.fn(async () => instance) };
      const name = "a".repeat(60);
      await agentCreate(ctx, { args: ["identity", name], text: "/agent_create" });
      expect(ctx.createAgent).toHaveBeenCalledWith("identity", name);
      expect(ctx.send.mock.calls).toEqual([
        [undefined, `Creating ${name}...`],
        [undefined, "Created Agent (identity@1)."]
      ]);
    });

    it.each([
      [], ["Invalid", "Name"], ["-invalid", "Name"], ["identity"], ["identity", " "],
      ["identity", "a".repeat(61)]
    ])("rejects invalid agent creation arguments %j", async (...args: string[]) => {
      const ctx = { send: vi.fn(async () => {}), createAgent: vi.fn(async () => instance) };
      await agentCreate(ctx, { topicId: "7", args, text: "/agent_create" });
      expect(ctx.createAgent).not.toHaveBeenCalled();
      expect(ctx.send).toHaveBeenCalledWith("7", "Usage: /agent_create <identity-id> <agent name> (name: 1-60 characters).");
    });

    it("propagates catalog and creation failures for the gateway to report", async () => {
      const error = new Error("failure");
      const ctx = {
        send: vi.fn(async () => {}),
        catalog: { list: vi.fn(async (): Promise<never> => { throw error; }) },
        createAgent: vi.fn(async (): Promise<never> => { throw error; })
      };
      await expect(identities(ctx, { args: [], text: "/identities" })).rejects.toBe(error);
      await expect(agentCreate(ctx, { args: ["identity", "Name"], text: "/agent_create" })).rejects.toBe(error);
      expect(ctx.send).toHaveBeenCalledWith(undefined, "Creating Name...");
    });

    it("sends help from the provided command formatter", async () => {
      const ctx = { send: vi.fn(async () => {}), formatHelp: () => "/example - Example" };
      await help(ctx, { topicId: "7", args: [], text: "/help" });
      expect(ctx.send).toHaveBeenCalledWith("7", "Available commands:\n/example - Example");
    });
  });

  it("expires cached interactive lists after the configured TTL", async () => {
    const cache = new ExpiringCache<string, { items: string[] }>(10, 10);
    cache.set("topic-1", { items: ["session"] });
    expect(cache.get("topic-1")).toEqual({ items: ["session"] });

    await new Promise(resolve => setTimeout(resolve, 30));
    expect(cache.get("topic-1")).toBeUndefined();
  });

  it("shares query filtering and page slicing for interactive lists", () => {
    const models = [
      { provider: "alpha", name: "One" },
      { provider: "beta", name: "Two" }
    ];
    const filtered = filterList(models, "TWO", model => [model.provider, model.name]);

    expect(paginate(filtered, 0, 1)).toEqual({ items: [models[1]], start: 0 });
  });
});

import { describe, expect, it, vi } from "vitest";
import { CallbackRouter } from "../src/telegram/callbacks/router.js";
import { ExpiringCache } from "../src/telegram/state/expiring-cache.js";
import { filterList, paginate } from "../src/telegram/ui/list.js";
import { model, reboot, status } from "../src/telegram/commands/agent.js";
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

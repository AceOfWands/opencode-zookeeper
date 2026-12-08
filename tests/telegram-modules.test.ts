import { describe, expect, it, vi } from "vitest";
import { CallbackRouter } from "../src/telegram/callbacks/router.js";
import { ExpiringCache } from "../src/telegram/state/expiring-cache.js";
import { filterList, paginate } from "../src/telegram/ui/list.js";
import type { InlineKeyboard } from "../src/telegram/ui/keyboard.js";
import {
  agentCreate, cancel, create, identities, newSession, reboot, startAgent, status, stopAgent
} from "../src/telegram/commands/agent.js";
import {
  deleteSessions, forkSession, listSessions, renameSession, searchSessions
} from "../src/telegram/commands/sessions.js";
import { oauth } from "../src/telegram/commands/oauth.js";
import {
  currentModel, handleModelSetCallback, handleModelsPageCallback, models
} from "../src/telegram/commands/models.js";
import { help } from "../src/telegram/commands/help.js";
import { CreationWizard } from "../src/telegram/state/creation-wizard.js";
import { NewSessionWizard, SESSION_SWITCH_BLOCKED_MESSAGE } from "../src/telegram/state/new-session-wizard.js";
import { SessionGuard } from "../src/telegram/state/session-guard.js";
import { ModelBrowser } from "../src/telegram/state/model-browser.js";
import { SessionBrowser } from "../src/telegram/state/session-browser.js";
import { ProviderBrowser } from "../src/telegram/state/provider-browser.js";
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
          startAgent: vi.fn(async () => {}),
          restartAgent: vi.fn(async () => {}),
          stopAgent: vi.fn(async () => {})
        }
      };
    }
    const input = { topicId: "7", args: [], text: "/command" };

    it("uses the supplied context for status, model and reboot", async () => {
      const ctx = context();
      await status(ctx, input);
      await currentModel(ctx, input);
      await startAgent(ctx, input);
      await reboot(ctx, input);
      expect(ctx.callbacks.startAgent).toHaveBeenCalledWith("agent-1");
      await stopAgent(ctx, input);
      expect(ctx.callbacks.isProcessingInteraction).toHaveBeenCalledWith("agent-1");
      expect(ctx.callbacks.getCurrentModel).toHaveBeenCalledWith("agent-1");
      expect(ctx.callbacks.restartAgent).toHaveBeenCalledWith("agent-1");
      expect(ctx.callbacks.stopAgent).toHaveBeenCalledWith("agent-1");
      expect(ctx.send.mock.calls).toEqual([
        ["7", "Agent: Agent\nRuntime status: running\nOrchestrator interaction: in progress"],
        ["7", "Current model: provider/model"],
        ["7", "Agent started."],
        ["7", "Agent rebooted."],
        ["7", "Agent stopped."]
      ]);
    });

    it.each([
      [status, "status"], [currentModel, "model"], [startAgent, "agent_start"],
      [reboot, "agent_restart"], [stopAgent, "agent_stop"]
    ] as const)("validates %s before invoking callbacks", async (handler, name) => {
      const ctx = context();
      await handler(ctx, { ...input, args: ["extra"] });
      expect(ctx.send).toHaveBeenCalledWith("7", `Usage: /${name}`);
      expect(ctx.callbacks.isProcessingInteraction).not.toHaveBeenCalled();
      expect(ctx.callbacks.getCurrentModel).not.toHaveBeenCalled();
      expect(ctx.callbacks.startAgent).not.toHaveBeenCalled();
      expect(ctx.callbacks.restartAgent).not.toHaveBeenCalled();
      expect(ctx.callbacks.stopAgent).not.toHaveBeenCalled();
      ctx.requireAgent.mockResolvedValueOnce(undefined);
      ctx.send.mockClear();
      await handler(ctx, input);
      expect(ctx.send).not.toHaveBeenCalled();
    });

    it("reports model and reboot failures", async () => {
      const ctx = context();
      ctx.callbacks.getCurrentModel.mockRejectedValueOnce(new Error("failure"));
      ctx.callbacks.startAgent.mockRejectedValueOnce(new Error("failure"));
      ctx.callbacks.restartAgent.mockRejectedValueOnce(new Error("failure"));
      ctx.callbacks.stopAgent.mockRejectedValueOnce(new Error("failure"));
      await currentModel(ctx, input);
      await startAgent(ctx, input);
      await reboot(ctx, input);
      await stopAgent(ctx, input);
      expect(ctx.send.mock.calls).toEqual([
        ["7", "Could not get the current model. Check the orchestrator logs."],
        ["7", "Could not start the agent. Check the orchestrator logs."],
        ["7", "Could not reboot the agent. Check the orchestrator logs."],
        ["7", "Could not stop the agent. Check the orchestrator logs."]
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

    it("starts and cancels creation using the injected wizard", async () => {
      const ctx = { creationWizard: { start: vi.fn(async () => {}), cancel: vi.fn(async () => {}) } };
      await create(ctx);
      await cancel(ctx, { topicId: "7", args: [], text: "/cancel" });
      expect(ctx.creationWizard.start).toHaveBeenCalledOnce();
      expect(ctx.creationWizard.cancel).toHaveBeenCalledWith("7");
    });

    it("validates new-session input before starting the injected wizard", async () => {
      const ctx = {
        send: vi.fn(async () => {}),
        requireAgent: vi.fn(async (): Promise<AgentInstance | undefined> => instance),
        newSessionWizard: { start: vi.fn(async () => {}) }
      };
      await newSession(ctx, { topicId: "7", args: ["extra"], text: "/new-session extra" });
      expect(ctx.send).toHaveBeenCalledWith("7", "Usage: /new_session");
      expect(ctx.newSessionWizard.start).not.toHaveBeenCalled();
      ctx.requireAgent.mockResolvedValueOnce(undefined);
      await newSession(ctx, { topicId: "7", args: [], text: "/new-session" });
      expect(ctx.newSessionWizard.start).not.toHaveBeenCalled();
      await newSession(ctx, { topicId: "7", args: [], text: "/new_session" });
      expect(ctx.newSessionWizard.start).toHaveBeenCalledWith("agent-1", "7");
    });
  });

  it("shows provider loading feedback before fetching provider authentication data", async () => {
    const send = vi.fn(async () => {});
    const listProviderAuth = vi.fn(async () => ({
      providers: [],
      connected: [],
      oauthProviders: []
    }));
    await oauth({
      send,
      sendWithKeyboard: vi.fn(async () => 1),
      requireAgent: vi.fn(async () => ({
        id: "agent-1", identityId: "identity", identityVersion: "1",
        displayName: "Agent", status: "running", containerName: "container",
        createdAt: "2026-01-01"
      })),
      providerBrowser: new ProviderBrowser(),
      callbacks: {
        listProviderAuth,
        authorizeProviderOAuth: vi.fn(),
        completeProviderOAuth: vi.fn()
      }
    }, { topicId: "7", args: [], text: "/agent_oauth" });

    expect(send).toHaveBeenNthCalledWith(1, "7", "Loading providers...");
    expect(listProviderAuth).toHaveBeenCalledWith("agent-1");
  });

  it("expires cached interactive lists after the configured TTL", async () => {
    const cache = new ExpiringCache<string, { items: string[] }>(10, 10);
    cache.set("topic-1", { items: ["session"] });
    expect(cache.get("topic-1")).toEqual({ items: ["session"] });

    await new Promise(resolve => setTimeout(resolve, 30));
    expect(cache.get("topic-1")).toBeUndefined();
  });

  describe("Telegram session commands and browser", () => {
    const instance: AgentInstance = {
      id: "agent-1", identityId: "identity", identityVersion: "1",
      displayName: "Agent", status: "running", containerName: "container", createdAt: "2026-01-01"
    };

    function sessionContext() {
      return {
        send: vi.fn(async (_topicId: string | undefined, _text: string) => {}),
        sendWithKeyboard: vi.fn(async (_topicId: string, _text: string, _keyboard: InlineKeyboard) => 1),
        api: vi.fn(async (_method: string, _payload: object) => ({})),
        requireAgent: vi.fn(async () => instance),
        registry: { getByTopic: vi.fn((topicId: string) => topicId === "7" ? instance : undefined) },
        callbacks: {
          listSessions: vi.fn(async () => ({
            data: [{ id: "session-a", title: "Auth design", createdAt: "2026-01-01T00:00:00.000Z" }]
          })),
          selectSession: vi.fn(async (_instanceId: string, sessionId: string) => ({ id: sessionId, title: "Auth design" })),
          deleteSession: vi.fn(async (_instanceId: string, sessionId: string) => ({ id: sessionId })),
          forkSession: vi.fn(async (_instanceId: string) => ({ id: "session-forked", title: "Forked session" })),
          renameSession: vi.fn(async (_instanceId: string, title: string) => ({ id: "session-a", title })),
          isProcessingInteraction: vi.fn(() => false)
        },
        sessionBrowser: new SessionBrowser(),
        sessionGuard: new SessionGuard(),
        renameSessionWizard: {
          start: vi.fn(async () => {}),
          cancel: vi.fn()
        }
      };
    }

    it("lists sessions using the injected context and formats a selectable page", async () => {
      const ctx = sessionContext();
      await listSessions(ctx, { topicId: "7", args: [], text: "/list_sessions" });

      expect(ctx.callbacks.listSessions).toHaveBeenCalledWith("agent-1", 100);
      expect(ctx.sendWithKeyboard).toHaveBeenCalledWith(
        "7",
        "Sessions (newest first, page 1):\n1. Auth design\n   session-a — 2026-01-01 00:00:00 UTC",
        [[{ text: "Select Auth design", callback_data: "asession:0:0" }]]
      );
    });

    it("validates and searches sessions, preserving the full query", async () => {
      const ctx = sessionContext();
      await searchSessions(ctx, { topicId: "7", args: [], text: "/search_session" });
      expect(ctx.send).toHaveBeenLastCalledWith("7", "Usage: /search_session QUERY");
      expect(ctx.callbacks.listSessions).not.toHaveBeenCalled();

      await searchSessions(ctx, { topicId: "7", args: ["Auth", "design"], text: "/search_session Auth design" });
      expect(ctx.callbacks.listSessions).toHaveBeenCalledWith("agent-1", 100, undefined, "Auth design");
      expect(ctx.sendWithKeyboard).toHaveBeenCalledWith(
        "7",
        'Sessions matching "Auth design" (newest first, page 1):\n1. Auth design\n   session-a — 2026-01-01 00:00:00 UTC',
        [[{ text: "Select Auth design", callback_data: "asession:0:0" }]]
      );

      await searchSessions(ctx, { topicId: "7", args: ["x".repeat(101)], text: "/search_session" });
      expect(ctx.send).toHaveBeenLastCalledWith("7", "Search text is limited to 100 characters.");
      expect(ctx.callbacks.listSessions).toHaveBeenCalledOnce();
    });

    it("creates deletion-mode keyboards and validates search length", async () => {
      const ctx = sessionContext();
      await deleteSessions(ctx, { topicId: "7", args: [], text: "/delete_session" });
      expect(ctx.sendWithKeyboard.mock.calls[0]?.[2][0]?.[0]?.callback_data)
        .toMatch(/^adelete_session:[a-f0-9]{16}:0:0$/);

      await deleteSessions(ctx, { topicId: "7", args: ["x".repeat(101)], text: "/delete_session" });
      expect(ctx.send).toHaveBeenLastCalledWith("7", "Search text is limited to 100 characters.");
      expect(ctx.callbacks.listSessions).toHaveBeenCalledOnce();
    });

    it("forks and switches to the new session", async () => {
      const ctx = sessionContext();
      await forkSession(ctx, { topicId: "7", args: [], text: "/fork" });
      expect(ctx.callbacks.forkSession).toHaveBeenCalledWith("agent-1");
      expect(ctx.send).toHaveBeenCalledWith(
        "7",
        "Session forked and selected: Forked session — session-forked"
      );

      await forkSession(ctx, { topicId: "7", args: ["extra"], text: "/fork extra" });
      expect(ctx.send).toHaveBeenLastCalledWith("7", "Usage: /fork");
    });

    it("renames the current session", async () => {
      const ctx = sessionContext();
      await renameSession(ctx, { topicId: "7", args: ["Project", "plan"], text: "/rename_session Project plan" });
      expect(ctx.callbacks.renameSession).toHaveBeenCalledWith("agent-1", "Project plan");
      expect(ctx.send).toHaveBeenCalledWith("7", "Session renamed: Project plan — session-a");
    });
  });

  describe("Telegram session guard", () => {
    it("tracks deletions and multiple pending interactions independently by topic", () => {
      const guard = new SessionGuard();
      guard.beginInteraction("7", "question:q");
      guard.beginInteraction("7", "permission:p");
      guard.beginDelete("7");
      expect(guard.isDeleting("7")).toBe(true);
      expect(guard.isSwitchBlocked("7")).toBe(true);
      expect(guard.isSwitchBlocked("8")).toBe(false);
      guard.endInteraction("7", "question:q");
      guard.endDelete("7");
      expect(guard.isDeleting("7")).toBe(false);
      expect(guard.isSwitchBlocked("7")).toBe(true);
      guard.endInteraction("7", "permission:p");
      expect(guard.isSwitchBlocked("7")).toBe(false);
    });

    describe("Telegram model commands and browser", () => {
      const instance: AgentInstance = {
        id: "agent-1", identityId: "identity", identityVersion: "1",
        displayName: "Agent", status: "running", containerName: "container", createdAt: "2026-01-01"
      };
      const available = Array.from({ length: 12 }, (_, index) => ({
        providerId: index < 11 ? "provider" : "other",
        providerName: index < 11 ? "Provider" : "Other",
        modelId: `model-${index + 1}`,
        modelName: `Model ${index + 1}`
      }));

      function modelContext() {
        const browser = new ModelBrowser();
        const ctx = {
          send: vi.fn(async (_topicId: string | undefined, _text: string) => {}),
          sendWithKeyboard: vi.fn(async (_topicId: string, _text: string, _keyboard: InlineKeyboard) => 1),
          api: vi.fn(async (_method: string, _payload: object) => ({})),
          requireAgent: vi.fn(async () => instance),
          registry: { getByTopic: vi.fn((topicId: string) => topicId === "7" ? instance : undefined) },
          callbacks: {
            listModels: vi.fn(async () => available),
            setModel: vi.fn(async () => {}),
            getCurrentModel: vi.fn(async () => ({ providerId: "provider", modelId: "model" }))
          },
          modelBrowser: browser
        };
        return ctx;
      }

      it("caches models per instance and retains the search query for pagination", async () => {
        const browser = new ModelBrowser();
        browser.set("7", "agent-1", available, "Model 11");
        expect(browser.getModels("7", "agent-1")).toBe(available);
        expect(browser.getSearchQuery("7", "agent-1")).toBe("Model 11");
        expect(browser.getModels("7", "agent-2")).toBeUndefined();
        expect(browser.getSearchQuery("7", "agent-2")).toBeUndefined();
        expect(browser.formatPage(available, 0, "MODEL 11", "7", "agent-1").text)
          .toBe('Models matching "MODEL 11" (page 1):\nprovider/model-11 - Model 11');
      });

      it("searches and sets models while preserving the original reference parsing", async () => {
        const ctx = modelContext();
        await models(ctx, { topicId: "7", args: ["Model", "11"], text: "/models Model 11" });
        expect(ctx.callbacks.listModels).toHaveBeenCalledWith("agent-1");
        expect(ctx.sendWithKeyboard).toHaveBeenCalledWith(
          "7", 'Models matching "Model 11" (page 1):\nprovider/model-11 - Model 11',
          [[{ text: "Set Model 11", callback_data: expect.stringMatching(/^ams:[\da-f-]{36}$/) }]]
        );
        await models(ctx, { topicId: "7", args: ["set", "provider/", "model"], text: "/models set provider/ model" });
        expect(ctx.callbacks.setModel).toHaveBeenCalledWith("agent-1", "provider", "model");
        expect(ctx.send).toHaveBeenLastCalledWith("7", "Model set to provider/model.");
      });

      it("validates topic, model reference and search length", async () => {
        const ctx = modelContext();
        await models(ctx, { args: [], text: "/models" });
        expect(ctx.requireAgent).toHaveBeenCalledWith(undefined);
        expect(ctx.callbacks.listModels).not.toHaveBeenCalled();
        await models(ctx, { topicId: "7", args: ["set", "invalid"], text: "/models set invalid" });
        expect(ctx.send).toHaveBeenLastCalledWith("7", "Usage: /models set <provider>/<model-id>");
        await models(ctx, { topicId: "7", args: ["x".repeat(101)], text: "/models" });
        expect(ctx.send).toHaveBeenLastCalledWith("7", "Model search is limited to 100 characters.");
        expect(ctx.callbacks.listModels).not.toHaveBeenCalled();
      });

      it("handles model selection validation, expired cache and successful setting", async () => {
        const ctx = modelContext();
        await handleModelSetCallback(ctx, { id: "invalid", data: "ams:x:0" }, "7");
        expect(ctx.api).toHaveBeenLastCalledWith("answerCallbackQuery", {
          callback_query_id: "invalid", text: "Invalid model selection.", show_alert: true
        });
        await handleModelSetCallback(ctx, {
          id: "expired", data: "ams:00000000-0000-4000-8000-000000000000"
        }, "7");
        expect(ctx.api).toHaveBeenLastCalledWith("answerCallbackQuery", {
          callback_query_id: "expired", text: "The model list expired. Run /models again.", show_alert: true
        });
        ctx.modelBrowser.set("7", "agent-1", available, "Model 11");
        const selectionId = ctx.modelBrowser.formatPage(available, 0, "Model 11", "7", "agent-1")
          .keyboard[0]?.[0]?.callback_data;
        await handleModelSetCallback(ctx, { id: "set", data: selectionId }, "7");
        expect(ctx.callbacks.setModel).toHaveBeenCalledWith("agent-1", "provider", "model-11");
        expect(ctx.send).toHaveBeenLastCalledWith("7", "Model set to provider/model-11 - Model 11.");
        await handleModelSetCallback(ctx, {
          id: "stale", data: "ams:11111111-1111-4111-8111-111111111111"
        }, "7");
        expect(ctx.api).toHaveBeenLastCalledWith("answerCallbackQuery", {
          callback_query_id: "stale", text: "The model list expired. Run /models again.", show_alert: true
        });
      });

      it("selects the exact model represented by an older page button", async () => {
        const ctx = modelContext();
        await models(ctx, { topicId: "7", args: [], text: "/models" });
        const firstPageKeyboard = ctx.sendWithKeyboard.mock.calls[0]?.[2];
        const firstModelCallback = firstPageKeyboard?.[0]?.[0]?.callback_data;

        await handleModelsPageCallback(ctx, { id: "next", data: "amodel:1" }, "7");
        ctx.modelBrowser.set("7", "agent-1", [...available].reverse());
        await handleModelSetCallback(ctx, { id: "first-page-model", data: firstModelCallback }, "7");

        expect(ctx.callbacks.setModel).toHaveBeenCalledWith("agent-1", "provider", "model-1");
      });

      it("loads model pages, uses cached filtering and reports invalid pages", async () => {
        const ctx = modelContext();
        ctx.modelBrowser.set("7", "agent-1", available, "Model 11");
        await handleModelsPageCallback(ctx, { id: "next", data: "amodel:1" }, "7");
        expect(ctx.callbacks.listModels).not.toHaveBeenCalled();
        expect(ctx.send).toHaveBeenCalledWith("7", 'No models match "Model 11".');
        await handleModelsPageCallback(ctx, { id: "bad-page", data: "amodel:0" }, "7");
        expect(ctx.api).toHaveBeenLastCalledWith("answerCallbackQuery", {
          callback_query_id: "bad-page", text: "Invalid models page.", show_alert: true
        });
      });
    });

    it("keeps a topic blocked until its last queued prompt finishes", async () => {
      const guard = new SessionGuard();
      let finishFirst!: () => void;
      let finishSecond!: () => void;
      const first = guard.enqueuePrompt("7", () => new Promise<void>(resolve => { finishFirst = resolve; }));
      const secondRun = vi.fn(() => new Promise<void>(resolve => { finishSecond = resolve; }));
      const second = guard.enqueuePrompt("7", secondRun);
      expect(guard.isSwitchBlocked("7")).toBe(true);
      expect(guard.isSwitchBlocked("8")).toBe(false);
      await vi.waitFor(() => expect(finishFirst).toBeTypeOf("function"));
      expect(secondRun).not.toHaveBeenCalled();
      finishFirst();
      await first;
      await vi.waitFor(() => expect(secondRun).toHaveBeenCalledOnce());
      expect(guard.isSwitchBlocked("7")).toBe(true);
      finishSecond();
      await second;
      expect(guard.isSwitchBlocked("7")).toBe(false);
    });

    it("propagates a prompt failure and still runs the next queued prompt", async () => {
      const guard = new SessionGuard();
      const error = new Error("prompt failed");
      const first = guard.enqueuePrompt("7", async () => { throw error; });
      const secondRun = vi.fn(async () => {});
      const second = guard.enqueuePrompt("7", secondRun);
      await expect(first).rejects.toBe(error);
      await second;
      expect(secondRun).toHaveBeenCalledOnce();
      expect(guard.isSwitchBlocked("7")).toBe(false);
    });
  });

  describe("Telegram wizard state", () => {
    const instance: AgentInstance = {
      id: "agent-1", identityId: "identity", identityVersion: "1",
      displayName: "Agent", status: "running", containerName: "container", createdAt: "2026-01-01"
    };

    it("keeps creation state across validation and retries, then expires confirmation", async () => {
      const ctx = {
        send: vi.fn(async (_topicId: string | undefined, _text: string) => {}),
        api: vi.fn(async (_method: string, _payload: object) => ({})),
        catalog: { list: vi.fn(async () => [{ id: "identity", name: "Identity", version: "1" }]) },
        createAgent: vi.fn(async () => instance)
      };
      const wizard = new CreationWizard(ctx);
      await wizard.start();
      await wizard.selectIdentity(10, "bad");
      expect(ctx.api).toHaveBeenLastCalledWith("answerCallbackQuery", {
        callback_query_id: "bad", text: "The identity selection expired.", show_alert: true
      });
      await wizard.selectIdentity(0, "select");
      await wizard.finishName("a".repeat(61));
      expect(wizard.isNaming()).toBe(true);
      expect(ctx.send).toHaveBeenLastCalledWith(undefined, "Enter an agent name of 1-60 characters, or /cancel to stop.");
      await wizard.finishName(" Alex ");
      ctx.createAgent.mockRejectedValueOnce(new Error("failure"));
      await wizard.confirm("first");
      expect(ctx.send).toHaveBeenLastCalledWith(undefined, "Could not create the agent. Check the identity and orchestrator logs.");
      await wizard.confirm("retry");
      expect(ctx.createAgent).toHaveBeenLastCalledWith("identity", "Alex");
      await wizard.confirm("expired");
      expect(ctx.api).toHaveBeenLastCalledWith("answerCallbackQuery", {
        callback_query_id: "expired", text: "The creation request expired.", show_alert: true
      });
    });

    it("cancels the shared creation state and rejects stale identity buttons", async () => {
      const ctx = {
        send: vi.fn(async (_topicId: string | undefined, _text: string) => {}),
        api: vi.fn(async (_method: string, _payload: object) => ({})),
        catalog: { list: vi.fn(async () => [{ id: "identity", name: "Identity", version: "1" }]) },
        createAgent: vi.fn(async () => instance)
      };
      const wizard = new CreationWizard(ctx);
      await wizard.start();
      await wizard.selectIdentity(0, "select");
      await wizard.cancel(undefined, "cancel");
      expect(wizard.isNaming()).toBe(false);
      expect(ctx.api).toHaveBeenLastCalledWith("answerCallbackQuery", { callback_query_id: "cancel", text: "Cancelled" });
      await wizard.selectIdentity(0, "stale");
      expect(ctx.api).toHaveBeenLastCalledWith("answerCallbackQuery", {
        callback_query_id: "stale", text: "The identity selection expired.", show_alert: true
      });
    });

    it("limits identity choices to 100 and clears a previous wizard when the catalog becomes empty", async () => {
      const ctx = {
        send: vi.fn(async (_topicId: string | undefined, _text: string) => {}),
        api: vi.fn(async (_method: string, _payload: object) => ({})),
        catalog: { list: vi.fn(async () => Array.from({ length: 101 }, (_, index) => ({
          id: `identity-${index}`, name: `Identity ${index}`, version: "1"
        }))) },
        createAgent: vi.fn(async () => instance)
      };
      const wizard = new CreationWizard(ctx);
      await wizard.start();
      await wizard.selectIdentity(100, "too-far");
      expect(ctx.api).toHaveBeenLastCalledWith("answerCallbackQuery", {
        callback_query_id: "too-far", text: "The identity selection expired.", show_alert: true
      });
      await wizard.selectIdentity(99, "last");
      expect(wizard.isNaming()).toBe(true);
      ctx.catalog.list.mockResolvedValueOnce([]);
      await wizard.start();
      expect(ctx.send).toHaveBeenLastCalledWith(undefined, "No valid identities are available. Add an identity in the catalog first.");
      expect(wizard.isNaming()).toBe(false);
      await wizard.selectIdentity(99, "stale");
      expect(ctx.api).toHaveBeenLastCalledWith("answerCallbackQuery", {
        callback_query_id: "stale", text: "The identity selection expired.", show_alert: true
      });
    });

    it("retains a new-session wizard through invalid names and a temporary switch block", async () => {
      const ctx = {
        send: vi.fn(async (_topicId: string | undefined, _text: string) => {}),
        sendWithKeyboard: vi.fn(async () => 1),
        api: vi.fn(async (_method: string, _payload: object) => ({})),
        callbacks: { createNewSession: vi.fn(async () => ({ id: "new", title: "Title" })) },
        sessionGuard: { isSwitchBlocked: vi.fn(() => false) }
      };
      const wizard = new NewSessionWizard(ctx);
      await wizard.start("agent-1", "7");
      await wizard.finish("7", " ");
      await wizard.finish("7", "a".repeat(101));
      ctx.sessionGuard.isSwitchBlocked.mockReturnValueOnce(true);
      await wizard.finish("7", "Name");
      expect(ctx.send).toHaveBeenLastCalledWith("7", SESSION_SWITCH_BLOCKED_MESSAGE);
      expect(wizard.hasTopic("7")).toBe(true);
      expect(ctx.callbacks.createNewSession).not.toHaveBeenCalled();
      await wizard.finish("7", "  Name  ");
      expect(ctx.callbacks.createNewSession).toHaveBeenCalledWith("agent-1", "Name");
      expect(wizard.hasTopic("7")).toBe(false);
      expect(ctx.send).toHaveBeenLastCalledWith("7", "New session created and selected: new - Title\nPrevious session renamed: Name");
    });

    it("expires mismatched skip buttons and rechecks the switch guard after answering", async () => {
      const ctx = {
        send: vi.fn(async (_topicId: string | undefined, _text: string) => {}),
        sendWithKeyboard: vi.fn(async () => 1),
        api: vi.fn(async (_method: string, _payload: object) => ({})),
        callbacks: { createNewSession: vi.fn(async () => ({ id: "new" })) },
        sessionGuard: { isSwitchBlocked: vi.fn(() => false) }
      };
      const wizard = new NewSessionWizard(ctx);
      await wizard.start("agent-1", "7");
      await wizard.skip("8", "wrong-topic");
      expect(ctx.api).toHaveBeenLastCalledWith("answerCallbackQuery", {
        callback_query_id: "wrong-topic", text: "This request expired.", show_alert: true
      });
      ctx.sessionGuard.isSwitchBlocked.mockReturnValueOnce(true);
      await wizard.skip("7", "blocked");
      expect(ctx.api).toHaveBeenLastCalledWith("answerCallbackQuery", {
        callback_query_id: "blocked", text: SESSION_SWITCH_BLOCKED_MESSAGE, show_alert: true
      });
      ctx.sessionGuard.isSwitchBlocked.mockReturnValueOnce(false).mockReturnValueOnce(true);
      await wizard.skip("7", "racing");
      expect(ctx.send).toHaveBeenLastCalledWith("7", SESSION_SWITCH_BLOCKED_MESSAGE);
      expect(ctx.callbacks.createNewSession).not.toHaveBeenCalled();
      await wizard.skip("7", "retry");
      expect(ctx.callbacks.createNewSession).toHaveBeenCalledWith("agent-1", undefined);
      expect(wizard.hasTopic("7")).toBe(false);
    });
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

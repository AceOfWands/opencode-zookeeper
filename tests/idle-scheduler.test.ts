import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentInstance } from "../src/types.js";
import type { AgentManager } from "../src/agents/manager.js";
import type { AgentRegistry } from "../src/agents/registry.js";
import type { TelegramGateway } from "../src/telegram/gateway.js";
import { updateInstanceState, type InstanceState } from "../src/instance-state.js";

const { configMock, promptMock } = vi.hoisted(() => ({
  configMock: {
    LOG_LEVEL: "silent",
    autonomyEnabled: false,
    AGENT_IDLE_TIMEOUT_SECONDS: 0,
    AUTONOMY_TICK_MS: 60_000,
    instanceRoot: ""
  },
  promptMock: vi.fn(async (_sessionId: string, _prompt: string, _model?: { providerID: string; modelID: string }) =>
    ({ parts: [{ type: "text", text: "SILENT" }] }))
}));

vi.mock("../src/config.js", () => ({ config: configMock }));
vi.mock("../src/opencode/client.js", () => ({
  OpenCodeClient: class {
    async prompt(sessionId: string, text: string, model?: { providerID: string; modelID: string }) {
      return promptMock(sessionId, text, model);
    }
    static extractText() { return "SILENT"; }
  }
}));

import { AgentScheduler } from "../src/scheduler.js";

const schedulers: AgentScheduler[] = [];
const tempRoots: string[] = [];

afterEach(async () => {
  for (const scheduler of schedulers.splice(0)) scheduler.stop();
  for (const root of tempRoots.splice(0)) await rm(root, { recursive: true, force: true });
  promptMock.mockClear();
});

async function setup(status: string, lastInteractionAt: number, lastAutonomyAt = 0) {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-idle-scheduler-"));
  tempRoots.push(root);
  configMock.instanceRoot = root;
  const instanceId = "test-agent";
  await mkdir(path.join(root, instanceId), { recursive: true });
  await writeFile(path.join(root, instanceId, "instance-state.json"), JSON.stringify({
    sessionId: "session-test",
    identityFingerprint: "fingerprint",
    lastInteractionAt,
    lastAutonomyAt
  }));
  await writeFile(path.join(root, instanceId, "identity-snapshot.json"), JSON.stringify({
    manifest: {
      id: "test-identity",
      name: "Test Identity",
      version: "1.0.0",
      autonomy: { enabled: true, interval_seconds: 1 }
    },
    repositories: [],
    fingerprint: "fingerprint"
  }));
  const instance: AgentInstance = {
    id: instanceId,
    identityId: "test-identity",
    identityVersion: "1.0.0",
    displayName: "Test Agent",
    status,
    containerId: "container-test",
    containerName: "agent-test",
    telegramTopicId: "123",
    createdAt: new Date().toISOString()
  };
  const manager: Pick<AgentManager, "isProcessingInteraction" | "stopForIdle" | "ensureRunning"> = {
    isProcessingInteraction: vi.fn(() => false),
    stopForIdle: vi.fn(async () => {}),
    ensureRunning: vi.fn(async () => {
      instance.status = "running";
      instance.opencodeUrl = "http://opencode";
    })
  };
  const registry: Pick<AgentRegistry, "list" | "get" | "getOpenCodePassword"> = {
    list: () => [instance],
    get: id => id === instanceId ? instance : undefined,
    getOpenCodePassword: () => "test-password"
  };
  const telegram: Pick<TelegramGateway, "postMessage"> = { postMessage: vi.fn(async () => {}) };
  const scheduler = new AgentScheduler(manager, registry, telegram);
  schedulers.push(scheduler);
  return { manager, instance, scheduler, statePath: path.join(root, instanceId, "instance-state.json"),
    snapshotPath: path.join(root, instanceId, "identity-snapshot.json") };
}

describe("AgentScheduler idle handling", () => {
  it("serializes concurrent state updates without losing fields", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agent-state-concurrency-"));
    tempRoots.push(root);
    const statePath = path.join(root, "instance-state.json");

    await Promise.all([
      updateInstanceState<InstanceState>(
        statePath,
        state => { state.lastInteractionAt = 1234; },
        { identityFingerprint: "fingerprint" }
      ),
      updateInstanceState<InstanceState>(
        statePath,
        state => { state.lastAutonomyAt = 5678; },
        { identityFingerprint: "fingerprint" }
      )
    ]);

    const state = JSON.parse(await readFile(statePath, "utf8")) as InstanceState;
    expect(state.lastInteractionAt).toBe(1234);
    expect(state.lastAutonomyAt).toBe(5678);
  });

  it("stops a running container after the configured inactivity period", async () => {
    configMock.autonomyEnabled = false;
    configMock.AGENT_IDLE_TIMEOUT_SECONDS = 1;
    const { manager, scheduler, instance } = await setup("running", Date.now() - 2_000);

    scheduler.start();

    await vi.waitFor(() => expect(manager.stopForIdle).toHaveBeenCalledWith(instance.id));
  });

  it("wakes an idle container when its scheduled autonomy check is due", async () => {
    configMock.autonomyEnabled = true;
    configMock.AGENT_IDLE_TIMEOUT_SECONDS = 1_800;
    const { manager, scheduler, instance, statePath } = await setup("idle", Date.now() - 10_000);

    scheduler.start();

    await vi.waitFor(async () => {
      expect(manager.ensureRunning).toHaveBeenCalledWith(instance.id);
      const state = JSON.parse(await readFile(statePath, "utf8")) as { lastAutonomyAt?: number; lastInteractionAt?: number };
      expect(state.lastAutonomyAt).toBeGreaterThan(0);
      expect(state.lastInteractionAt).toBeGreaterThan(0);
    });

  });

  it("uses the current session's legacy model for autonomy prompts", async () => {
    configMock.autonomyEnabled = true;
    configMock.AGENT_IDLE_TIMEOUT_SECONDS = 1_800;
    const previousInteraction = Date.now() - 10_000;
    const { scheduler, statePath } = await setup("idle", previousInteraction);
    await updateInstanceState<InstanceState>(statePath, state => {
      state.legacySessionModels = [
        { sessionId: "session-test", model: { providerID: "provider", modelID: "model" } }
      ];
    }, { identityFingerprint: "" });

    scheduler.start();

    await vi.waitFor(async () => {
      expect(promptMock).toHaveBeenCalledWith(
        "session-test", expect.any(String), { providerID: "provider", modelID: "model" }
      );
      const state = JSON.parse(await readFile(statePath, "utf8")) as InstanceState;
      expect(state.lastInteractionAt).toBeGreaterThan(previousInteraction);
    });
  });

  it("uses the identity snapshot for inactivity even when catalog-backed identity data is unavailable", async () => {
    configMock.autonomyEnabled = true;
    configMock.AGENT_IDLE_TIMEOUT_SECONDS = 1;
    const { manager, scheduler, snapshotPath, instance } = await setup("running", Date.now() - 2_000);
    await writeFile(snapshotPath, JSON.stringify({
      manifest: { autonomy: { enabled: false } },
      fingerprint: "fingerprint"
    }));

    scheduler.start();

    await vi.waitFor(() => expect(manager.stopForIdle).toHaveBeenCalledWith(instance.id));
  });
});

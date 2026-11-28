import { config } from "./config.js";
import { logger } from "./logger.js";
import type { AgentManager } from "./agents/manager.js";
import type { AgentRegistry } from "./agents/registry.js";
import type { TelegramGateway } from "./telegram/gateway.js";
import { OpenCodeClient } from "./opencode/client.js";
import fs from "node:fs/promises";
import path from "node:path";
import { legacyModelForSession, updateInstanceState, type InstanceState } from "./instance-state.js";
import type { IdentityManifest } from "./types.js";

export class AgentScheduler {
  private timer?: NodeJS.Timeout;
  private busy = new Set<string>();
  constructor(
    private readonly manager: Pick<AgentManager, "isProcessingInteraction" | "stopForIdle" | "ensureRunning">,
    private readonly registry: Pick<AgentRegistry, "list" | "get" | "getOpenCodePassword">,
    private readonly telegram: Pick<TelegramGateway, "postMessage">
  ) {}

  start(): void {
    if (!config.autonomyEnabled && config.AGENT_IDLE_TIMEOUT_SECONDS === 0) return;
    const interval = config.AGENT_IDLE_TIMEOUT_SECONDS > 0
      ? Math.min(config.AUTONOMY_TICK_MS, 30_000)
      : config.AUTONOMY_TICK_MS;
    this.timer = setInterval(() => void this.tick(), interval);
    this.timer.unref();
    void this.tick();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); }

  private async tick(): Promise<void> {
    for (const instance of this.registry.list()) {
      if ((instance.status !== "running" && instance.status !== "idle")
        || this.busy.has(instance.id) || this.manager.isProcessingInteraction(instance.id)) continue;
      try {
        const statePath = path.join(config.instanceRoot, instance.id, "instance-state.json");
        const state = JSON.parse(await fs.readFile(statePath, "utf8")) as {
          sessionId?: string; lastAutonomyAt?: number; lastInteractionAt?: number;
        };
        let autonomy: IdentityManifest["autonomy"];
        if (config.autonomyEnabled) {
          try {
            const snapshot = JSON.parse(await fs.readFile(
              path.join(config.instanceRoot, instance.id, "identity-snapshot.json"),
              "utf8"
            )) as { manifest?: { autonomy?: typeof autonomy } };
            autonomy = snapshot.manifest?.autonomy;
          } catch (error) {
            logger.warn({ err: error, instanceId: instance.id }, "Could not read agent identity snapshot for autonomy");
          }
        }
        const autonomyDue = Boolean(instance.telegramTopicId && autonomy?.enabled && state.sessionId
          && Date.now() - (state.lastAutonomyAt ?? 0) >= (autonomy.interval_seconds ?? 900) * 1000);
        if (autonomyDue) {
          this.busy.add(instance.id);
          try {
            if (this.manager.isProcessingInteraction(instance.id)) continue;
            if (instance.status === "idle") await this.manager.ensureRunning(instance.id);
            const active = this.registry.get(instance.id);
            if (!active?.opencodeUrl || active.status !== "running") continue;
            const currentState = JSON.parse(await fs.readFile(statePath, "utf8")) as InstanceState;
            if (!currentState.sessionId) continue;
            const client = new OpenCodeClient(active.opencodeUrl, this.registry.getOpenCodePassword(instance.id));
            const prompt = `${autonomy?.initial_prompt ?? "Decide whether you have a useful proactive update. Stay silent if not."}\n\nIf and only if there is a useful message for the human, start your response with PROACTIVE: followed by the message. Otherwise respond exactly SILENT. Do not claim to have performed work you did not perform.`;
            await updateInstanceState<InstanceState>(
              statePath,
              state => { state.lastAutonomyAt = Date.now(); },
              currentState
            );
            const response = await client.prompt(currentState.sessionId, prompt, legacyModelForSession(currentState, currentState.sessionId));
            const text = OpenCodeClient.extractText(response);
            await updateInstanceState<InstanceState>(
              statePath,
              state => { state.lastInteractionAt = Date.now(); },
              currentState
            );
            if (text.startsWith("PROACTIVE:") && active.telegramTopicId) {
              const proactive = text.slice("PROACTIVE:".length).trim();
              if (proactive) await this.telegram.postMessage(active.telegramTopicId, proactive);
            }
          } finally {
            this.busy.delete(instance.id);
          }
          continue;
        }
        if (instance.status === "running" && config.AGENT_IDLE_TIMEOUT_SECONDS > 0) {
          const lastInteractionAt = state.lastInteractionAt ?? Date.parse(instance.createdAt);
          if (Date.now() - lastInteractionAt >= config.AGENT_IDLE_TIMEOUT_SECONDS * 1000) {
            this.busy.add(instance.id);
            try { await this.manager.stopForIdle(instance.id); }
            finally { this.busy.delete(instance.id); }
          }
        }
      } catch (error) {
        logger.warn({ err: error, instanceId: instance.id }, "Autonomy tick failed");
      } finally {
        this.busy.delete(instance.id);
      }
    }
  }
}

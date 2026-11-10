import { config } from "./config.js";
import { logger } from "./logger.js";
import type { AgentManager } from "./agents/manager.js";
import type { AgentRegistry } from "./agents/registry.js";
import type { SlackGateway } from "./slack/gateway.js";
import { OpenCodeClient } from "./opencode/client.js";
import fs from "node:fs/promises";
import path from "node:path";
import type { IdentityCatalog } from "./identity/catalog.js";

export class AgentScheduler {
  private timer?: NodeJS.Timeout;
  private busy = new Set<string>();
  constructor(private readonly manager: AgentManager, private readonly registry: AgentRegistry,
    private readonly catalog: IdentityCatalog, private readonly slack: SlackGateway) {}

  start(): void {
    if (!config.autonomyEnabled) return;
    this.timer = setInterval(() => void this.tick(), config.AUTONOMY_TICK_MS);
    this.timer.unref();
    void this.tick();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); }

  private async tick(): Promise<void> {
    for (const instance of this.registry.list()) {
      if (instance.status !== "running" || this.busy.has(instance.id)) continue;
      try {
        const identity = await this.catalog.resolve(instance.identityId);
        const autonomy = identity.manifest.autonomy;
        if (!autonomy?.enabled || !instance.opencodeUrl) continue;
        const statePath = path.join(config.instanceRoot, instance.id, "instance-state.json");
        const state = JSON.parse(await fs.readFile(statePath, "utf8")) as { sessionId?: string; lastAutonomyAt?: number };
        if (!state.sessionId) continue;
        const interval = (autonomy.interval_seconds ?? 900) * 1000;
        if (Date.now() - (state.lastAutonomyAt ?? 0) < interval) continue;
        this.busy.add(instance.id);
        const client = new OpenCodeClient(instance.opencodeUrl, config.OPENCODE_SERVER_PASSWORD);
        const prompt = `${autonomy.initial_prompt ?? "Decide whether you have a useful proactive update. Stay silent if not."}\n\nIf and only if there is a useful message for the human, start your response with PROACTIVE: followed by the message. Otherwise respond exactly SILENT. Do not claim to have performed work you did not perform.`;
        const response = await client.prompt(state.sessionId, prompt);
        const text = OpenCodeClient.extractText(response);
        state.lastAutonomyAt = Date.now();
        await fs.writeFile(statePath, JSON.stringify(state, null, 2), { mode: 0o600 });
        if (text.startsWith("PROACTIVE:") && instance.slackChannelId) {
          const proactive = text.slice("PROACTIVE:".length).trim();
          if (proactive) await this.slack.postMessage(instance.slackChannelId, proactive);
        }
      } catch (error) {
        logger.warn({ error, instanceId: instance.id }, "Autonomy tick failed");
      } finally {
        this.busy.delete(instance.id);
      }
    }
  }
}

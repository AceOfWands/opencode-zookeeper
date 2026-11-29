import { config } from "../../config.js";
import { logger } from "../../logger.js";
import type { TelegramCommandContext } from "../commands/context.js";

type CreationWizardContext = Pick<TelegramCommandContext, "send" | "createAgent"> & {
  api(method: string, payload: object): Promise<unknown>;
  catalog: Pick<TelegramCommandContext["catalog"], "list">;
};

export class CreationWizard {
  private wizard?: {
    step: "identity" | "name" | "confirm";
    identities: Array<{ id: string; name: string }>;
    identityId?: string;
    displayName?: string;
  };

  constructor(private readonly context: CreationWizardContext) {}

  isNaming(): boolean {
    return this.wizard?.step === "name";
  }

  async start(): Promise<void> {
    const identities = await this.context.catalog.list();
    if (identities.length === 0) {
      await this.context.send(undefined, "No valid identities are available. Add an identity in the catalog first.");
      this.wizard = undefined;
      return;
    }
    this.wizard = {
      step: "identity",
      identities: identities.map(identity => ({ id: identity.id, name: identity.name })).slice(0, 100)
    };
    await this.context.api("sendMessage", {
      chat_id: config.TELEGRAM_OWNER_USER_ID,
      text: "Create a new agent\n\nChoose an identity:",
      reply_markup: {
        inline_keyboard: this.wizard.identities.map((identity, index) => [{
          text: `${identity.name} (${identity.id})`.slice(0, 64),
          callback_data: `ac_identity:${index}`
        }])
      }
    });
  }

  async selectIdentity(index: number, callbackId: string): Promise<void> {
    const wizard = this.wizard;
    const identity = wizard?.identities[index];
    if (!identity) {
      await this.context.api("answerCallbackQuery", { callback_query_id: callbackId, text: "The identity selection expired.", show_alert: true });
      return;
    }
    this.wizard = { step: "name", identities: wizard.identities, identityId: identity.id };
    await this.context.api("answerCallbackQuery", { callback_query_id: callbackId, text: `Selected ${identity.name}` });
    await this.context.send(undefined, `Enter the name for the new ${identity.name} agent. Example: Alex\n\nSend /cancel to stop.`);
  }

  async finishName(text: string): Promise<void> {
    const wizard = this.wizard;
    if (!wizard?.identityId) return;
    const displayName = text.trim();
    if (!displayName || displayName.length > 60) {
      await this.context.send(undefined, "Enter an agent name of 1-60 characters, or /cancel to stop.");
      return;
    }
    wizard.displayName = displayName;
    wizard.step = "confirm";
    const identity = wizard.identities.find(candidate => candidate.id === wizard.identityId);
    await this.context.api("sendMessage", {
      chat_id: config.TELEGRAM_OWNER_USER_ID,
      text: `Create agent\n\nIdentity: ${identity?.name ?? wizard.identityId} (${wizard.identityId})\nName: ${displayName}`,
      reply_markup: {
        inline_keyboard: [[
          { text: "Create agent", callback_data: "ac_confirm" },
          { text: "Cancel", callback_data: "ac_cancel" }
        ]]
      }
    });
  }

  async confirm(callbackId: string): Promise<void> {
    const wizard = this.wizard;
    if (wizard?.step !== "confirm" || !wizard.identityId || !wizard.displayName) {
      await this.context.api("answerCallbackQuery", { callback_query_id: callbackId, text: "The creation request expired.", show_alert: true });
      return;
    }
    await this.context.api("answerCallbackQuery", { callback_query_id: callbackId, text: "Creating agent..." });
    await this.context.send(undefined, `Creating ${wizard.displayName}...`);
    try {
      const instance = await this.context.createAgent(wizard.identityId, wizard.displayName);
      this.wizard = undefined;
      await this.context.send(undefined, `Created ${instance.displayName} (${instance.identityId}@${instance.identityVersion}).`);
    } catch (error) {
      logger.error({ err: error, identityId: wizard.identityId, displayName: wizard.displayName }, "Telegram guided agent creation failed");
      await this.context.send(undefined, "Could not create the agent. Check the identity and orchestrator logs.");
    }
  }

  async cancel(topicId: string | undefined, callbackId?: string): Promise<void> {
    this.wizard = undefined;
    if (callbackId !== undefined) {
      await this.context.api("answerCallbackQuery", { callback_query_id: callbackId, text: "Cancelled" });
    }
    await this.context.send(topicId, "Agent creation cancelled.");
  }
}

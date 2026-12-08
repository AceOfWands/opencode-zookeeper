import { logger } from "../../logger.js";
import type { InteractionCallbacks, TelegramCommandContext } from "../commands/context.js";
import type { SessionGuard } from "./session-guard.js";

type RenameSessionWizardContext = Pick<TelegramCommandContext, "send"> & {
  callbacks: Pick<InteractionCallbacks, "renameSession" | "isProcessingInteraction">;
  sessionGuard: Pick<SessionGuard, "isSwitchBlocked" | "enqueuePrompt">;
};

export class RenameSessionWizard {
  private wizard?: { instanceId: string; topicId: string };

  constructor(private readonly context: RenameSessionWizardContext) {}

  hasTopic(topicId: string): boolean {
    return this.wizard?.topicId === topicId;
  }

  cancel(topicId: string): void {
    if (this.wizard?.topicId === topicId) this.wizard = undefined;
  }

  async start(instanceId: string, topicId: string): Promise<void> {
    if (this.context.sessionGuard.isSwitchBlocked(topicId)
      || this.context.callbacks.isProcessingInteraction(instanceId)) {
      await this.context.send(topicId, "Wait for the current interaction to finish before renaming the session.");
      return;
    }
    this.wizard = { instanceId, topicId };
    await this.context.send(topicId, "Send the new name for this session (1-100 characters).");
  }

  async finish(topicId: string, text: string): Promise<void> {
    const wizard = this.wizard;
    if (!wizard || wizard.topicId !== topicId) return;
    const title = text.trim();
    if (!title) {
      await this.context.send(topicId, "Enter a session name of 1-100 characters.");
      return;
    }
    if (title.length > 100) {
      await this.context.send(topicId, "Session names are limited to 100 characters.");
      return;
    }
    if (this.context.sessionGuard.isSwitchBlocked(topicId)
      || this.context.callbacks.isProcessingInteraction(wizard.instanceId)) {
      await this.context.send(topicId, "Wait for the current interaction to finish before renaming the session.");
      return;
    }
    await this.context.sessionGuard.enqueuePrompt(topicId, async () => {
      this.wizard = undefined;
      try {
        const renamed = await this.context.callbacks.renameSession(wizard.instanceId, title);
        await this.context.send(topicId, `Session renamed: ${renamed.title?.trim() || title} — ${renamed.id}`);
      } catch (error) {
        logger.error({ err: error, topicId, instanceId: wizard.instanceId }, "Rename OpenCode session failed");
        await this.context.send(topicId, "Could not rename the session. Check the orchestrator logs.");
      }
    });
  }
}

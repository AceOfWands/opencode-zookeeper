import { logger } from "../../logger.js";
import type { InteractionCallbacks, TelegramCommandContext } from "../commands/context.js";
import type { SessionGuard } from "./session-guard.js";

export const SESSION_SWITCH_BLOCKED_MESSAGE =
  "Session switching is unavailable while this agent has an active turn, queued message, or pending question/permission.";

type NewSessionWizardContext = Pick<TelegramCommandContext, "send" | "sendWithKeyboard"> & {
  api(method: string, payload: object): Promise<unknown>;
  callbacks: Pick<InteractionCallbacks, "createNewSession">;
  sessionGuard: Pick<SessionGuard, "isSwitchBlocked">;
};

export class NewSessionWizard {
  private wizard?: { instanceId: string; topicId: string };

  constructor(private readonly context: NewSessionWizardContext) {}

  hasTopic(topicId: string): boolean {
    return this.wizard?.topicId === topicId;
  }

  async start(instanceId: string, topicId: string): Promise<void> {
    if (this.context.sessionGuard.isSwitchBlocked(topicId)) {
      await this.context.send(topicId, SESSION_SWITCH_BLOCKED_MESSAGE);
      return;
    }
    this.wizard = { instanceId, topicId };
    await this.context.sendWithKeyboard(
      topicId,
      "How should the current session be named before creating a new one? Send a name (1-100 characters), or skip.",
      [[{ text: "Skip", callback_data: "ans_skip" }]]
    );
  }

  async finish(topicId: string, text: string): Promise<void> {
    const wizard = this.wizard;
    if (!wizard || wizard.topicId !== topicId) return;
    const title = text.trim();
    if (!title) {
      await this.context.send(topicId, "Enter a session name of 1-100 characters, or use Skip.");
      return;
    }
    if (title.length > 100) {
      await this.context.send(topicId, "Session names are limited to 100 characters.");
      return;
    }
    await this.complete(wizard.instanceId, topicId, title);
  }

  async skip(topicId: string, callbackId: string): Promise<void> {
    const wizard = this.wizard;
    if (!wizard || wizard.topicId !== topicId) {
      await this.context.api("answerCallbackQuery", { callback_query_id: callbackId, text: "This request expired.", show_alert: true });
      return;
    }
    if (this.context.sessionGuard.isSwitchBlocked(topicId)) {
      await this.context.api("answerCallbackQuery", {
        callback_query_id: callbackId, text: SESSION_SWITCH_BLOCKED_MESSAGE, show_alert: true
      });
      return;
    }
    await this.context.api("answerCallbackQuery", { callback_query_id: callbackId, text: "Skipping session name..." });
    await this.complete(wizard.instanceId, topicId);
  }

  private async complete(instanceId: string, topicId: string, oldSessionTitle?: string): Promise<void> {
    if (this.context.sessionGuard.isSwitchBlocked(topicId)) {
      await this.context.send(topicId, SESSION_SWITCH_BLOCKED_MESSAGE);
      return;
    }
    this.wizard = undefined;
    try {
      const session = await this.context.callbacks.createNewSession(instanceId, oldSessionTitle);
      await this.context.send(topicId, `New session created and selected: ${session.id}${session.title ? ` - ${session.title}` : ""}${oldSessionTitle ? `\nPrevious session renamed: ${oldSessionTitle}` : ""}`);
    } catch (error) {
      logger.error({ err: error, topicId, instanceId }, "Create new OpenCode session failed");
      await this.context.send(topicId, "Could not create a new session. Check the orchestrator logs.");
    }
  }
}

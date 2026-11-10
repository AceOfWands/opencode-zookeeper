import { App } from "@slack/bolt";
import { config, slackConfigured } from "../config.js";
import { logger } from "../logger.js";
import type { AgentRegistry } from "../agents/registry.js";

export class SlackGateway {
  readonly app?: App;
  private readonly botUserId?: string;

  constructor(private readonly registry: AgentRegistry,
    private readonly onMessage: (instanceId: string, text: string, channelId: string) => Promise<void>) {
    if (!slackConfigured()) {
      logger.warn("Slack is not configured; Slack integration disabled");
      return;
    }
    this.app = new App({
      token: config.SLACK_BOT_TOKEN!,
      appToken: config.SLACK_APP_TOKEN!,
      socketMode: true
    });
    this.app.message(async ({ message, say, client }) => {
      const msg = message as { channel?: string; user?: string; text?: string; bot_id?: string; subtype?: string };
      if (!msg.channel || !msg.text || msg.bot_id || msg.subtype || !msg.user) return;
      const instance = this.registry.getByChannel(msg.channel);
      if (!instance || instance.status !== "running") return;
      try {
        await this.onMessage(instance.id, msg.text, msg.channel);
      } catch (error) {
        logger.error({ error, instanceId: instance.id }, "Slack message handling failed");
        await say({ text: "I could not process that message. Please try again." });
      }
    });
  }

  async start(): Promise<void> {
    if (!this.app) return;
    await this.app.start();
    logger.info("Slack Socket Mode connected");
  }

  async createPrivateChannel(name: string): Promise<string | undefined> {
    if (!this.app) return undefined;
    const created = await this.app.client.conversations.create({ name, is_private: true });
    const channelId = created.channel?.id;
    if (!channelId) throw new Error("Slack did not return a channel id");
    // The app/bot that created the channel is already a member. Invite only the human owner.
    await this.app.client.conversations.invite({ channel: channelId, users: config.SLACK_OWNER_USER_ID! });
    return channelId;
  }

  async postMessage(channel: string, text: string): Promise<void> {
    if (!this.app) return;
    await this.app.client.chat.postMessage({ channel, text: text.slice(0, 39_000), mrkdwn: true });
  }

  async archiveChannel(channel: string): Promise<void> {
    if (!this.app) return;
    try { await this.app.client.conversations.archive({ channel }); }
    catch (error) { logger.warn({ error, channel }, "Could not archive Slack channel"); }
  }
}

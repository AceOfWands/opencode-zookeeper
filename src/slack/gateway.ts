import { App } from "@slack/bolt";
import { config, slackConfigured } from "../config.js";
import { logger } from "../logger.js";
import type { AgentRegistry } from "../agents/registry.js";
import type { AgentInstance } from "../types.js";
import type { IdentityCatalog } from "../identity/catalog.js";

function escapeSlackText(value: string): string {
  return value.replace(/[&<>]/g, character => {
    if (character === "&") return "&amp;";
    if (character === "<") return "&lt;";
    return "&gt;";
  });
}

export class SlackGateway {
  readonly app?: App;
  private readonly botUserId?: string;

  constructor(
    private readonly registry: AgentRegistry,
    private readonly catalog: IdentityCatalog,
    private readonly onMessage: (instanceId: string, text: string, channelId: string) => Promise<void>,
    private readonly createAgent: (identityId: string, displayName: string) => Promise<AgentInstance>,
    private readonly onChannelArchived: (channelId: string) => Promise<void>,
    private readonly onChannelDeleted: (channelId: string) => Promise<void>
  ) {
    if (!slackConfigured()) {
      logger.warn("Slack is not configured; Slack integration disabled");
      return;
    }
    this.app = new App({
      token: config.SLACK_BOT_TOKEN!,
      appToken: config.SLACK_APP_TOKEN!,
      socketMode: true
    });
    this.app.command("/identities", async ({ ack, command, respond }) => {
      await ack();
      if (command.user_id !== config.SLACK_OWNER_USER_ID) {
        await respond({ response_type: "ephemeral", text: "Only the configured Slack owner can use this command." });
        return;
      }
      try {
        const identities = await this.catalog.list();
        const text = identities.length
          ? `Available identities:\n${identities.slice(0, 100).map(identity =>
              `• \`${identity.id}\` — ${identity.name} (v${identity.version})`).join("\n")}`
          : "No valid identities are available.";
        const truncated = identities.length > 100 ? `${text}\n…and ${identities.length - 100} more.` : text;
        await respond({ response_type: "ephemeral", text: truncated });
      } catch (error) {
        logger.error({ error, userId: command.user_id }, "Slack identity listing failed");
        await respond({ response_type: "ephemeral", text: "Could not list identities. Check the orchestrator logs." });
      }
    });
    this.app.command("/agent-create", async ({ ack, command, respond }) => {
      if (command.user_id !== config.SLACK_OWNER_USER_ID) {
        await ack({ response_type: "ephemeral", text: "Only the configured Slack owner can use this command." });
        return;
      }
      const match = /^([a-z0-9][a-z0-9-]*)\s+(.+)$/.exec(command.text.trim());
      const identityId = match?.[1];
      const displayName = match?.[2]?.trim();
      if (!identityId || !displayName || displayName.length > 60) {
        await ack({ response_type: "ephemeral", text: "Usage: `/agent-create <identity-id> <agent name>` (name: 1–60 characters)." });
        return;
      }
      await ack({ response_type: "ephemeral", text: `Creating an agent with identity \`${identityId}\`…` });
      try {
        const instance = await this.createAgent(identityId, displayName);
        const channel = instance.slackChannelId ? `<#${instance.slackChannelId}>` : "its Slack channel";
        await respond({
          response_type: "ephemeral",
          replace_original: true,
          text: `Created *${escapeSlackText(displayName)}* with identity \`${instance.identityId}@${instance.identityVersion}\` in ${channel}.`
        });
      } catch (error) {
        logger.error({ error, userId: command.user_id, identityId }, "Slack agent creation failed");
        await respond({ response_type: "ephemeral", replace_original: true, text: "Could not create the agent. Check the identity ID and orchestrator logs." });
      }
    });
    this.app.event("channel_archive", async ({ event }) => this.handleChannelArchived(event.channel));
    this.app.event("channel_deleted", async ({ event }) => this.handleChannelDeleted(event.channel));
    this.app.event("group_deleted", async ({ event }) => this.handleChannelDeleted(event.channel));
    this.app.message(async ({ message, say, client }) => {
      const msg = message as { channel?: string; user?: string; text?: string; bot_id?: string; subtype?: string };
      if (!msg.channel || !msg.text || msg.bot_id || msg.subtype || !msg.user) return;
      const instance = this.registry.getByChannel(msg.channel);
      if (!instance || (instance.status !== "running" && instance.status !== "idle" && instance.status !== "stopped")) return;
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

  async stop(): Promise<void> {
    if (this.app) await this.app.stop();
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

  private async handleChannelArchived(channelId: string): Promise<void> {
    try { await this.onChannelArchived(channelId); }
    catch (error) {
      logger.error({ error, channelId }, "Could not stop agent for archived Slack channel");
      throw error;
    }
  }

  private async handleChannelDeleted(channelId: string): Promise<void> {
    try { await this.onChannelDeleted(channelId); }
    catch (error) {
      logger.error({ error, channelId }, "Could not destroy agent for deleted Slack channel");
      throw error;
    }
  }
}

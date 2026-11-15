import { App } from "@slack/bolt";
import { config, slackConfigured } from "../config.js";
import { logger } from "../logger.js";
import type { AgentRegistry } from "../agents/registry.js";
import type { AgentInstance } from "../types.js";
import type { IdentityCatalog } from "../identity/catalog.js";
import type { OpenCodePermissionRequest, OpenCodeQuestionRequest, OpenCodePermissionReply } from "../opencode/client.js";
import type { PendingAgentQuestion } from "../agents/questions.js";
import type { PendingAgentPermission } from "../agents/permissions.js";

interface InteractionCallbacks {
  getPendingByThread: (channelId: string, threadTs: string) => PendingAgentQuestion | undefined;
  submitAnswer: (question: PendingAgentQuestion, userId: string, text: string) => Promise<void>;
  getPendingPermissionByThread: (channelId: string, threadTs: string) => PendingAgentPermission | undefined;
  submitPermissionReply: (
    permission: PendingAgentPermission,
    userId: string,
    reply: OpenCodePermissionReply
  ) => Promise<void>;
}

function splitSlackText(value: string, limit = 35_000): string[] {
  const chunks: string[] = [];
  let chunk = "";
  for (const character of value) {
    if (chunk.length + character.length > limit) {
      chunks.push(chunk);
      chunk = "";
    }
    chunk += character;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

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
    private readonly onChannelDeleted: (channelId: string) => Promise<void>,
    private readonly interactionCallbacks: InteractionCallbacks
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
        logger.error({ err: error, userId: command.user_id, identityId }, "Slack agent creation failed");
        await respond({ response_type: "ephemeral", replace_original: true, text: "Could not create the agent. Check the identity ID and orchestrator logs." });
      }
    });
    this.app.event("channel_archive", async ({ event }) => this.handleChannelArchived(event.channel));
    this.app.event("channel_deleted", async ({ event }) => this.handleChannelDeleted(event.channel));
    this.app.event("group_deleted", async ({ event }) => this.handleChannelDeleted(event.channel));
    this.app.message(async ({ message, say, client }) => {
      const msg = message as {
        channel?: string;
        user?: string;
        text?: string;
        thread_ts?: string;
        bot_id?: string;
        subtype?: string;
      };
      if (!msg.channel || !msg.text || msg.bot_id || msg.subtype || !msg.user) return;
      const instance = this.registry.getByChannel(msg.channel);
      if (!instance || (instance.status !== "running" && instance.status !== "idle" && instance.status !== "stopped")) return;
      if (msg.thread_ts) {
        const pending = this.interactionCallbacks.getPendingByThread(msg.channel, msg.thread_ts);
        if (pending) {
          if (msg.user !== config.SLACK_OWNER_USER_ID) {
            await say({ text: "Only the configured Slack owner can answer this question.", thread_ts: msg.thread_ts });
            return;
          }
          try {
            await this.interactionCallbacks.submitAnswer(pending, msg.user, msg.text);
          } catch (error) {
            logger.error({ error, instanceId: instance.id, questionId: pending.questionId }, "Slack agent question reply failed");
            await say({ text: "I could not submit that answer. Please check the format and try again.", thread_ts: msg.thread_ts });
            return;
          }
          try {
            await this.postMessage(msg.channel, "Answer sent. The agent is continuing.", msg.thread_ts);
          } catch (error) {
            logger.error({ error, instanceId: instance.id, questionId: pending.questionId }, "Question answer confirmation failed");
            await say({ text: "The answer was accepted, but I could not post the confirmation.", thread_ts: msg.thread_ts });
          }
          return;
        }
        const pendingPermission = this.interactionCallbacks.getPendingPermissionByThread(msg.channel, msg.thread_ts);
        if (pendingPermission) {
          if (msg.user !== config.SLACK_OWNER_USER_ID) {
            await say({ text: "Only the configured Slack owner can answer this permission request.", thread_ts: msg.thread_ts });
            return;
          }
          const decision = msg.text.trim().toLowerCase();
          let reply: OpenCodePermissionReply | undefined;
          if (decision === "allow once") reply = "once";
          else if (decision === "deny") reply = "reject";
          else if (decision === "always allow" && pendingPermission.always.length > 0) reply = "always";
          if (!reply) {
            const choices = ["allow once", ...(pendingPermission.always.length > 0 ? ["always allow"] : []), "deny"];
            await say({
              text: `Reply with exactly one of: ${choices.map(choice => `\`${choice}\``).join(", ")}.`,
              thread_ts: msg.thread_ts
            });
            return;
          }
          try {
            await this.interactionCallbacks.submitPermissionReply(pendingPermission, msg.user, reply);
          } catch (error) {
            logger.error({
              error,
              instanceId: instance.id,
              permissionId: pendingPermission.permissionId
            }, "Slack agent permission reply failed");
            await say({ text: "I could not submit that permission decision. The request remains pending.", thread_ts: msg.thread_ts });
            return;
          }
          const confirmation = reply === "reject"
            ? "Permission denied. The agent will continue without this action."
            : reply === "always"
              ? "Permission granted for the listed persistent scope."
              : "Permission granted for this request only.";
          try {
            await this.postMessage(msg.channel, confirmation, msg.thread_ts);
          } catch (error) {
            logger.error({
              error,
              instanceId: instance.id,
              permissionId: pendingPermission.permissionId
            }, "Permission decision confirmation failed");
            await say({ text: "The permission decision was accepted, but I could not post the confirmation.", thread_ts: msg.thread_ts });
          }
          return;
        }
      }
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

  async postMessage(channel: string, text: string, threadTs?: string): Promise<void> {
    if (!this.app) return;
    await this.app.client.chat.postMessage({
      channel,
      text: text.slice(0, 39_000),
      mrkdwn: true,
      ...(threadTs ? { thread_ts: threadTs } : {})
    });
  }

  async postQuestion(channel: string, displayName: string, request: OpenCodeQuestionRequest): Promise<string> {
    if (!this.app) throw new Error("Cannot post an agent question because Slack is not configured");
    const lines = [
      `${displayName} needs your input. Reply to this message in a thread to continue.`,
      ""
    ];
    request.questions.forEach((question, index) => {
      const heading = question.header ? `${question.header}: ` : "";
      lines.push(`${index + 1}. ${heading}${question.question}`);
      question.options.forEach((option, optionIndex) => {
        lines.push(`   ${optionIndex + 1}) ${option.label}${option.description ? ` — ${option.description}` : ""}`);
      });
      if (question.custom) lines.push("   You can also enter a custom answer.");
      if (question.multiple) lines.push("   For multiple selections, separate option labels with semicolons.");
      lines.push("");
    });
    if (request.questions.length > 1) {
      lines.push("Reply with one answer per line, in question order.");
    } else {
      lines.push("Reply with an option label or number, or enter a custom answer if allowed.");
    }

    const text = lines.join("\n");
    if (text.length > 39_000) throw new Error("OpenCode question is too long to post in Slack");
    const response = await this.app.client.chat.postMessage({
      channel,
      text,
      mrkdwn: false
    });
    if (!response.ts) throw new Error("Slack did not return a timestamp for the agent question");
    return response.ts;
  }

  async postPermission(channel: string, displayName: string, request: OpenCodePermissionRequest): Promise<string> {
    if (!this.app) throw new Error("Cannot post an agent permission request because Slack is not configured");
    const lines = [
      `${displayName} is requesting permission.`,
      `Action: ${request.permission}`,
      ...(request.message ? [`Details: ${request.message}`] : []),
      ...(request.tool
        ? [`Tool call: ${request.tool.messageID} (${request.tool.callID})`]
        : []),
      "",
      "Requested resources:",
      ...(request.patterns.length > 0 ? request.patterns.map(pattern => `- ${pattern}`) : ["- No resource patterns provided"]),
      "",
      "Reply in this thread with exactly:"
    ];
    if (request.always.length > 0) {
      lines.push('- "allow once" to allow this request only');
      lines.push('- "always allow" to remember the permission for these patterns:');
      lines.push(...request.always.map(pattern => `  - ${pattern}`));
    } else {
      lines.push('- "allow once" to allow this request only');
    }
    lines.push('- "deny" to reject this request');

    const response = await this.app.client.chat.postMessage({
      channel,
      text: lines.join("\n"),
      mrkdwn: false
    });
    if (!response.ts) throw new Error("Slack did not return a timestamp for the agent permission request");

    const metadata = JSON.stringify(request.metadata, null, 2);
    if (metadata !== "{}") {
      const detail = `Full request metadata:\n${metadata}`;
      const chunks = splitSlackText(detail);
      for (const chunk of chunks) {
        await this.app.client.chat.postMessage({
          channel,
          text: chunk,
          mrkdwn: false,
          thread_ts: response.ts
        });
      }
    }
    return response.ts;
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

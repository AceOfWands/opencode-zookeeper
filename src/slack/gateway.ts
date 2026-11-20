import { App } from "@slack/bolt";
import { config, slackConfigured } from "../config.js";
import { logger } from "../logger.js";
import type { AgentRegistry } from "../agents/registry.js";
import type { AgentInstance } from "../types.js";
import type { IdentityCatalog } from "../identity/catalog.js";
import type {
  OpenCodeOAuthAuthorization,
  OpenCodePermissionRequest,
  OpenCodeQuestionRequest,
  OpenCodePermissionReply,
  OpenCodeProvider
} from "../opencode/client.js";
import type { PendingAgentQuestion } from "../agents/questions.js";
import type { PendingAgentPermission } from "../agents/permissions.js";
import { AudioTranscriber } from "./audio-transcriber.js";

interface SlackFile {
  id?: string;
  name?: string;
  mimetype?: string;
  size?: number;
  type?: string;
}

interface SlackFileInfo extends SlackFile {
  url_private_download?: string;
}

const MAX_AUDIO_FILE_SIZE = 25 * 1024 * 1024;

interface InteractionCallbacks {
  getPendingByThread: (channelId: string, threadTs: string) => PendingAgentQuestion | undefined;
  submitAnswer: (question: PendingAgentQuestion, userId: string, text: string) => Promise<void>;
  getPendingPermissionByThread: (channelId: string, threadTs: string) => PendingAgentPermission | undefined;
  submitPermissionReply: (
    permission: PendingAgentPermission,
    userId: string,
    reply: OpenCodePermissionReply
  ) => Promise<void>;
  listProviderAuth: (instanceId: string) => Promise<{
    providers: OpenCodeProvider[];
    connected: string[];
    oauthProviders: string[];
  }>;
  authorizeProviderOAuth: (instanceId: string, providerId: string) => Promise<OpenCodeOAuthAuthorization>;
  completeProviderOAuth: (instanceId: string, providerId: string, code?: string) => Promise<void>;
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
  private readonly audioTranscriber?: AudioTranscriber;

  constructor(
    private readonly registry: AgentRegistry,
    private readonly catalog: IdentityCatalog,
    private readonly onMessage: (instanceId: string, text: string, channelId: string, threadTs?: string) => Promise<string | void>,
    private readonly createAgent: (identityId: string, displayName: string) => Promise<AgentInstance>,
    private readonly onChannelArchived: (channelId: string) => Promise<void>,
    private readonly onChannelDeleted: (channelId: string) => Promise<void>,
    private readonly interactionCallbacks: InteractionCallbacks
  ) {
    if (config.TRANSCRIPTION_API_KEY && config.TRANSCRIPTION_API_BASE_URL) {
      this.audioTranscriber = new AudioTranscriber(
        config.TRANSCRIPTION_API_BASE_URL,
        config.TRANSCRIPTION_API_KEY,
        config.TRANSCRIPTION_MODEL
      );
    }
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
        logger.error({ err: error, userId: command.user_id }, "Slack identity listing failed");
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
    this.app.command("/agent-oauth", async ({ ack, command, respond }) => {
      if (command.user_id !== config.SLACK_OWNER_USER_ID) {
        await ack({ response_type: "ephemeral", text: "Only the configured Slack owner can use this command." });
        return;
      }
      const instance = this.registry.getByChannel(command.channel_id);
      if (!instance) {
        await ack({ response_type: "ephemeral", text: "Use this command in an agent's private channel." });
        return;
      }
      const args = command.text.trim().split(/\s+/).filter(Boolean);
      const action = args[0];
      const providerId = args[1];
      const code = args[2];
      if (
        action === "providers" && args.length === 1
      ) {
        await ack({ response_type: "ephemeral", text: "Loading providers…" });
        try {
          const result = await this.interactionCallbacks.listProviderAuth(instance.id);
          const oauthProviders = new Set(result.oauthProviders);
          const lines = result.providers.slice(0, 100).map(provider => {
            const flags = [
              result.connected.includes(provider.id) ? "connected" : undefined,
              oauthProviders.has(provider.id) ? "OAuth" : undefined
            ].filter(Boolean);
            return `• ${escapeSlackText(provider.id)} — ${escapeSlackText(provider.name)}${flags.length ? ` (${flags.join(", ")})` : ""}`;
          });
          const text = lines.length
            ? `Available providers:\n${lines.join("\n")}${result.providers.length > 100 ? `\n…and ${result.providers.length - 100} more.` : ""}`
            : "No providers are available.";
          await respond({ response_type: "ephemeral", replace_original: true, text, mrkdwn: false });
        } catch (error) {
          logger.error({ err: error, userId: command.user_id, instanceId: instance.id }, "Slack provider listing failed");
          await respond({ response_type: "ephemeral", replace_original: true, text: "Could not list providers. Check the orchestrator logs." });
        }
        return;
      }
      if (action === "authorize" && providerId && args.length === 2) {
        await ack({ response_type: "ephemeral", text: `Starting OAuth for ${providerId}…` });
        try {
          const authorization = await this.interactionCallbacks.authorizeProviderOAuth(instance.id, providerId);
          await respond({
            response_type: "ephemeral",
            replace_original: true,
            text: [
              `OAuth authorization started for ${providerId}.`,
              authorization.url,
              authorization.instructions,
              authorization.method === "auto"
                ? `After authorizing in the browser, run \`/agent-oauth callback ${providerId}\`.`
                : `After authorizing in the browser, run \`/agent-oauth callback ${providerId} <code>\`.`
            ].map(escapeSlackText).join("\n"),
            mrkdwn: false
          });
        } catch (error) {
          logger.error({ err: error, userId: command.user_id, instanceId: instance.id, providerId }, "Slack provider OAuth authorization failed");
          await respond({ response_type: "ephemeral", replace_original: true, text: "Could not start OAuth. Check the provider ID and orchestrator logs." });
        }
        return;
      }
      if (action === "callback" && providerId && args.length <= 3 && (!code || code.length <= 2048)) {
        await ack({ response_type: "ephemeral", text: `Completing OAuth for ${providerId}…` });
        try {
          await this.interactionCallbacks.completeProviderOAuth(instance.id, providerId, code);
          await respond({
            response_type: "ephemeral",
            replace_original: true,
            text: `OAuth authentication completed for ${providerId}.`,
            mrkdwn: false
          });
        } catch (error) {
          logger.error({ err: error, userId: command.user_id, instanceId: instance.id, providerId }, "Slack provider OAuth callback failed");
          await respond({ response_type: "ephemeral", replace_original: true, text: "Could not complete OAuth. Check the code and orchestrator logs." });
        }
        return;
      }
      await ack({
        response_type: "ephemeral",
        text: "Usage: `/agent-oauth providers`, `/agent-oauth authorize <provider-id>`, or `/agent-oauth callback <provider-id> [code]`."
      });
    });
    this.app.event("channel_archive", async ({ event }) => this.handleChannelArchived(event.channel));
    this.app.event("channel_deleted", async ({ event }) => this.handleChannelDeleted(event.channel));
    this.app.event("group_deleted", async ({ event }) => this.handleChannelDeleted(event.channel));
    this.app.event("reaction_added", async ({ event }) => {
      if (event.reaction !== "white_check_mark" || event.item?.type !== "message") return;
      const channel = event.item.channel;
      const threadTs = event.item.ts;
      if (!channel || !threadTs) return;
      const userId = event.user;
      const instance = this.registry.getByChannel(channel);
      if (!instance || (instance.status !== "running" && instance.status !== "idle" && instance.status !== "stopped")) return;
      let pendingPermission = this.interactionCallbacks.getPendingPermissionByThread(channel, threadTs);
      if (!pendingPermission) {
        const resolvedThreadTs = await this.resolveSlackThreadTs(channel, threadTs);
        if (resolvedThreadTs && resolvedThreadTs !== threadTs) {
          pendingPermission = this.interactionCallbacks.getPendingPermissionByThread(channel, resolvedThreadTs);
        }
      }
      if (!pendingPermission) return;
      const permissionThreadTs = pendingPermission.threadTs ?? threadTs;
      if (userId !== config.SLACK_OWNER_USER_ID) {
        try {
          await this.postMessage(channel, "Only the configured Slack owner can answer this permission request.", permissionThreadTs);
        } catch (error) {
          logger.error({ err: error, instanceId: instance.id, permissionId: pendingPermission.permissionId }, "Permission reaction authorization notice failed");
        }
        return;
      }
      try {
        await this.interactionCallbacks.submitPermissionReply(pendingPermission, userId, "once");
      } catch (error) {
        logger.error({
          err: error,
          instanceId: instance.id,
          permissionId: pendingPermission.permissionId
        }, "Slack agent permission reaction failed");
        try {
          await this.postMessage(channel, "I could not submit that permission decision. The request remains pending.", permissionThreadTs);
        } catch (noticeError) {
          logger.error({ err: noticeError, instanceId: instance.id, permissionId: pendingPermission.permissionId }, "Permission reaction failure notice failed");
        }
        return;
      }
      try {
        await this.postMessage(channel, "Permission granted for this request only.", permissionThreadTs);
      } catch (error) {
        logger.error({
          err: error,
          instanceId: instance.id,
          permissionId: pendingPermission.permissionId
        }, "Permission reaction confirmation failed");
        try {
          await this.postMessage(channel, "The permission decision was accepted, but I could not post the confirmation.", permissionThreadTs);
        } catch (noticeError) {
          logger.error({ err: noticeError, instanceId: instance.id, permissionId: pendingPermission.permissionId }, "Permission reaction confirmation notice failed");
        }
      }
    });
    this.app.message(async ({ message, say, client }) => {
      const msg = message as {
        channel?: string;
        user?: string;
        text?: string;
        thread_ts?: string;
        bot_id?: string;
        subtype?: string;
        files?: SlackFile[];
      };
      if (
        !msg.channel
        || (!msg.text && !msg.files?.length)
        || msg.bot_id
        || (msg.subtype && msg.subtype !== "file_share")
        || !msg.user
      ) return;
      const instance = this.registry.getByChannel(msg.channel);
      if (!instance || (instance.status !== "running" && instance.status !== "idle" && instance.status !== "stopped")) return;
      let transcripts: string[] = [];
      const audioFiles = msg.files?.filter(file =>
        file.mimetype?.toLowerCase().startsWith("audio/") || file.type === "audio"
      ) ?? [];
      if (audioFiles.length > 0) {
        try {
          transcripts = await Promise.all(audioFiles.map(file => this.transcribeSlackAudio(client, file)));
        } catch (error) {
          logger.error({ err: error, instanceId: instance.id }, "Slack audio transcription failed");
          await say({ text: "I could not transcribe that audio. Please check the orchestrator logs." });
          return;
        }
      } else if (!msg.text && msg.files?.length) {
        await say({ text: "I can currently process audio attachments only." });
        return;
      }
      const messageText = msg.text
        ? [msg.text, ...transcripts].join("\n\n")
        : transcripts.join("\n\n");
      if (!messageText) return;
      if (msg.thread_ts) {
        const pending = this.interactionCallbacks.getPendingByThread(msg.channel, msg.thread_ts);
        if (pending) {
          if (msg.user !== config.SLACK_OWNER_USER_ID) {
            await say({ text: "Only the configured Slack owner can answer this question.", thread_ts: msg.thread_ts });
            return;
          }
          try {
            await this.interactionCallbacks.submitAnswer(pending, msg.user, messageText);
          } catch (error) {
            logger.error({ err: error, instanceId: instance.id, questionId: pending.questionId }, "Slack agent question reply failed");
            await say({ text: "I could not submit that answer. Please check the format and try again.", thread_ts: msg.thread_ts });
            return;
          }
          try {
            await this.postMessage(msg.channel, "Answer sent. The agent is continuing.", msg.thread_ts);
          } catch (error) {
            logger.error({ err: error, instanceId: instance.id, questionId: pending.questionId }, "Question answer confirmation failed");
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
          const decision = messageText.trim().toLowerCase();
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
              err: error,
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
              err: error,
              instanceId: instance.id,
              permissionId: pendingPermission.permissionId
            }, "Permission decision confirmation failed");
            await say({ text: "The permission decision was accepted, but I could not post the confirmation.", thread_ts: msg.thread_ts });
          }
          return;
        }
      }
      try {
        const response = await this.onMessage(instance.id, messageText, msg.channel);
        if (typeof response === "string" && response) {
          await this.postMessage(msg.channel, response);
        }
      } catch (error) {
        logger.error({ err: error, instanceId: instance.id }, "Slack message handling failed");
        await say({ text: "I could not process that message. Please try again." });
      }
    });
  }

  private async transcribeSlackAudio(client: App["client"], file: SlackFile): Promise<string> {
    if (!this.audioTranscriber) {
      throw new Error("Audio transcription is not configured");
    }
    if (!file.id) throw new Error("Slack audio file has no ID");

    const result = await client.files.info({ file: file.id });
    const slackFile = result.file as SlackFileInfo | undefined;
    if (!slackFile || slackFile.id !== file.id) {
      throw new Error("Slack did not return the requested audio file");
    }
    if (typeof slackFile.size === "number" && slackFile.size > MAX_AUDIO_FILE_SIZE) {
      throw new Error("Slack audio file exceeds the 25 MB transcription limit");
    }
    const contentType = slackFile.mimetype ?? file.mimetype;
    if (!contentType?.toLowerCase().startsWith("audio/")) {
      throw new Error("Slack file is not an audio file");
    }
    const downloadUrl = slackFile.url_private_download;
    const parsedDownloadUrl = downloadUrl ? new URL(downloadUrl) : undefined;
    if (!parsedDownloadUrl || parsedDownloadUrl.origin !== "https://files.slack.com") {
      throw new Error("Slack returned an invalid private file URL");
    }

    const response = await fetch(parsedDownloadUrl, {
      headers: { authorization: `Bearer ${config.SLACK_BOT_TOKEN}` }
    });
    if (!response.ok) throw new Error(`Slack audio download failed: HTTP ${response.status}`);
    const audio = Buffer.from(await response.arrayBuffer());
    if (audio.byteLength > MAX_AUDIO_FILE_SIZE) {
      throw new Error("Slack audio file exceeds the 25 MB transcription limit");
    }
    return this.audioTranscriber.transcribe(
      audio,
      slackFile.name ?? file.name ?? "audio",
      contentType
    );
  }

  async start(): Promise<void> {
    if (!this.app) return;
    await this.app.start();
    logger.info("Slack Socket Mode connected");
  }

  async stop(): Promise<void> {
    if (this.app) await this.app.stop();
  }

  private async resolveSlackThreadTs(channel: string, messageTs: string): Promise<string | undefined> {
    if (!this.app) return undefined;
    try {
      const response = await this.app.client.conversations.replies({
        channel,
        ts: messageTs,
        limit: 1
      });
      const message = response.messages?.find(candidate => candidate.ts === messageTs)
        ?? response.messages?.[0];
      if (!message) return undefined;
      return typeof message.thread_ts === "string" ? message.thread_ts : messageTs;
    } catch (error) {
      logger.debug({ err: error, channel, messageTs }, "Could not resolve Slack reaction thread");
      return undefined;
    }
  }

  async createPrivateChannel(name: string): Promise<string | undefined> {
    if (!this.app) return undefined;
    const created = await this.app.client.conversations.create({ name, is_private: true });
    const channelId = created.channel?.id;
    if (!channelId) throw new Error("Slack did not return a channel id");
    try {
      // The app/bot that created the channel is already a member. Invite only the human owner.
      await this.app.client.conversations.invite({ channel: channelId, users: config.SLACK_OWNER_USER_ID! });
    } catch (error) {
      try { await this.app.client.conversations.archive({ channel: channelId }); }
      catch (archiveError) { logger.warn({ err: archiveError, channel: channelId }, "Could not archive Slack channel after invitation failed"); }
      throw error;
    }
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

  async uploadFile(channel: string, filename: string, content: Buffer, initialComment?: string): Promise<void> {
    if (!this.app) throw new Error("Cannot upload a Slack file because Slack is not configured");
    await this.app.client.files.uploadV2({
      channel_id: channel,
      filename,
      file: content,
      ...(initialComment ? { initial_comment: initialComment } : {})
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
      "Reply in this thread with exactly, or react to this message with ✅:"
    ];
    if (request.always.length > 0) {
      lines.push('- "allow once" to allow this request only');
      lines.push('- "always allow" to remember the permission for these patterns:');
      lines.push(...request.always.map(pattern => `  - ${pattern}`));
    } else {
      lines.push('- "allow once" to allow this request only');
    }
    lines.push("- ✅ to allow this request only");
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
    catch (error) { logger.warn({ err: error, channel }, "Could not archive Slack channel"); }
  }

  private async handleChannelArchived(channelId: string): Promise<void> {
    try { await this.onChannelArchived(channelId); }
    catch (error) {
      logger.error({ err: error, channelId }, "Could not stop agent for archived Slack channel");
      throw error;
    }
  }

  private async handleChannelDeleted(channelId: string): Promise<void> {
    try { await this.onChannelDeleted(channelId); }
    catch (error) {
      logger.error({ err: error, channelId }, "Could not destroy agent for deleted Slack channel");
      throw error;
    }
  }
}

import { config, telegramConfigured } from "../config.js";
import { db } from "../db.js";
import { logger } from "../logger.js";
import type { AgentRegistry } from "../agents/registry.js";
import type { AgentInstance } from "../types.js";
import type { IdentityCatalog } from "../identity/catalog.js";
import type { PendingAgentQuestion } from "../agents/questions.js";
import type { PendingAgentPermission } from "../agents/permissions.js";
import type {
  OpenCodeOAuthAuthorization, OpenCodePermissionReply, OpenCodePermissionRequest,
  OpenCodeProvider, OpenCodeQuestionRequest
} from "../opencode/client.js";
import { AudioTranscriber } from "./audio-transcriber.js";

interface TelegramFile {
  file_id: string;
  file_size?: number;
  file_name?: string;
  mime_type?: string;
}

interface TelegramMessage {
  message_id: number;
  message_thread_id?: number;
  chat: { id: number; type: string };
  from?: { id: number; is_bot: boolean };
  text?: string;
  caption?: string;
  reply_to_message?: { message_id: number };
  voice?: TelegramFile;
  audio?: TelegramFile;
  document?: TelegramFile;
}

interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
}

interface InteractionCallbacks {
  getPendingByThread: (topicId: string, messageId: string) => PendingAgentQuestion | undefined;
  submitAnswer: (question: PendingAgentQuestion, userId: string, text: string) => Promise<void>;
  getPendingPermissionByThread: (topicId: string, messageId: string) => PendingAgentPermission | undefined;
  submitPermissionReply: (permission: PendingAgentPermission, userId: string, reply: OpenCodePermissionReply) => Promise<void>;
  listProviderAuth: (instanceId: string) => Promise<{ providers: OpenCodeProvider[]; connected: string[]; oauthProviders: string[] }>;
  authorizeProviderOAuth: (instanceId: string, providerId: string) => Promise<OpenCodeOAuthAuthorization>;
  completeProviderOAuth: (instanceId: string, providerId: string, code?: string) => Promise<void>;
}

const MAX_AUDIO_SIZE = 20 * 1024 * 1024;
const MAX_MESSAGE_LENGTH = 4096;

function splitText(text: string): string[] {
  const chunks: string[] = [];
  let chunk = "";
  for (const character of text) {
    if (chunk.length + character.length > MAX_MESSAGE_LENGTH) {
      chunks.push(chunk);
      chunk = "";
    }
    chunk += character;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

export class TelegramGateway {
  private readonly audioTranscriber?: AudioTranscriber;
  private controller?: AbortController;
  private polling?: Promise<void>;
  private readonly promptQueues = new Map<string, Promise<void>>();

  constructor(
    private readonly registry: AgentRegistry,
    private readonly catalog: IdentityCatalog,
    private readonly onMessage: (instanceId: string, text: string) => Promise<string | void>,
    private readonly createAgent: (identityId: string, displayName: string) => Promise<AgentInstance>,
    private readonly callbacks: InteractionCallbacks
  ) {
    if (config.TRANSCRIPTION_API_KEY && config.TRANSCRIPTION_API_BASE_URL) {
      this.audioTranscriber = new AudioTranscriber(config.TRANSCRIPTION_API_BASE_URL, config.TRANSCRIPTION_API_KEY, config.TRANSCRIPTION_MODEL);
    }
  }

  private async api<T>(method: string, payload: object | FormData, signal?: AbortSignal): Promise<T> {
    if (!telegramConfigured()) throw new Error("Telegram is not configured");
    const response = await fetch(`https://api.telegram.org/bot${config.TELEGRAM_BOT_TOKEN}/${method}`, {
      method: "POST",
      ...(payload instanceof FormData ? { body: payload } : {
        headers: { "content-type": "application/json" }, body: JSON.stringify(payload)
      }),
      signal
    });
    const data = await response.json() as { ok?: boolean; result?: T; description?: string };
    if (!response.ok || data.ok !== true || data.result === undefined) {
      throw new Error(`Telegram ${method} failed: ${data.description ?? `HTTP ${response.status}`}`);
    }
    return data.result;
  }

  async start(): Promise<void> {
    if (!telegramConfigured()) {
      logger.warn("Telegram is not configured; Telegram integration disabled");
      return;
    }
    const bot = await this.api<{ id: number }>("getMe", {});
    if (!Number.isSafeInteger(bot.id) || bot.id <= 0) throw new Error("Telegram did not return a valid bot ID");
    const webhook = await this.api<{ url: string }>("getWebhookInfo", {});
    if (webhook.url) throw new Error("Telegram webhook is configured; remove it before using long polling");
    this.controller = new AbortController();
    this.polling = this.poll(String(bot.id), this.controller.signal);
    logger.info("Telegram long polling started");
  }

  async stop(): Promise<void> {
    this.controller?.abort();
    await this.polling;
    this.controller = undefined;
    this.polling = undefined;
  }

  private async poll(botId: string, signal: AbortSignal): Promise<void> {
    let offset = (db.prepare("SELECT next_offset FROM telegram_polling_offsets WHERE bot_id = ?").get(botId) as { next_offset: number } | undefined)?.next_offset;
    while (!signal.aborted) {
      try {
        const updates = await this.api<TelegramUpdate[]>("getUpdates", {
          ...(offset === undefined ? {} : { offset }), timeout: 25, allowed_updates: ["message"]
        }, signal);
        for (const update of updates) {
          offset = update.update_id + 1;
          db.prepare(`INSERT INTO telegram_polling_offsets(bot_id, next_offset) VALUES(?, ?)
            ON CONFLICT(bot_id) DO UPDATE SET next_offset = excluded.next_offset`).run(botId, offset);
          void this.handleUpdate(update).catch(error => {
            logger.error({ err: error, updateId: update.update_id }, "Telegram update handling failed");
          });
        }
      } catch (error) {
        if (signal.aborted) break;
        logger.error({ err: error }, "Telegram polling failed; retrying");
        await new Promise<void>(resolve => {
          const onAbort = () => { clearTimeout(timer); resolve(); };
          const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, 2000);
          signal.addEventListener("abort", onAbort, { once: true });
        });
      }
    }
  }

  async createTopic(name: string): Promise<string | undefined> {
    if (!telegramConfigured()) return undefined;
    const topic = await this.api<{ message_thread_id: number }>("createForumTopic", {
      chat_id: config.TELEGRAM_OWNER_USER_ID, name: name.slice(0, 128)
    });
    if (!Number.isSafeInteger(topic.message_thread_id) || topic.message_thread_id <= 0) {
      throw new Error("Telegram did not return a valid topic ID");
    }
    return String(topic.message_thread_id);
  }

  async deleteTopic(topicId: string): Promise<void> {
    await this.api("deleteForumTopic", { chat_id: config.TELEGRAM_OWNER_USER_ID, message_thread_id: Number(topicId) });
  }

  private async send(topicId: string | undefined, text: string, replyTo?: number): Promise<number> {
    let firstId: number | undefined;
    for (const chunk of splitText(text)) {
      const message = await this.api<{ message_id: number }>("sendMessage", {
        chat_id: config.TELEGRAM_OWNER_USER_ID,
        ...(topicId ? { message_thread_id: Number(topicId) } : {}),
        text: chunk,
        ...(replyTo ? { reply_parameters: { message_id: replyTo } } : {})
      });
      if (!Number.isSafeInteger(message.message_id) || message.message_id <= 0) {
        throw new Error("Telegram did not return a valid message ID");
      }
      firstId ??= message.message_id;
    }
    if (!firstId) throw new Error("Cannot send an empty Telegram message");
    return firstId;
  }

  async postMessage(topicId: string, text: string): Promise<void> {
    await this.send(topicId, text);
  }

  async uploadFile(topicId: string, filename: string, content: Buffer, comment?: string): Promise<void> {
    const form = new FormData();
    form.set("chat_id", config.TELEGRAM_OWNER_USER_ID ?? "");
    form.set("message_thread_id", topicId);
    form.set("document", new Blob([new Uint8Array(content)]), filename);
    if (comment) {
      if (comment.length > 1024) throw new Error("Telegram file caption exceeds 1024 characters");
      form.set("caption", comment);
    }
    await this.api("sendDocument", form);
  }

  async postQuestion(topicId: string, displayName: string, request: OpenCodeQuestionRequest): Promise<string> {
    const lines = [`${displayName} needs your input. Reply to the final message to continue.`, ""];
    request.questions.forEach((question, index) => {
      lines.push(`${index + 1}. ${question.header ? `${question.header}: ` : ""}${question.question}`);
      question.options.forEach((option, i) => lines.push(`   ${i + 1}) ${option.label}${option.description ? ` - ${option.description}` : ""}`));
      if (question.custom) lines.push("   You can also enter a custom answer.");
      if (question.multiple) lines.push("   For multiple selections, separate option labels with semicolons.");
      lines.push("");
    });
    lines.push(request.questions.length > 1 ? "Reply with one answer per line, in question order." : "Reply with an option label or number, or a custom answer if allowed.");
    const text = lines.join("\n");
    return this.postInteractionMessage(topicId, text);
  }

  async postPermission(topicId: string, displayName: string, request: OpenCodePermissionRequest): Promise<string> {
    const lines = [
      `${displayName} is requesting permission.`, `Action: ${request.permission}`,
      ...(request.message ? [`Details: ${request.message}`] : []),
      "", "Requested resources:", ...(request.patterns.length ? request.patterns.map(value => `- ${value}`) : ["- No resource patterns provided"]),
      "", 'Reply to the final message with "allow once", "deny"' + (request.always.length ? ', or "always allow".' : "."),
      ...(request.always.length ? ["Persistent scope:", ...request.always.map(value => `- ${value}`)] : []),
      ...(Object.keys(request.metadata).length ? ["", `Metadata: ${JSON.stringify(request.metadata)}`] : [])
    ];
    const text = lines.join("\n");
    return this.postInteractionMessage(topicId, text);
  }

  private async postInteractionMessage(topicId: string, text: string): Promise<string> {
    if (text.length <= MAX_MESSAGE_LENGTH) return String(await this.send(topicId, text));
    await this.send(topicId, text);
    return String(await this.send(topicId, "Reply to this message with your answer to the request above."));
  }

  private async transcribe(file: TelegramFile): Promise<string> {
    if (!this.audioTranscriber) throw new Error("Audio transcription is not configured");
    if (file.file_size && file.file_size > MAX_AUDIO_SIZE) throw new Error("Telegram audio exceeds the 20 MB download limit");
    const info = await this.api<{ file_path?: string; file_size?: number }>("getFile", { file_id: file.file_id });
    if (!info.file_path || !/^[a-zA-Z0-9_./-]+$/.test(info.file_path) || info.file_path.split("/").includes("..")) {
      throw new Error("Telegram returned an invalid file path");
    }
    if (info.file_size && info.file_size > MAX_AUDIO_SIZE) throw new Error("Telegram audio exceeds the 20 MB download limit");
    const response = await fetch(`https://api.telegram.org/file/bot${config.TELEGRAM_BOT_TOKEN}/${info.file_path}`);
    if (!response.ok) throw new Error(`Telegram file download failed: HTTP ${response.status}`);
    const audio = Buffer.from(await response.arrayBuffer());
    if (audio.length > MAX_AUDIO_SIZE) throw new Error("Telegram audio exceeds the 20 MB download limit");
    return this.audioTranscriber.transcribe(audio, file.file_name ?? "audio.ogg", file.mime_type ?? "audio/ogg");
  }

  async handleUpdate(update: TelegramUpdate): Promise<void> {
    const message = update.message;
    if (!message || message.chat.type !== "private" || !message.from || message.from.is_bot
      || String(message.from.id) !== config.TELEGRAM_OWNER_USER_ID
      || String(message.chat.id) !== config.TELEGRAM_OWNER_USER_ID) return;
    const topicId = message.message_thread_id === undefined ? undefined : String(message.message_thread_id);
    try {
      const text = message.text ?? message.caption ?? "";
      if (text.startsWith("/")) {
        await this.handleCommand(topicId, text);
        return;
      }
      if (!topicId) return;
      const instance = this.registry.getByTopic(topicId);
      if (!instance || !["running", "idle", "stopped"].includes(instance.status)) return;
      const file = message.voice ?? message.audio ?? (message.document?.mime_type?.startsWith("audio/") ? message.document : undefined);
      if (message.document && !file) {
        await this.send(topicId, "I can currently process audio attachments only.");
        return;
      }
      const transcript = file ? await this.transcribe(file) : "";
      const input = [text, transcript].filter(Boolean).join("\n\n");
      if (!input) return;
      const replyId = message.reply_to_message && String(message.reply_to_message.message_id);
      const question = replyId ? this.callbacks.getPendingByThread(topicId, replyId) : undefined;
      if (question) {
        await this.callbacks.submitAnswer(question, String(message.from.id), input);
        try {
          await this.send(topicId, "Answer sent. The agent is continuing.", message.reply_to_message?.message_id);
        } catch (error) {
          logger.error({ err: error, topicId, questionId: question.questionId }, "Question accepted but confirmation failed");
        }
        return;
      }
      const permission = replyId ? this.callbacks.getPendingPermissionByThread(topicId, replyId) : undefined;
      if (permission) {
        const decision = input.trim().toLowerCase();
        const reply: OpenCodePermissionReply | undefined = decision === "allow once" ? "once"
          : decision === "deny" ? "reject"
          : decision === "always allow" && permission.always.length ? "always" : undefined;
        if (!reply) {
          await this.send(topicId, `Reply with allow once, deny${permission.always.length ? ", or always allow" : ""}.`, message.reply_to_message?.message_id);
          return;
        }
        await this.callbacks.submitPermissionReply(permission, String(message.from.id), reply);
        try {
          await this.send(topicId, "Permission decision sent. The agent is continuing.", message.reply_to_message?.message_id);
        } catch (error) {
          logger.error({ err: error, topicId, permissionId: permission.permissionId }, "Permission accepted but confirmation failed");
        }
        return;
      }
      const previous = this.promptQueues.get(topicId) ?? Promise.resolve();
      const operation = previous.catch(() => undefined).then(async () => {
        const response = await this.onMessage(instance.id, input);
        if (response) await this.postMessage(topicId, response);
      });
      this.promptQueues.set(topicId, operation);
      try { await operation; }
      finally { if (this.promptQueues.get(topicId) === operation) this.promptQueues.delete(topicId); }
    } catch (error) {
      logger.error({ err: error, topicId, updateId: update.update_id }, "Telegram message handling failed");
      await this.send(topicId, "I could not process that message. Please check the format and orchestrator logs.");
    }
  }

  private async handleCommand(topicId: string | undefined, text: string): Promise<void> {
    const [commandWithBot, ...args] = text.trim().split(/\s+/);
    const command = commandWithBot?.split("@")[0];
    if (command === "/start") {
      await this.send(topicId, "Use /identities and /agent_create <identity-id> <agent name> to create an agent.");
    } else if (command === "/identities") {
      const identities = await this.catalog.list();
      await this.send(topicId, identities.length ? `Available identities:\n${identities.map(identity => `${identity.id} - ${identity.name} (v${identity.version})`).join("\n")}` : "No valid identities are available.");
    } else if (command === "/agent_create") {
      const [identityId, ...name] = args;
      const displayName = name.join(" ").trim();
      if (!identityId || !/^[a-z0-9][a-z0-9-]*$/.test(identityId) || !displayName || displayName.length > 60) {
        await this.send(topicId, "Usage: /agent_create <identity-id> <agent name> (name: 1-60 characters).");
        return;
      }
      await this.send(topicId, `Creating ${displayName}...`);
      const instance = await this.createAgent(identityId, displayName);
      await this.send(topicId, `Created ${instance.displayName} (${instance.identityId}@${instance.identityVersion}).`);
    } else if (command === "/agent_oauth") {
      const instance = topicId && this.registry.getByTopic(topicId);
      if (!instance) {
        await this.send(topicId, "Use this command in an agent topic.");
        return;
      }
      if (args[0] === "providers" && args.length === 1) {
        const result = await this.callbacks.listProviderAuth(instance.id);
        await this.send(topicId, result.providers.length ? result.providers.map(provider =>
          `${provider.id} - ${provider.name}${result.connected.includes(provider.id) ? " (connected)" : ""}${result.oauthProviders.includes(provider.id) ? " (OAuth)" : ""}`).join("\n") : "No providers are available.");
      } else if (args[0] === "authorize" && args[1] && args.length === 2) {
        const result = await this.callbacks.authorizeProviderOAuth(instance.id, args[1]);
        await this.send(topicId, JSON.stringify(result, null, 2));
      } else if (args[0] === "callback" && args[1] && args.length <= 3) {
        await this.callbacks.completeProviderOAuth(instance.id, args[1], args[2]);
        await this.send(topicId, "Provider OAuth completed.");
      } else {
        await this.send(topicId, "Usage: /agent_oauth providers | authorize <provider-id> | callback <provider-id> [code]");
      }
    } else {
      await this.send(topicId, "Unknown command.");
    }
  }
}

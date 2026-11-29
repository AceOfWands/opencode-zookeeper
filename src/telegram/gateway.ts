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
import {
  renderTelegramHtml,
  splitTelegramHtml,
  splitTelegramText,
  TELEGRAM_MESSAGE_MAX_LENGTH
} from "./markdown.js";
import { LRUCache } from "lru-cache";
import { randomBytes } from "node:crypto";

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
  forum_topic_edited?: { name?: string };
  voice?: TelegramFile;
  audio?: TelegramFile;
  document?: TelegramFile;
  photo?: TelegramFile[];
  video?: TelegramFile;
  animation?: TelegramFile;
  video_note?: TelegramFile;
  sticker?: TelegramFile;
}

interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
  stopped_message_generation?: {
    chat: { id: number };
    message_thread_id?: number;
    draft_id: number;
  };
}

interface TelegramCallbackQuery {
  id: string;
  from: { id: number; is_bot: boolean };
  message?: TelegramMessage;
  data?: string;
}

interface CachedModelList {
  instanceId: string;
  models: Array<{ providerId: string; providerName: string; modelId: string; modelName: string }>;
  searchQuery?: string;
}

interface InteractionCallbacks {
  getPendingByThread: (topicId: string, messageId: string) => PendingAgentQuestion | undefined;
  submitAnswer: (question: PendingAgentQuestion, userId: string, text: string) => Promise<void>;
  getPendingPermissionByThread: (topicId: string, messageId: string) => PendingAgentPermission | undefined;
  submitPermissionReply: (permission: PendingAgentPermission, userId: string, reply: OpenCodePermissionReply) => Promise<void>;
  listProviderAuth: (instanceId: string) => Promise<{ providers: OpenCodeProvider[]; connected: string[]; oauthProviders: string[] }>;
  listModels: (instanceId: string) => Promise<Array<{ providerId: string; providerName: string; modelId: string; modelName: string }>>;
  setModel: (instanceId: string, providerId: string, modelId: string) => Promise<void>;
  selectSession: (instanceId: string, sessionId: string) => Promise<{ id: string; title?: string }>;
  deleteSession: (instanceId: string, sessionId: string) => Promise<{ id: string; title?: string } | undefined>;
  listSessions: (instanceId: string, limit?: number, cursor?: string, search?: string) => Promise<{
    data?: Array<{ id: string; title?: string; createdAt?: string | number; time?: { created?: number; updated?: number } }>;
    items?: Array<{ id: string; title?: string; createdAt?: string | number; time?: { created?: number; updated?: number } }>;
    sessions?: Array<{ id: string; title?: string; createdAt?: string | number; time?: { created?: number; updated?: number } }>;
    cursor?: { next?: string; previous?: string };
  }>;
  createNewSession: (instanceId: string, oldSessionTitle?: string) => Promise<{ id: string; title?: string }>;
  getCurrentModel: (instanceId: string) => Promise<{ providerId: string; modelId: string; modelName?: string } | undefined>;
  authorizeProviderOAuth: (instanceId: string, providerId: string) => Promise<OpenCodeOAuthAuthorization>;
  completeProviderOAuth: (instanceId: string, providerId: string, code?: string) => Promise<void>;
  restartAgent: (instanceId: string) => Promise<void>;
  isProcessingInteraction: (instanceId: string) => boolean;
}

const MAX_FILE_SIZE = 20 * 1024 * 1024;
const MAX_MESSAGE_LENGTH = TELEGRAM_MESSAGE_MAX_LENGTH;

function isTelegramMarkupParseError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /can't parse entities|can't find end of|unsupported start tag/i.test(error.message);
}

export class TelegramGateway {
  private readonly audioTranscriber?: AudioTranscriber;
  private controller?: AbortController;
  private polling?: Promise<void>;
  private readonly promptQueues = new Map<string, Promise<void>>();
  private readonly pendingInteractionIds = new Map<string, Set<string>>();
  private nextInlineWidgetId = 1;
  private nextDraftId = 1;
  private draftQueues = new Map<string, Promise<void>>();
  private lastDraftSentAt = new Map<string, number>();
  private readonly draftTargets = new Map<number, { topicId: string; instanceId: string }>();
  private readonly questionWidgets = new Map<number, {
    request: OpenCodeQuestionRequest;
    selections: string[][];
  }>();
  private readonly permissionWidgets = new Map<number, OpenCodePermissionRequest>();
  private readonly modelPageSize = 10;
  private readonly sessionPageSize = 10;
  private readonly deletingSessions = new Set<string>();
  private readonly sessionCache = new LRUCache<string, {
    instanceId: string;
    sessions: Array<{ id: string; title?: string; createdAt?: string | number; time?: { created?: number; updated?: number } }>;
    nextCursor?: string;
    previousCursor?: string;
    search?: string;
    deleteWidgetId?: string;
    deletedIds?: Set<string>;
  }>({ max: 100, ttl: 5 * 60 * 1000 });
  private readonly modelCacheTtlMs = 5 * 60 * 1000;
  private readonly modelCache = new LRUCache<string, CachedModelList>({
    max: 100,
    ttl: this.modelCacheTtlMs
  });
  private newSessionWizard?: { instanceId: string; topicId: string };
  private creationWizard?: {
    step: "identity" | "name" | "confirm";
    identities: Array<{ id: string; name: string }>;
    identityId?: string;
    displayName?: string;
  };

  constructor(
    private readonly registry: AgentRegistry,
    private readonly catalog: IdentityCatalog,
    private readonly onMessage: (
      instanceId: string,
      text: string,
      draft?: { onText: (text: string) => void | Promise<void> },
      attachment?: { filename: string; content: Buffer }
    ) => Promise<string | void>,
    private readonly createAgent: (identityId: string, displayName: string) => Promise<AgentInstance>,
    private readonly callbacks: InteractionCallbacks,
    private readonly onDraftStopped?: (instanceId: string) => Promise<void>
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
    const responseText = await response.text().catch(() => "");
    let data: { ok?: boolean; result?: T; description?: string } | undefined;
    if (responseText.trim()) {
      try {
        data = JSON.parse(responseText) as { ok?: boolean; result?: T; description?: string };
      } catch {
        throw new Error(`Telegram ${method} failed: non-JSON response (HTTP ${response.status})`);
      }
    }
    if (!response.ok || data?.ok !== true || data.result === undefined) {
      throw new Error(`Telegram ${method} failed: ${data?.description ?? `HTTP ${response.status}`}`);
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
    await this.api("setMyCommands", {
      commands: [
        { command: "create", description: "Create a new agent" },
        { command: "identities", description: "List available identities" },
        { command: "agent_create", description: "Create an agent with explicit arguments" },
        { command: "models", description: "List or search available models in an agent topic" },
        { command: "model", description: "Show the current model in an agent topic" },
        { command: "status", description: "Show the agent status in its topic" },
        { command: "new_session", description: "Create a new OpenCode session for this agent" },
        { command: "list_sessions", description: "List sessions for this agent" },
        { command: "search_session", description: "Search sessions by title" },
        { command: "delete_session", description: "Delete sessions, optionally filtering by title" },
        { command: "agent_oauth", description: "Manage provider OAuth" },
        { command: "reboot", description: "Reboot this agent" }
      ]
    });
    await this.api("setChatMenuButton", {
      chat_id: config.TELEGRAM_OWNER_USER_ID,
      menu_button: {
        type: "commands"
      }
    });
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
          ...(offset === undefined ? {} : { offset }), timeout: 25,
          allowed_updates: ["message", "callback_query", "stopped_message_generation"]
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
    const rawChunks = splitTelegramText(text);
    const htmlChunks = config.TELEGRAM_MESSAGE_FORMAT_MODE === "markdown"
      ? splitTelegramHtml(renderTelegramHtml(text))
      : rawChunks;
    let fallbackToRaw = false;

    for (let index = 0; index < htmlChunks.length; index++) {
      const chunk = fallbackToRaw ? (rawChunks[index] ?? "") : htmlChunks[index] ?? "";
      const payload = {
        chat_id: config.TELEGRAM_OWNER_USER_ID,
        ...(topicId ? { message_thread_id: Number(topicId) } : {}),
        text: chunk,
        ...(replyTo ? { reply_parameters: { message_id: replyTo } } : {})
      };
      let message: { message_id: number };
      if (config.TELEGRAM_MESSAGE_FORMAT_MODE === "markdown" && !fallbackToRaw) {
        try {
          message = await this.api<{ message_id: number }>("sendMessage", {
            ...payload,
            parse_mode: "HTML"
          });
        } catch (error) {
          if (!isTelegramMarkupParseError(error)) throw error;
          fallbackToRaw = true;
          logger.warn({ err: error, topicId }, "Telegram rich-text rendering failed; falling back to plain text");
          message = await this.api<{ message_id: number }>("sendMessage", {
            ...payload,
            text: rawChunks[index] ?? ""
          });
        }
      } else {
        message = await this.api<{ message_id: number }>("sendMessage", payload);
      }
      if (!Number.isSafeInteger(message.message_id) || message.message_id <= 0) {
        throw new Error("Telegram did not return a valid message ID");
      }
      firstId ??= message.message_id;
    }
    if (fallbackToRaw) {
      for (let index = htmlChunks.length; index < rawChunks.length; index++) {
        const message = await this.api<{ message_id: number }>("sendMessage", {
          chat_id: config.TELEGRAM_OWNER_USER_ID,
          ...(topicId ? { message_thread_id: Number(topicId) } : {}),
          text: rawChunks[index] ?? "",
          ...(replyTo ? { reply_parameters: { message_id: replyTo } } : {})
        });
        if (!Number.isSafeInteger(message.message_id) || message.message_id <= 0) {
          throw new Error("Telegram did not return a valid message ID");
        }
        firstId ??= message.message_id;
      }
    }
    if (!firstId) throw new Error("Cannot send an empty Telegram message");
    return firstId;
  }

  private async sendDraft(
    topicId: string,
    draftId: number,
    text: string
  ): Promise<void> {
    const queueKey = `${config.TELEGRAM_OWNER_USER_ID}:${topicId}`;
    const previous = this.draftQueues.get(queueKey) ?? Promise.resolve();
    const operation = previous.catch(() => undefined).then(async () => {
      const minimumIntervalMs = 1000;
      const elapsed = Date.now() - (this.lastDraftSentAt.get(queueKey) ?? 0);
      if (elapsed < minimumIntervalMs) {
        await new Promise(resolve => setTimeout(resolve, minimumIntervalMs - elapsed));
      }

      const payload = {
        chat_id: config.TELEGRAM_OWNER_USER_ID,
        message_thread_id: Number(topicId),
        draft_id: draftId,
        text,
        can_stop: true,
        keep_on_stop: true
      };
      try {
        await this.api("sendMessageDraft", payload);
        this.lastDraftSentAt.set(queueKey, Date.now());
      } catch (error) {
        const retryAfterMatch = error instanceof Error
          ? /retry after (\d+)/i.exec(error.message)
          : null;
        if (retryAfterMatch) {
          const retryAfterMs = (Number(retryAfterMatch[1]) + 1) * 1000;
          await new Promise(resolve => setTimeout(resolve, retryAfterMs));
          try {
            await this.api("sendMessageDraft", payload);
            this.lastDraftSentAt.set(queueKey, Date.now());
          } catch (retryError) {
            if (retryError instanceof Error
              && /Too Many Requests: retry after \d+/i.test(retryError.message)) return;
            throw retryError;
          }
          return;
        }
        throw error;
      }
    });
    this.draftQueues.set(queueKey, operation);
    try {
      await operation;
    } finally {
      if (this.draftQueues.get(queueKey) === operation) this.draftQueues.delete(queueKey);
    }
  }

  private async sendWithKeyboard(
    topicId: string,
    text: string,
    keyboard: Array<Array<{ text: string; callback_data: string }>>,
    replyTo?: number
  ): Promise<number> {
    const payload = {
      chat_id: config.TELEGRAM_OWNER_USER_ID,
      message_thread_id: Number(topicId),
      text: text.slice(0, MAX_MESSAGE_LENGTH),
      ...(replyTo ? { reply_parameters: { message_id: replyTo } } : {}),
      reply_markup: { inline_keyboard: keyboard }
    };
    let message: { message_id: number };
    if (config.TELEGRAM_MESSAGE_FORMAT_MODE === "markdown") {
      try {
        message = await this.api<{ message_id: number }>("sendMessage", {
          ...payload,
          text: renderTelegramHtml(payload.text),
          parse_mode: "HTML"
        });
      } catch (error) {
        logger.warn({ err: error, topicId }, "Telegram rich-text rendering failed; retrying as plain text");
        message = await this.api<{ message_id: number }>("sendMessage", payload);
      }
    } else {
      message = await this.api<{ message_id: number }>("sendMessage", payload);
    }
    if (!Number.isSafeInteger(message.message_id) || message.message_id <= 0) {
      throw new Error("Telegram did not return a valid message ID");
    }
    return message.message_id;
  }

  private async editPermissionMessage(
    topicId: string,
    messageId: number,
    text: string
  ): Promise<boolean> {
    try {
      await this.api("editMessageText", {
        chat_id: config.TELEGRAM_OWNER_USER_ID,
        message_thread_id: Number(topicId),
        message_id: messageId,
        text,
        reply_markup: { inline_keyboard: [] }
      });
      return true;
    } catch (error) {
      logger.warn({ err: error, topicId, messageId }, "Telegram permission message edit failed");
      return false;
    }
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

  private beginPendingInteraction(topicId: string, interactionId: string): void {
    const ids = this.pendingInteractionIds.get(topicId) ?? new Set<string>();
    ids.add(interactionId);
    this.pendingInteractionIds.set(topicId, ids);
  }

  private endPendingInteraction(topicId: string, interactionId: string): void {
    const ids = this.pendingInteractionIds.get(topicId);
    if (!ids) return;
    ids.delete(interactionId);
    if (ids.size === 0) this.pendingInteractionIds.delete(topicId);
  }

  private isSessionSwitchBlocked(topicId: string): boolean {
    return this.promptQueues.has(topicId) || this.deletingSessions.has(topicId) || (this.pendingInteractionIds.get(topicId)?.size ?? 0) > 0;
  }

  private async rejectSessionSwitch(callback: TelegramCallbackQuery, topicId: string): Promise<void> {
    await this.api("answerCallbackQuery", {
      callback_query_id: callback.id,
      text: "Session switching is unavailable while this agent has an active turn, queued message, or pending question/permission.",
      show_alert: true
    });
  }

  async postQuestion(topicId: string, displayName: string, request: OpenCodeQuestionRequest): Promise<string> {
    const pendingId = `question:${request.id}`;
    this.beginPendingInteraction(topicId, pendingId);
    try {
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
    if (text.length > MAX_MESSAGE_LENGTH) {
      const messageId = await this.postInteractionMessage(topicId, text);
      return messageId;
    }

    const widgetId = this.nextInlineWidgetId++;
    this.questionWidgets.set(widgetId, {
      request,
      selections: request.questions.map(() => [])
    });
    const keyboard: Array<Array<{ text: string; callback_data: string }>> = [];
    request.questions.forEach((question, questionIndex) => {
      question.options.forEach((option, optionIndex) => {
        keyboard.push([{
          text: `${question.header ? `${question.header}: ` : ""}${option.label}`.slice(0, 64),
          callback_data: `aq:${widgetId}:${questionIndex}:${optionIndex}`
        }]);
      });
      if (question.custom) {
        keyboard.push([{
          text: "Enter custom answer",
          callback_data: `acustom:${widgetId}:${questionIndex}`
        }]);
      }
    });
    if (request.questions.length > 1 || request.questions.some(question => question.multiple)) {
      keyboard.push([{
        text: "Done",
        callback_data: `adone:${widgetId}`
      }]);
    }
    const messageId = await this.sendWithKeyboard(topicId, text, keyboard);
    return String(messageId);
    } catch (error) {
      this.endPendingInteraction(topicId, pendingId);
      throw error;
    }
  }

  async postPermission(topicId: string, displayName: string, request: OpenCodePermissionRequest): Promise<string> {
    const pendingId = `permission:${request.id}`;
    this.beginPendingInteraction(topicId, pendingId);
    try {
    const lines = [
      `## **${displayName} needs permission**`,
      "",
      `**Action:** \`${request.permission}\``,
      ...(request.message ? ["", `**Details:** ${request.message}`] : []),
      "",
      "### **Requested resources**",
      ...(request.patterns.length
        ? request.patterns.map(value => `- \`${value}\``)
        : ["- _No resource patterns provided_"]),
      ...(request.always.length
        ? ["", "### **Persistent scope**", ...request.always.map(value => `- \`${value}\``)]
        : []),
      ...(Object.keys(request.metadata).length
        ? ["", "### **Metadata**", `\`\`\`json\n${JSON.stringify(request.metadata, null, 2)}\n\`\`\``]
        : []),
      "",
      "Choose an action below" + (request.always.length
        ? " or reply with **allow once**, **deny**, or **always allow**."
        : " or reply with **allow once** or **deny**.")
    ];
    const text = lines.join("\n");
    if (text.length > MAX_MESSAGE_LENGTH) {
      return this.postInteractionMessage(topicId, text);
    }
    const widgetId = this.nextInlineWidgetId++;
    this.permissionWidgets.set(widgetId, request);
    const choices: Array<{ text: string; callback_data: string }> = [
      { text: "Allow once", callback_data: `ap:${widgetId}:once` },
      { text: "Deny", callback_data: `ap:${widgetId}:reject` }
    ];
    if (request.always.length > 0) {
      choices.push({ text: "Always allow", callback_data: `ap:${widgetId}:always` });
    }
    const messageId = await this.sendWithKeyboard(
      topicId,
      text,
      [choices],
    );
    return String(messageId);
    } catch (error) {
      this.endPendingInteraction(topicId, pendingId);
      throw error;
    }
  }

  private async postInteractionMessage(topicId: string, text: string): Promise<string> {
    if (text.length <= MAX_MESSAGE_LENGTH) return String(await this.send(topicId, text));
    await this.send(topicId, text);
    return String(await this.send(topicId, "Reply to this message with your answer to the request above."));
  }

  private async downloadFile(file: TelegramFile): Promise<Buffer> {
    if (file.file_size !== undefined && file.file_size > MAX_FILE_SIZE) throw new Error("Telegram file exceeds the 20 MB download limit");
    const info = await this.api<{ file_path?: string; file_size?: number }>("getFile", { file_id: file.file_id });
    if (!info.file_path || !/^[a-zA-Z0-9_./-]+$/.test(info.file_path) || info.file_path.split("/").includes("..")) {
      throw new Error("Telegram returned an invalid file path");
    }
    if (info.file_size !== undefined && info.file_size > MAX_FILE_SIZE) throw new Error("Telegram file exceeds the 20 MB download limit");
    const response = await fetch(`https://api.telegram.org/file/bot${config.TELEGRAM_BOT_TOKEN}/${info.file_path}`);
    if (!response.ok) throw new Error(`Telegram file download failed: HTTP ${response.status}`);
    if (!response.body) throw new Error("Telegram file download returned no body");
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_FILE_SIZE) {
          await reader.cancel();
          throw new Error("Telegram file exceeds the 20 MB download limit");
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, size);
  }

  async handleUpdate(update: TelegramUpdate): Promise<void> {
    if (update.stopped_message_generation) {
      const stopped = update.stopped_message_generation;
      if (String(stopped.chat.id) !== config.TELEGRAM_OWNER_USER_ID) return;
      const target = this.draftTargets.get(stopped.draft_id);
      if (target && (!stopped.message_thread_id || String(stopped.message_thread_id) === target.topicId)) {
        this.draftTargets.delete(stopped.draft_id);
        await this.onDraftStopped?.(target.instanceId);
      }
      return;
    }
    if (update.callback_query) {
      await this.handleCallbackQuery(update.callback_query);
      return;
    }
    const message = update.message;
    if (!message || message.chat.type !== "private" || !message.from || message.from.is_bot
      || String(message.from.id) !== config.TELEGRAM_OWNER_USER_ID
      || String(message.chat.id) !== config.TELEGRAM_OWNER_USER_ID) return;
    const topicId = message.message_thread_id === undefined ? undefined : String(message.message_thread_id);
    if (message.forum_topic_edited) {
      if (topicId) {
        const displayName = message.forum_topic_edited.name?.trim().slice(0, 60);
        if (displayName) {
          const instance = this.registry.getByTopic(topicId);
          if (instance && instance.displayName !== displayName) {
            this.registry.update(instance.id, { displayName });
          }
        }
      }
      return;
    }
    try {
      const text = message.text ?? message.caption ?? "";
      const audioFile = message.voice ?? message.audio ?? (message.document?.mime_type?.startsWith("audio/") ? message.document : undefined);
      const file = message.document ?? message.photo?.at(-1) ?? message.video ?? message.animation
        ?? message.video_note ?? message.sticker ?? message.voice ?? message.audio;
      if (!file && text.startsWith("/")) {
        await this.handleCommand(topicId, text);
        return;
      }
      if (!topicId && this.creationWizard?.step === "name") {
        await this.finishWizardName(text);
        return;
      }
      if (topicId && this.newSessionWizard?.topicId === topicId) {
        await this.finishNewSessionName(topicId, text);
        return;
      }
      if (!topicId) return;
      const instance = this.registry.getByTopic(topicId);
      if (!instance || !["running", "idle", "stopped"].includes(instance.status)) return;
      const replyId = message.reply_to_message && String(message.reply_to_message.message_id);
      const question = replyId ? this.callbacks.getPendingByThread(topicId, replyId) : undefined;
      const permission = replyId ? this.callbacks.getPendingPermissionByThread(topicId, replyId) : undefined;
      let input = text;
      if ((question || permission) && file) {
        if (!audioFile || !this.audioTranscriber) {
          await this.send(topicId, "Please reply to this request with text or configured audio transcription, not a file.");
          return;
        }
        const content = await this.downloadFile(audioFile);
        const transcript = await this.audioTranscriber.transcribe(content, audioFile.file_name ?? "audio.ogg", audioFile.mime_type ?? "audio/ogg");
        input = [text, transcript].filter(Boolean).join("\n\n");
      }
      if (!input && !file) return;
      if (this.deletingSessions.has(topicId)) {
        await this.send(topicId, "A session deletion is in progress. Please try again shortly.");
        return;
      }
      if (question) {
        await this.callbacks.submitAnswer(question, String(message.from.id), input);
        this.endPendingInteraction(topicId, `question:${question.questionId}`);
        for (const [widgetId, widget] of this.questionWidgets) {
          if (widget.request.id === question.questionId) {
            this.questionWidgets.delete(widgetId);
          }
        }
        try {
          await this.send(topicId, "Answer sent. The agent is continuing.", message.reply_to_message?.message_id);
        } catch (error) {
          logger.error({ err: error, topicId, questionId: question.questionId }, "Question accepted but confirmation failed");
        }
        return;
      }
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
        this.endPendingInteraction(topicId, `permission:${permission.permissionId}`);
        for (const [widgetId, request] of this.permissionWidgets) {
          if (request.id === permission.permissionId) this.permissionWidgets.delete(widgetId);
        }
        try {
          const confirmation = reply === "reject"
            ? "Permission denied."
            : reply === "always"
              ? "Permission granted for the persistent scope."
              : "Permission granted for this request.";
          const originalMessageId = message.reply_to_message?.message_id;
          const edited = originalMessageId
            ? await this.editPermissionMessage(topicId, originalMessageId, confirmation)
            : false;
          if (!edited) await this.send(topicId, confirmation, originalMessageId);
        } catch (error) {
          logger.error({ err: error, topicId, permissionId: permission.permissionId }, "Permission accepted but confirmation failed");
        }
        return;
      }
      const previous = this.promptQueues.get(topicId) ?? Promise.resolve();
      const operation = previous.catch(() => undefined).then(async () => {
        let attachment: { filename: string; content: Buffer } | undefined;
        if (file) {
          const content = await this.downloadFile(file);
          const filename = file.file_name ?? (message.document ? "attachment.bin" : message.photo ? "photo.jpg" : message.video ? "video.mp4"
            : message.animation ? "animation.mp4" : message.video_note ? "video-note.mp4"
              : message.sticker ? "sticker.webp" : "audio.ogg");
          attachment = { filename, content };
          if (audioFile && this.audioTranscriber) {
            const transcript = await this.audioTranscriber.transcribe(content, filename, audioFile.mime_type ?? "audio/ogg");
            input = [input, transcript].filter(Boolean).join("\n\n");
          }
        }
        const draftId = this.nextDraftId++;
        this.draftTargets.set(draftId, { topicId, instanceId: instance.id });
        await this.sendDraft(topicId, draftId, "");
        let draftTimer: ReturnType<typeof setTimeout> | undefined;
        let lastDraftText = "";
        let latestDraftText = "";
        let hasSentDraftUpdate = false;
        const updateDraft = async (text: string) => {
          const nextText = text.trim() || "";
          if (nextText === lastDraftText) return;
          lastDraftText = nextText;
          latestDraftText = nextText.slice(0, MAX_MESSAGE_LENGTH);
          if (!hasSentDraftUpdate) {
            hasSentDraftUpdate = true;
            await this.sendDraft(topicId, draftId, latestDraftText).catch(error => {
              logger.warn({ err: error, topicId, draftId }, "Telegram draft update failed");
            });
            return;
          }
          if (draftTimer) return;
          draftTimer = setTimeout(() => {
            draftTimer = undefined;
            void this.sendDraft(topicId, draftId, latestDraftText).catch(error => {
              logger.warn({ err: error, topicId, draftId }, "Telegram draft update failed");
            });
          }, 300);
        };
        try {
          const response = await this.onMessage(instance.id, input, { onText: updateDraft }, attachment);
          if (draftTimer) clearTimeout(draftTimer);
          if (response) {
            await this.sendDraft(topicId, draftId, response.slice(0, MAX_MESSAGE_LENGTH));
            await this.postMessage(topicId, response);
          }
        } catch (error) {
          if (error instanceof Error && error.name === "DraftGenerationStoppedError") return;
          throw error;
        } finally {
          this.draftTargets.delete(draftId);
        }
      });
      this.promptQueues.set(topicId, operation);
      try { await operation; }
      finally { if (this.promptQueues.get(topicId) === operation) this.promptQueues.delete(topicId); }
    } catch (error) {
      logger.error({ err: error, topicId, updateId: update.update_id }, "Telegram message handling failed");
      const explanation = error instanceof Error && error.message === "Telegram file exceeds the 20 MB download limit"
        ? "Telegram files cannot exceed 20 MB."
        : "I could not process that message. Please check the format and orchestrator logs.";
      await this.send(topicId, explanation);
    }
  }

  private getCachedModels(topicId: string, instanceId: string):
    Array<{ providerId: string; providerName: string; modelId: string; modelName: string }> | undefined {
    const cached = this.modelCache.get(topicId);
    if (!cached || cached.instanceId !== instanceId) return undefined;
    return cached.models;
  }

  private getCachedModelSearchQuery(topicId: string, instanceId: string): string | undefined {
    const cached = this.modelCache.get(topicId);
    if (!cached || cached.instanceId !== instanceId) return undefined;
    return cached.searchQuery;
  }

  private cacheModels(
    topicId: string,
    instanceId: string,
    models: Array<{ providerId: string; providerName: string; modelId: string; modelName: string }>,
    searchQuery?: string
  ): void {
    this.modelCache.set(topicId, {
      instanceId,
      models,
      searchQuery
    });
  }

  private formatModelPage(
    models: Array<{ providerId: string; providerName: string; modelId: string; modelName: string }>,
    page: number,
    searchQuery?: string
  ): { text: string; keyboard: Array<Array<{ text: string; callback_data: string }>> } {
    const normalizedQuery = searchQuery?.trim().toLowerCase();
    const visibleModels = normalizedQuery
      ? models.filter(model => [
          model.providerId,
          model.providerName,
          model.modelId,
          model.modelName
        ].some(value => value.toLowerCase().includes(normalizedQuery)))
      : models;
    const start = page * this.modelPageSize;
    const pageModels = visibleModels.slice(start, start + this.modelPageSize);
    const title = normalizedQuery
      ? `Models matching "${searchQuery?.trim()}" (page ${page + 1})`
      : `Available models (page ${page + 1})`;
    const text = pageModels.length
      ? `${title}:\n${pageModels.map(model =>
        `${model.providerId}/${model.modelId} - ${model.modelName}`).join("\n")}`
      : normalizedQuery
        ? `No models match "${searchQuery?.trim()}".`
        : "No models are available.";
    const keyboard = pageModels.map((model, index) => [{
      text: `Set ${model.modelName}`,
      callback_data: `ams:${page}:${index}`
    }]);
    if (start + pageModels.length < visibleModels.length) {
      keyboard.push([{ text: "Load next page", callback_data: `amodel:${page + 1}` }]);
    }
    return { text, keyboard };
  }

  private async handleCommand(topicId: string | undefined, text: string): Promise<void> {
    const [commandWithBot, ...args] = text.trim().split(/\s+/);
    const command = commandWithBot?.split("@")[0];
    if (command === "/start") {
      await this.showMainMenu(topicId);
    } else if (command === "/create" || command === "/cancel") {
      if (command === "/cancel") {
        this.creationWizard = undefined;
        await this.send(topicId, "Agent creation cancelled.");
        return;
      }
      await this.startCreationWizard();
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
    } else if (command === "/status") {
      const instance = topicId && this.registry.getByTopic(topicId);
      if (!instance) {
        await this.send(topicId, "Use this command in an agent topic.");
        return;
      }
      if (args.length !== 0) {
        await this.send(topicId, "Usage: /status");
        return;
      }
      const interaction = this.callbacks.isProcessingInteraction(instance.id) ? "in progress" : "none";
      await this.send(topicId, `Agent: ${instance.displayName}\nRuntime status: ${instance.status}\nOrchestrator interaction: ${interaction}`);
    } else if (command === "/model") {
      const instance = topicId && this.registry.getByTopic(topicId);
      if (!instance) {
        await this.send(topicId, "Use this command in an agent topic.");
        return;
      }
      if (args.length !== 0) {
        await this.send(topicId, "Usage: /model");
        return;
      }
      try {
        const model = await this.callbacks.getCurrentModel(instance.id);
        await this.send(topicId, model
          ? `Current model: ${model.providerId}/${model.modelId}${model.modelName ? ` - ${model.modelName}` : ""}`
          : "No model information is available for this agent.");
      } catch (error) {
        logger.error({ err: error, topicId, instanceId: instance.id }, "Get current model failed");
        await this.send(topicId, "Could not get the current model. Check the orchestrator logs.");
      }
    } else if (command === "/delete-session" || command === "/delete_session") {
      const instance = topicId && this.registry.getByTopic(topicId);
      if (!instance) {
        await this.send(topicId, "Use this command in an agent topic.");
        return;
      }
      const search = args.join(" ").trim();
      if (search.length > 100) {
        await this.send(topicId, "Search text is limited to 100 characters.");
        return;
      }
      try {
        const response = search
          ? await this.callbacks.listSessions(instance.id, 100, undefined, search)
          : await this.callbacks.listSessions(instance.id, 100);
        this.sessionCache.set(topicId, {
          instanceId: instance.id,
          sessions: response.data ?? response.items ?? response.sessions ?? [],
          nextCursor: response.cursor?.next,
          previousCursor: response.cursor?.previous,
          search: search || undefined,
          deleteWidgetId: randomBytes(8).toString("hex"),
          deletedIds: new Set()
        });
        await this.sendSessionPage(topicId, 0);
      } catch (error) {
        logger.error({ err: error, topicId, instanceId: instance.id, search }, "List OpenCode sessions for deletion failed");
        await this.send(topicId, "Could not list sessions for deletion. Check the orchestrator logs.");
      }
    } else if (command === "/search-session" || command === "/search_session") {
      const instance = topicId && this.registry.getByTopic(topicId);
      if (!instance) {
        await this.send(topicId, "Use this command in an agent topic.");
        return;
      }
      const search = args.join(" ").trim();
      if (!search) {
        await this.send(topicId, "Usage: /search-session QUERY");
        return;
      }
      if (search.length > 100) {
        await this.send(topicId, "Search text is limited to 100 characters.");
        return;
      }
      try {
        const response = await this.callbacks.listSessions(instance.id, 100, undefined, search);
        const sessions = response.data ?? response.items ?? response.sessions ?? [];
        this.sessionCache.set(topicId, {
          instanceId: instance.id,
          sessions,
          nextCursor: response.cursor?.next,
          previousCursor: response.cursor?.previous,
          search
        });
        await this.sendSessionPage(topicId, 0);
      } catch (error) {
        logger.error({ err: error, topicId, instanceId: instance.id, search }, "Search OpenCode sessions failed");
        await this.send(topicId, "Could not search sessions. Check the orchestrator logs.");
      }
    } else if (command === "/list-sessions" || command === "/list_sessions") {
      const instance = topicId && this.registry.getByTopic(topicId);
      if (!instance) {
        await this.send(topicId, "Use this command in an agent topic.");
        return;
      }
      if (args.length !== 0) {
        await this.send(topicId, "Usage: /list-sessions");
        return;
      }
      try {
        const response = await this.callbacks.listSessions(instance.id, 100);
        const sessions = response.data ?? response.items ?? response.sessions ?? [];
        this.sessionCache.set(topicId, {
          instanceId: instance.id,
          sessions,
          nextCursor: response.cursor?.next,
          previousCursor: response.cursor?.previous
        });
        await this.sendSessionPage(topicId, 0);
      } catch (error) {
        logger.error({ err: error, topicId, instanceId: instance.id }, "List OpenCode sessions failed");
        await this.send(topicId, "Could not list sessions. Check the orchestrator logs.");
      }
    } else if (command === "/new-session" || command === "/new_session") {
      const instance = topicId && this.registry.getByTopic(topicId);
      if (!instance) {
        await this.send(topicId, "Use this command in an agent topic.");
        return;
      }
      if (args.length !== 0) {
        await this.send(topicId, "Usage: /new-session");
        return;
      }
      if (topicId && this.isSessionSwitchBlocked(topicId)) {
        await this.send(topicId, "Session switching is unavailable while this agent has an active turn, queued message, or pending question/permission.");
        return;
      }
      this.newSessionWizard = { instanceId: instance.id, topicId };
      await this.sendWithKeyboard(
        topicId,
        "How should the current session be named before creating a new one? Send a name (1-100 characters), or skip.",
        [[{ text: "Skip", callback_data: "ans_skip" }]]
      );
    } else if (command === "/models") {
      const instance = topicId && this.registry.getByTopic(topicId);
      if (!instance) {
        await this.send(topicId, "Use this command in an agent topic.");
        return;
      }
      const searchQuery = args.join(" ").trim();
      if (args[0]?.toLowerCase() === "set") {
        const modelReference = args.slice(1).join("").trim();
        const separator = modelReference.indexOf("/");
        if (separator <= 0 || separator === modelReference.length - 1) {
          await this.send(topicId, "Usage: /models set <provider>/<model-id>");
          return;
        }
        try {
          await this.callbacks.setModel(instance.id, modelReference.slice(0, separator), modelReference.slice(separator + 1));
          await this.send(topicId, `Model set to ${modelReference}.`);
        } catch (error) {
          logger.error({ err: error, topicId, instanceId: instance.id, model: modelReference }, "Set model failed");
          await this.send(topicId, "Could not set the model. Check the orchestrator logs.");
        }
        return;
      }
      if (searchQuery.length > 100) {
        await this.send(topicId, "Model search is limited to 100 characters.");
        return;
      }
      const models = this.getCachedModels(topicId, instance.id)
        ?? await this.callbacks.listModels(instance.id);
      this.cacheModels(topicId, instance.id, models, searchQuery || undefined);
      const page = this.formatModelPage(models, 0, searchQuery || undefined);
      if (page.keyboard.length) {
        await this.sendWithKeyboard(topicId, page.text, page.keyboard);
      } else {
        await this.send(topicId, page.text);
      }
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
    } else if (command === "/reboot") {
      const instance = topicId && this.registry.getByTopic(topicId);
      if (!instance) {
        await this.send(topicId, "Use this command in an agent topic.");
        return;
      }
      if (args.length !== 0) {
        await this.send(topicId, "Usage: /reboot");
        return;
      }
      try {
        await this.callbacks.restartAgent(instance.id);
        await this.send(topicId, `${instance.displayName} rebooted.`);
      } catch (error) {
        logger.error({ err: error, topicId, instanceId: instance.id }, "Agent reboot failed");
        await this.send(topicId, "Could not reboot the agent. Check the orchestrator logs.");
      }
    } else {
      await this.send(topicId, "Unknown command.");
    }
  }

  private async showMainMenu(topicId: string | undefined): Promise<void> {
    await this.api("sendMessage", {
      chat_id: config.TELEGRAM_OWNER_USER_ID,
      ...(topicId ? { message_thread_id: Number(topicId) } : {}),
      text: "OpenCode Agent Manager\n\nChoose a command:",
      reply_markup: {
        inline_keyboard: [
          [{ text: "Create agent", callback_data: "menu_create" }],
          [{ text: "List identities", callback_data: "menu_identities" }],
          [{ text: "Provider OAuth", callback_data: "menu_oauth" }]
        ]
      }
    });
  }

  private async startCreationWizard(): Promise<void> {
    const identities = await this.catalog.list();
    if (identities.length === 0) {
      await this.send(undefined, "No valid identities are available. Add an identity in the catalog first.");
      this.creationWizard = undefined;
      return;
    }
    this.creationWizard = {
      step: "identity",
      identities: identities.map(identity => ({ id: identity.id, name: identity.name })).slice(0, 100)
    };
    await this.api("sendMessage", {
      chat_id: config.TELEGRAM_OWNER_USER_ID,
      text: "Create a new agent\n\nChoose an identity:",
      reply_markup: {
        inline_keyboard: this.creationWizard.identities.map((identity, index) => [{
          text: `${identity.name} (${identity.id})`.slice(0, 64),
          callback_data: `ac_identity:${index}`
        }])
      }
    });
  }

  private formatSessionTime(session: { createdAt?: string | number; time?: { created?: number } }): string {
    const timestamp = typeof session.createdAt === "number" ? session.createdAt
      : typeof session.createdAt === "string" ? Date.parse(session.createdAt)
      : session.time?.created;
    if (!timestamp || !Number.isFinite(timestamp)) return "date unavailable";
    const milliseconds = timestamp < 1_000_000_000_000 ? timestamp * 1000 : timestamp;
    return new Date(milliseconds).toISOString().replace("T", " ").replace(".000Z", " UTC");
  }

  private async sendSessionPage(topicId: string, page: number): Promise<void> {
    const instance = this.registry.getByTopic(topicId);
    const cached = this.sessionCache.get(topicId);
    if (!instance || !cached || cached.instanceId !== instance.id) {
      await this.send(topicId, "The session list expired. Run the command again.");
      return;
    }
    let start = page * this.sessionPageSize;

    while (start >= cached.sessions.length && cached.nextCursor) {
      try {
        const response = cached.search
          ? await this.callbacks.listSessions(instance.id, 100, cached.nextCursor, cached.search)
          : await this.callbacks.listSessions(instance.id, 100, cached.nextCursor);
        const sessions = response.data ?? response.items ?? response.sessions ?? [];
        const knownIds = new Set(cached.sessions.map(session => session.id));
        for (const session of sessions) {
          if (!knownIds.has(session.id)) {
            cached.sessions.push(session);
            knownIds.add(session.id);
          }
        }
        cached.nextCursor = response.cursor?.next;
        cached.previousCursor = response.cursor?.previous;
      } catch (error) {
        logger.error({
          err: error,
          topicId,
          instanceId: instance.id,
          cursor: cached.nextCursor,
          search: cached.search
        }, "Load next OpenCode session page failed");
        await this.send(topicId, "Could not load more sessions. Check the orchestrator logs.");
        return;
      }
    }

    start = page * this.sessionPageSize;
    const visible = cached.sessions.slice(start, start + this.sessionPageSize);
    if (visible.length === 0) {
      await this.send(topicId, cached.search
        ? `No sessions match "${cached.search}".`
        : "No sessions are available.");
      return;
    }
    const heading = cached.search
      ? `Sessions matching "${cached.search}" (newest first, page ${page + 1})`
      : `Sessions (newest first, page ${page + 1})`;
    const text = `${heading}:\n${visible.map((session, index) =>
      `${start + index + 1}. ${session.title?.trim() || "Untitled"}${cached.deletedIds?.has(session.id) ? " (deleted)" : ""}\n   ${session.id} — ${this.formatSessionTime(session)}`).join("\n")}`;
    const keyboard: Array<Array<{ text: string; callback_data: string }>> = visible.flatMap((session, index) =>
      cached.deletedIds?.has(session.id) ? [] : [[{
        text: `${cached.deleteWidgetId ? "Delete" : "Select"} ${session.title?.trim().slice(0, 30) || `session ${start + index + 1}`}`,
        callback_data: cached.deleteWidgetId
          ? `adelete_session:${cached.deleteWidgetId}:${page}:${index}`
          : `asession:${page}:${index}`
      }]]);
    if (start + visible.length < cached.sessions.length || cached.nextCursor) {
      keyboard.push([{ text: "Load next page", callback_data: cached.deleteWidgetId
        ? `adelete_page:${cached.deleteWidgetId}:${page + 1}` : `alist_sessions:${page + 1}` }]);
    }
    if (page > 0) {
      keyboard.push([{ text: "Previous page", callback_data: cached.deleteWidgetId
        ? `adelete_page:${cached.deleteWidgetId}:${page - 1}` : `alist_sessions:${page - 1}` }]);
    }
    if (keyboard.length) await this.sendWithKeyboard(topicId, text, keyboard);
    else await this.send(topicId, text);
  }

  private async handleSessionSelectCallback(callback: TelegramCallbackQuery, topicId: string): Promise<void> {
    const parts = callback.data?.split(":") ?? [];
    const page = Number(parts[1]);
    const index = Number(parts[2]);
    if (!Number.isSafeInteger(page) || page < 0 || !Number.isSafeInteger(index) || index < 0) {
      await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "Invalid session selection.", show_alert: true });
      return;
    }
    const instance = this.registry.getByTopic(topicId);
    const cached = this.sessionCache.get(topicId);
    if (!instance || !cached || cached.instanceId !== instance.id || cached.deleteWidgetId) {
      await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "The session list expired. Run /list-sessions or /search-session again.", show_alert: true });
      return;
    }
    const session = cached.sessions[page * this.sessionPageSize + index];
    if (!session) {
      await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "The selected session is no longer available.", show_alert: true });
      return;
    }
    if (this.isSessionSwitchBlocked(topicId)) {
      await this.rejectSessionSwitch(callback, topicId);
      return;
    }
    await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "Selecting session..." });
    try {
      const selected = await this.callbacks.selectSession(instance.id, session.id);
      await this.send(topicId, `Session selected: ${selected.title?.trim() || "Untitled"} — ${selected.id}`);
    } catch (error) {
      logger.error({ err: error, topicId, instanceId: instance.id, sessionId: session.id }, "Select OpenCode session failed");
      await this.send(topicId, "Could not select that session. Check the orchestrator logs.");
    }
  }

  private async handleDeleteSessionCallback(callback: TelegramCallbackQuery, topicId: string): Promise<void> {
    const match = /^adelete_session:([a-f0-9]{16}):(\d+):(\d+)$/.exec(callback.data ?? "");
    const cached = this.sessionCache.get(topicId);
    const instance = this.registry.getByTopic(topicId);
    const widgetId = match?.[1];
    const page = Number(match?.[2]);
    const index = Number(match?.[3]);
    if (!match || !Number.isSafeInteger(page) ||
        !Number.isSafeInteger(index) || index >= this.sessionPageSize ||
        !cached || cached.deleteWidgetId !== widgetId || !instance || cached.instanceId !== instance.id) {
      await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "This session list expired. Run /delete_session again.", show_alert: true });
      return;
    }
    const session = cached.sessions[page * this.sessionPageSize + index];
    if (!session || cached.deletedIds?.has(session.id)) {
      await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "This session is no longer available.", show_alert: true });
      return;
    }
    if (this.isSessionSwitchBlocked(topicId) || this.callbacks.isProcessingInteraction(instance.id)) {
      await this.rejectSessionSwitch(callback, topicId);
      return;
    }
    this.deletingSessions.add(topicId);
    try {
      await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "Deleting session..." });
      const replacement = await this.callbacks.deleteSession(instance.id, session.id);
      cached.deletedIds?.add(session.id);
      try {
        await this.send(topicId, `Session deleted: ${session.title?.trim() || "Untitled"} — ${session.id}${replacement ? `\nNew session created and selected: ${replacement.id}` : ""}`);
      } catch (error) {
        logger.error({ err: error, topicId, instanceId: instance.id, sessionId: session.id }, "Session deleted but confirmation failed");
      }
    } catch (error) {
      logger.error({ err: error, topicId, instanceId: instance.id, sessionId: session.id }, "Delete OpenCode session failed");
      await this.send(topicId, "Could not delete that session. If it was active, a replacement may already have been selected. Check the orchestrator logs.");
    } finally {
      this.deletingSessions.delete(topicId);
    }
  }

  private async handleDeleteSessionPageCallback(callback: TelegramCallbackQuery, topicId: string): Promise<void> {
    const match = /^adelete_page:([a-f0-9]{16}):(\d+)$/.exec(callback.data ?? "");
    const cached = this.sessionCache.get(topicId);
    const instance = this.registry.getByTopic(topicId);
    const widgetId = match?.[1];
    const page = Number(match?.[2]);
    if (!match || !Number.isSafeInteger(page) ||
        !cached || cached.deleteWidgetId !== widgetId || !instance || cached.instanceId !== instance.id) {
      await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "This session list expired. Run /delete_session again.", show_alert: true });
      return;
    }
    await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "Loading sessions..." });
    await this.sendSessionPage(topicId, page);
  }

  private async handleSessionPageCallback(callback: TelegramCallbackQuery, topicId: string): Promise<void> {
    const page = Number(callback.data?.slice("alist_sessions:".length));
    if (!Number.isSafeInteger(page) || page < 0) {
      await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "Invalid sessions page.", show_alert: true });
      return;
    }
    await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "Loading sessions..." });
    await this.sendSessionPage(topicId, page);
  }

  private async finishNewSessionName(topicId: string, text: string): Promise<void> {
    const wizard = this.newSessionWizard;
    if (!wizard || wizard.topicId !== topicId) return;
    const title = text.trim();
    if (!title) {
      await this.send(topicId, "Enter a session name of 1-100 characters, or use Skip.");
      return;
    }
    if (title.length > 100) {
      await this.send(topicId, "Session names are limited to 100 characters.");
      return;
    }
    await this.completeNewSession(wizard.instanceId, topicId, title);
  }

  private async completeNewSession(instanceId: string, topicId: string, oldSessionTitle?: string): Promise<void> {
    if (this.isSessionSwitchBlocked(topicId)) {
      await this.send(topicId, "Session switching is unavailable while this agent has an active turn, queued message, or pending question/permission.");
      return;
    }
    this.newSessionWizard = undefined;
    try {
      const session = await this.callbacks.createNewSession(instanceId, oldSessionTitle);
      await this.send(topicId, `New session created and selected: ${session.id}${session.title ? ` - ${session.title}` : ""}${oldSessionTitle ? `\nPrevious session renamed: ${oldSessionTitle}` : ""}`);
    } catch (error) {
      logger.error({ err: error, topicId, instanceId }, "Create new OpenCode session failed");
      await this.send(topicId, "Could not create a new session. Check the orchestrator logs.");
    }
  }

  private async finishWizardName(text: string): Promise<void> {
    const wizard = this.creationWizard;
    if (!wizard?.identityId) return;
    const displayName = text.trim();
    if (!displayName || displayName.length > 60) {
      await this.send(undefined, "Enter an agent name of 1-60 characters, or /cancel to stop.");
      return;
    }
    wizard.displayName = displayName;
    wizard.step = "confirm";
    const identity = wizard.identities.find(candidate => candidate.id === wizard.identityId);
    await this.api("sendMessage", {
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

    private async handleQuestionOptionCallback(callback: TelegramCallbackQuery, topicId: string): Promise<void> {
      const parts = callback.data?.split(":") ?? [];
      const widgetId = Number(parts[1]);
      const questionIndex = Number(parts[2]);
      const optionIndex = Number(parts[3]);
      const widget = this.questionWidgets.get(widgetId);
      if (!widget || !Number.isSafeInteger(questionIndex) || !Number.isSafeInteger(optionIndex)) {
        await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "This question expired.", show_alert: true });
        return;
      }
      const question = widget.request.questions[questionIndex];
      const option = question?.options[optionIndex];
      if (!option) {
        await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "The selected option is no longer available.", show_alert: true });
        return;
      }
      const messageId = callback.message?.message_id;
      if (!messageId) {
        await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "The question message is unavailable.", show_alert: true });
        return;
      }
      const pending = this.callbacks.getPendingByThread(topicId, String(messageId));
      if (!pending) {
        await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "This question is no longer pending.", show_alert: true });
        return;
      }
      const selections = widget.selections[questionIndex] ?? [];
      if (question.multiple) {
        const selectedIndex = selections.indexOf(option.label);
        if (selectedIndex >= 0) selections.splice(selectedIndex, 1);
        else selections.push(option.label);
        widget.selections[questionIndex] = selections;
        await this.api("answerCallbackQuery", {
          callback_query_id: callback.id,
          text: selections.length ? `Selected: ${selections.join("; ")}` : "Selection cleared"
        });
        return;
      }
      widget.selections[questionIndex] = [option.label];
      const canSubmitDirect = widget.request.questions.length === 1 && !question.multiple;
      if (!canSubmitDirect) {
        await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: `Selected: ${option.label}` });
        return;
      }
      await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "Submitting answer..." });
      try {
        await this.callbacks.submitAnswer(pending, String(callback.from.id), option.label);
        this.endPendingInteraction(topicId, `question:${pending.questionId}`);
        this.questionWidgets.delete(widgetId);
        await this.send(topicId, "Answer sent. The agent is continuing.", messageId);
      } catch (error) {
        logger.error({ err: error, topicId, questionId: pending.questionId }, "Telegram inline question reply failed");
        await this.send(topicId, "I could not submit that answer. The question remains pending.");
      }
    }

    private async handleQuestionCustomCallback(callback: TelegramCallbackQuery, topicId: string): Promise<void> {
      const parts = callback.data?.split(":") ?? [];
      const widgetId = Number(parts[1]);
      const questionIndex = Number(parts[2]);
      const widget = this.questionWidgets.get(widgetId);
      if (!widget || !Number.isSafeInteger(questionIndex) || !widget.request.questions[questionIndex]?.custom) {
        await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "This question expired.", show_alert: true });
        return;
      }
      const messageId = callback.message?.message_id;
      if (!messageId) return;
      await this.api("answerCallbackQuery", { callback_query_id: callback.id });
      await this.send(topicId, "Reply to this message with your custom answer.", messageId);
    }

    private async handleQuestionDoneCallback(callback: TelegramCallbackQuery, topicId: string): Promise<void> {
      const widgetId = Number(callback.data?.slice("adone:".length));
      const widget = this.questionWidgets.get(widgetId);
      if (!widget) {
        await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "This question expired.", show_alert: true });
        return;
      }
      const incomplete = widget.request.questions.findIndex((question, index) =>
        !question.custom && (widget.selections[index]?.length ?? 0) === 0
      );
      if (incomplete >= 0) {
        await this.api("answerCallbackQuery", {
          callback_query_id: callback.id,
          text: `Choose an answer for question ${incomplete + 1}.`,
          show_alert: true
        });
        return;
      }
      const messageId = callback.message?.message_id;
      if (!messageId) return;
      const pending = this.callbacks.getPendingByThread(topicId, String(messageId));
      if (!pending) {
        await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "This question is no longer pending.", show_alert: true });
        return;
      }
      const answers = widget.selections.map((selections, index) =>
        selections.length ? selections.join("; ") : "custom"
      );
      await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "Submitting answers..." });
      try {
        await this.callbacks.submitAnswer(pending, String(callback.from.id), answers.join("\n"));
        this.endPendingInteraction(topicId, `question:${pending.questionId}`);
        this.questionWidgets.delete(widgetId);
        await this.send(topicId, "Answers sent. The agent is continuing.", messageId);
      } catch (error) {
        logger.error({ err: error, topicId, questionId: pending.questionId }, "Telegram inline multi-question reply failed");
        await this.send(topicId, "I could not submit those answers. The question remains pending.");
      }
    }

    private async handlePermissionCallback(callback: TelegramCallbackQuery, topicId: string): Promise<void> {
      const parts = callback.data?.split(":") ?? [];
      const widgetId = Number(parts[1]);
      const decision = parts[2];
      const request = this.permissionWidgets.get(widgetId);
      if (!request) {
        await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "This permission request expired.", show_alert: true });
        return;
      }
      const reply: OpenCodePermissionReply | undefined =
        decision === "once" ? "once"
        : decision === "reject" ? "reject"
        : decision === "always" && request.always.length > 0 ? "always"
        : undefined;
      if (!reply) {
        await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "Invalid permission choice.", show_alert: true });
        return;
      }
      const messageId = callback.message?.message_id;
      if (!messageId) return;
      const pending = this.callbacks.getPendingPermissionByThread(topicId, String(messageId));
      if (!pending) {
        await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "This permission request is no longer pending.", show_alert: true });
        return;
      }
      await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "Submitting decision..." });
      try {
        await this.callbacks.submitPermissionReply(pending, String(callback.from.id), reply);
        this.endPendingInteraction(topicId, `permission:${pending.permissionId}`);
        this.permissionWidgets.delete(widgetId);
        const confirmation = reply === "reject"
          ? "Permission denied."
          : reply === "always"
            ? "Permission granted for the persistent scope."
            : "Permission granted for this request.";
        const edited = await this.editPermissionMessage(topicId, messageId, confirmation);
        if (!edited) {
          await this.send(topicId, confirmation, messageId);
        }
      } catch (error) {
        logger.error({ err: error, topicId, permissionId: pending.permissionId }, "Telegram inline permission reply failed");
        await this.send(topicId, "I could not submit that permission decision. The request remains pending.");
      }
    }
  private async handleModelSetCallback(callback: TelegramCallbackQuery, topicId: string): Promise<void> {
    const parts = callback.data?.split(":") ?? [];
    const page = Number(parts[1]);
    const localIndex = Number(parts[2]);
    if (!Number.isSafeInteger(page) || page < 0 || !Number.isSafeInteger(localIndex) || localIndex < 0) {
      await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "Invalid model selection.", show_alert: true });
      return;
    }
    const instance = this.registry.getByTopic(topicId);
    if (!instance) {
      await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "This agent topic is no longer available.", show_alert: true });
      return;
    }
    const models = this.getCachedModels(topicId, instance.id);
    if (!models) {
      await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "The model list expired. Run /models again.", show_alert: true });
      return;
    }
    const searchQuery = this.getCachedModelSearchQuery(topicId, instance.id);
    const normalizedQuery = searchQuery?.trim().toLowerCase();
    const visibleModels = normalizedQuery
      ? models.filter(model => [
          model.providerId, model.providerName, model.modelId, model.modelName
        ].some(value => value.toLowerCase().includes(normalizedQuery)))
      : models;
    const model = visibleModels[page * this.modelPageSize + localIndex];
    if (!model) {
      await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "The selected model is no longer available.", show_alert: true });
      return;
    }
    await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "Setting model..." });
    try {
      await this.callbacks.setModel(instance.id, model.providerId, model.modelId);
      await this.send(topicId, `Model set to ${model.providerId}/${model.modelId} - ${model.modelName}.`);
    } catch (error) {
      logger.error({ err: error, topicId, instanceId: instance.id, model: model.modelId }, "Inline set model failed");
      await this.send(topicId, "Could not set the model. Check the orchestrator logs.");
    }
  }

  private async handleModelsPageCallback(callback: TelegramCallbackQuery, topicId: string): Promise<void> {
    const page = Number(callback.data?.slice("amodel:".length));
    if (!Number.isSafeInteger(page) || page < 1) {
      await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "Invalid models page.", show_alert: true });
      return;
    }
    const instance = this.registry.getByTopic(topicId);
    if (!instance) {
      await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "This agent topic is no longer available.", show_alert: true });
      return;
    }
    await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "Loading models..." });
    const cached = this.getCachedModels(topicId, instance.id);
    const models = cached ?? await this.callbacks.listModels(instance.id);
    const searchQuery = this.getCachedModelSearchQuery(topicId, instance.id);
    if (!cached) {
      this.cacheModels(topicId, instance.id, models, searchQuery);
    }
    const result = this.formatModelPage(models, page, searchQuery);
    if (result.keyboard.length) {
      await this.sendWithKeyboard(topicId, result.text, result.keyboard);
    } else {
      await this.send(topicId, result.text);
    }
  }

  private async handleCallbackQuery(callback: TelegramCallbackQuery): Promise<void> {
    if (String(callback.from.id) !== config.TELEGRAM_OWNER_USER_ID
      || callback.message?.chat.id !== Number(config.TELEGRAM_OWNER_USER_ID)) {
      await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "Not authorized.", show_alert: true });
      return;
    }
    const data = callback.data;
    const topicId = callback.message?.message_thread_id === undefined
      ? undefined
      : String(callback.message.message_thread_id);
    if (topicId && data === "ans_skip") {
      const wizard = this.newSessionWizard;
      if (!wizard || wizard.topicId !== topicId) {
        await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "This request expired.", show_alert: true });
        return;
      }
      if (this.isSessionSwitchBlocked(topicId)) {
        await this.rejectSessionSwitch(callback, topicId);
        return;
      }
      await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "Skipping session name..." });
      await this.completeNewSession(wizard.instanceId, topicId);
      return;
    }
    if (topicId && data?.startsWith("asession:")) {
      await this.handleSessionSelectCallback(callback, topicId);
      return;
    }
    if (topicId && data?.startsWith("adelete_session:")) {
      await this.handleDeleteSessionCallback(callback, topicId);
      return;
    }
    if (topicId && data?.startsWith("adelete_page:")) {
      await this.handleDeleteSessionPageCallback(callback, topicId);
      return;
    }
    if (topicId && data?.startsWith("alist_sessions:")) {
      await this.handleSessionPageCallback(callback, topicId);
      return;
    }
    if (topicId && data?.startsWith("ams:")) {
      await this.handleModelSetCallback(callback, topicId);
      return;
    }
    if (topicId && data?.startsWith("amodel:")) {
      await this.handleModelsPageCallback(callback, topicId);
      return;
    }
    if (topicId && data?.startsWith("aq:")) {
      await this.handleQuestionOptionCallback(callback, topicId);
      return;
    }
    if (topicId && data?.startsWith("acustom:")) {
      await this.handleQuestionCustomCallback(callback, topicId);
      return;
    }
    if (topicId && data?.startsWith("adone:")) {
      await this.handleQuestionDoneCallback(callback, topicId);
      return;
    }
    if (topicId && data?.startsWith("ap:")) {
      await this.handlePermissionCallback(callback, topicId);
      return;
    }
    if (data === "menu_create") {
      await this.api("answerCallbackQuery", { callback_query_id: callback.id });
      await this.startCreationWizard();
      return;
    }
    if (data === "menu_identities") {
      await this.api("answerCallbackQuery", { callback_query_id: callback.id });
      const identities = await this.catalog.list();
      await this.send(undefined, identities.length
        ? `Available identities:\n${identities.map(identity => `${identity.id} - ${identity.name} (v${identity.version})`).join("\n")}`
        : "No valid identities are available.");
      return;
    }
    if (data === "menu_oauth") {
      await this.api("answerCallbackQuery", { callback_query_id: callback.id });
      const topicId = callback.message?.message_thread_id === undefined
        ? undefined
        : String(callback.message.message_thread_id);
      const instance = topicId ? this.registry.getByTopic(topicId) : undefined;
      if (!instance) {
        await this.send(topicId, "Open an agent topic, then use Provider OAuth.");
        return;
      }
      const result = await this.callbacks.listProviderAuth(instance.id);
      await this.send(topicId, result.providers.length
        ? result.providers.map(provider =>
          `${provider.id} - ${provider.name}${result.connected.includes(provider.id) ? " (connected)" : ""}${result.oauthProviders.includes(provider.id) ? " (OAuth)" : ""}`).join("\n")
        : "No providers are available.");
      return;
    }
    if (data?.startsWith("ac_identity:")) {
      const index = Number(data.slice("ac_identity:".length));
      const wizard = this.creationWizard;
      const identity = wizard?.identities[index];
      if (!identity) {
        await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "The identity selection expired.", show_alert: true });
        return;
      }
      this.creationWizard = {
        step: "name",
        identities: wizard.identities,
        identityId: identity.id
      };
      await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: `Selected ${identity.name}` });
      await this.send(undefined, `Enter the name for the new ${identity.name} agent. Example: Alex\n\nSend /cancel to stop.`);
      return;
    }
    if (data === "ac_cancel") {
      this.creationWizard = undefined;
      await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "Cancelled" });
      await this.send(undefined, "Agent creation cancelled.");
      return;
    }
    if (data === "ac_confirm") {
      const wizard = this.creationWizard;
      if (wizard?.step !== "confirm" || !wizard.identityId || !wizard.displayName) {
        await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "The creation request expired.", show_alert: true });
        return;
      }
      await this.api("answerCallbackQuery", { callback_query_id: callback.id, text: "Creating agent..." });
      await this.send(undefined, `Creating ${wizard.displayName}...`);
      try {
        const instance = await this.createAgent(wizard.identityId, wizard.displayName);
        this.creationWizard = undefined;
        await this.send(undefined, `Created ${instance.displayName} (${instance.identityId}@${instance.identityVersion}).`);
      } catch (error) {
        logger.error({ err: error, identityId: wizard.identityId, displayName: wizard.displayName }, "Telegram guided agent creation failed");
        await this.send(undefined, "Could not create the agent. Check the identity and orchestrator logs.");
      }
      return;
    }
    await this.api("answerCallbackQuery", { callback_query_id: callback.id });
  }
}

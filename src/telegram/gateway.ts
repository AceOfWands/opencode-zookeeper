import { config, telegramConfigured } from "../config.js";
import { db } from "../db.js";
import { logger } from "../logger.js";
import type { AgentRegistry } from "../agents/registry.js";
import type { AgentInstance } from "../types.js";
import type { IdentityCatalog } from "../identity/catalog.js";
import type {
  OpenCodePermissionReply, OpenCodePermissionRequest, OpenCodeQuestionRequest
} from "../opencode/client.js";
import { OpenCodeInteractionError } from "../opencode/client.js";
import { AudioTranscriber } from "./audio-transcriber.js";
import {
  escapeHtml,
  renderTelegramHtml,
  splitTelegramHtml,
  splitTelegramText,
  TELEGRAM_MESSAGE_MAX_LENGTH
} from "./markdown.js";
import {
  findTelegramCommand, formatTelegramHelp, getTelegramCommandDescriptions, getTelegramMenuCategories
} from "./commands/registry.js";
import { handleMenuCallback } from "./commands/menu.js";
import { handleModelSetCallback, handleModelsPageCallback } from "./commands/models.js";
import {
  handleDeleteSessionCallback, handleDeleteSessionPageCallback,
  handleSessionPageCallback, handleSessionSelectCallback
} from "./commands/sessions.js";
import { handleOAuthCallback, handleOAuthCodeRequest, handleProviderPageCallback } from "./commands/oauth.js";
import type { InteractionCallbacks, TelegramCommandContext, TelegramCommandInput } from "./commands/context.js";
import { createTelegramCallbackRouter } from "./callbacks/register.js";
import type { CallbackRouter } from "./callbacks/router.js";
import { CreationWizard } from "./state/creation-wizard.js";
import { NewSessionWizard } from "./state/new-session-wizard.js";
import { RenameSessionWizard } from "./state/rename-session-wizard.js";
import { SessionGuard } from "./state/session-guard.js";
import { ModelBrowser } from "./state/model-browser.js";
import { SessionBrowser } from "./state/session-browser.js";
import { ProviderBrowser } from "./state/provider-browser.js";
import { OAuthCodeRequestStore } from "./state/oauth-code-request.js";
import type { InlineKeyboard } from "./ui/keyboard.js";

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
  private readonly sessionGuard = new SessionGuard();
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
  private readonly modelBrowser = new ModelBrowser();
  private readonly sessionBrowser = new SessionBrowser();
  private readonly providerBrowser = new ProviderBrowser();
  private readonly oauthCodeRequests = new OAuthCodeRequestStore();
  private readonly callbackRouter: CallbackRouter<[TelegramCallbackQuery, string]>;
  private readonly commandContext: TelegramCommandContext;
  private readonly newSessionWizard: NewSessionWizard;
  private readonly renameSessionWizard: RenameSessionWizard;
  private readonly creationWizard: CreationWizard;

  constructor(
    private readonly registry: AgentRegistry,
    private readonly catalog: IdentityCatalog,
    private readonly onMessage: (
      instanceId: string,
      text: string,
      draft?: { onText: (text: string, kind?: "reasoning") => void | Promise<void> },
      attachment?: { filename: string; content: Buffer }
    ) => Promise<string | void>,
    private readonly createAgent: (identityId: string, displayName: string) => Promise<AgentInstance>,
    private readonly callbacks: InteractionCallbacks,
    private readonly onDraftStopped?: (instanceId: string) => Promise<void>
  ) {
    const transport = {
      send: async (topicId: string | undefined, text: string, replyTo?: number) => { await this.send(topicId, text, replyTo); },
      sendWithKeyboard: (topicId: string, text: string, keyboard: InlineKeyboard, replyTo?: number) =>
        this.sendWithKeyboard(topicId, text, keyboard, replyTo),
      api: <T>(method: string, payload: object) => this.api<T>(method, payload)
    };
    this.creationWizard = new CreationWizard({
      ...transport,
      catalog: this.catalog,
      createAgent: (identityId, displayName) => this.createAgent(identityId, displayName)
    });
    this.newSessionWizard = new NewSessionWizard({
      ...transport,
      callbacks: this.callbacks,
      sessionGuard: this.sessionGuard
    });
    this.renameSessionWizard = new RenameSessionWizard({
      ...transport,
      callbacks: this.callbacks,
      sessionGuard: this.sessionGuard
    });
    this.commandContext = {
      ...transport,
      requireAgent: async topicId => {
        const instance = topicId ? this.registry.getByTopic(topicId) : undefined;
        if (!instance) await this.send(topicId, "Use this command in an agent topic.");
        return instance;
      },
      registry: this.registry,
      catalog: this.catalog,
      callbacks: this.callbacks,
      createAgent: (identityId, displayName) => this.createAgent(identityId, displayName),
      creationWizard: this.creationWizard,
      newSessionWizard: this.newSessionWizard,
      renameSessionWizard: this.renameSessionWizard,
      sessionGuard: this.sessionGuard,
      modelBrowser: this.modelBrowser,
      sessionBrowser: this.sessionBrowser,
      providerBrowser: this.providerBrowser,
      oauthCodeRequests: this.oauthCodeRequests,
      getMenuCategories: getTelegramMenuCategories,
      formatHelp: formatTelegramHelp
    };
    if (config.TRANSCRIPTION_API_KEY && config.TRANSCRIPTION_API_BASE_URL) {
      this.audioTranscriber = new AudioTranscriber(config.TRANSCRIPTION_API_BASE_URL, config.TRANSCRIPTION_API_KEY, config.TRANSCRIPTION_MODEL);
    }
    this.callbackRouter = createTelegramCallbackRouter({
      sessionSelect: (callback, topicId) => handleSessionSelectCallback(this.commandContext, callback, topicId),
      sessionDelete: (callback, topicId) => handleDeleteSessionCallback(this.commandContext, callback, topicId),
      sessionDeletePage: (callback, topicId) => handleDeleteSessionPageCallback(this.commandContext, callback, topicId),
      sessionPage: (callback, topicId) => handleSessionPageCallback(this.commandContext, callback, topicId),
      modelSet: (callback, topicId) => handleModelSetCallback(this.commandContext, callback, topicId),
      modelPage: (callback, topicId) => handleModelsPageCallback(this.commandContext, callback, topicId),
      questionOption: (callback, topicId) => this.handleQuestionOptionCallback(callback, topicId),
      questionCustom: (callback, topicId) => this.handleQuestionCustomCallback(callback, topicId),
      questionDone: (callback, topicId) => this.handleQuestionDoneCallback(callback, topicId),
      permission: (callback, topicId) => this.handlePermissionCallback(callback, topicId),
      providerPage: (callback, topicId) => handleProviderPageCallback(this.commandContext, callback, topicId),
      oauthCallback: (callback, topicId) => handleOAuthCallback(this.commandContext, callback, topicId),
      oauthCodeRequest: (callback, topicId) => handleOAuthCodeRequest(this.commandContext, callback, topicId)
    });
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
      commands: getTelegramCommandDescriptions()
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
    text: string,
    htmlText?: string
  ): Promise<void> {
    const queueKey = `${config.TELEGRAM_OWNER_USER_ID}:${topicId}`;
    const previous = this.draftQueues.get(queueKey) ?? Promise.resolve();
    const operation = previous.catch(() => undefined).then(async () => {
      const minimumIntervalMs = 1000;
      const elapsed = Date.now() - (this.lastDraftSentAt.get(queueKey) ?? 0);
      if (elapsed < minimumIntervalMs) {
        await new Promise(resolve => setTimeout(resolve, minimumIntervalMs - elapsed));
      }

      const basePayload = {
        chat_id: config.TELEGRAM_OWNER_USER_ID,
        message_thread_id: Number(topicId),
        draft_id: draftId,
        can_stop: true,
        keep_on_stop: true
      };
      const send = async (payload: object): Promise<void> => {
        try {
          await this.api("sendMessageDraft", payload);
        } catch (error) {
          const retryAfterMatch = error instanceof Error
            ? /retry after (\d+)/i.exec(error.message)
            : null;
          if (!retryAfterMatch) throw error;
          const retryAfterMs = (Number(retryAfterMatch[1]) + 1) * 1000;
          await new Promise(resolve => setTimeout(resolve, retryAfterMs));
          try {
            await this.api("sendMessageDraft", payload);
          } catch (retryError) {
            if (retryError instanceof Error
              && /Too Many Requests: retry after \d+/i.test(retryError.message)) return;
            throw retryError;
          }
        }
      };
      if (htmlText && config.TELEGRAM_MESSAGE_FORMAT_MODE === "markdown") {
        try {
          await send({ ...basePayload, text: htmlText, parse_mode: "HTML" });
        } catch (error) {
          if (!isTelegramMarkupParseError(error)) throw error;
          logger.warn({ err: error, topicId, draftId }, "Telegram draft markup failed; retrying as plain text");
          await send({ ...basePayload, text });
        }
      } else {
        await send({ ...basePayload, text });
      }
      this.lastDraftSentAt.set(queueKey, Date.now());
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
    keyboard: InlineKeyboard,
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

  async postPinnedMessage(topicId: string, text: string): Promise<number> {
    const messageId = await this.send(topicId, text);
    await this.api("pinChatMessage", {
      chat_id: config.TELEGRAM_OWNER_USER_ID,
      message_id: messageId,
      disable_notification: true
    });
    return messageId;
  }

  async editPinnedMessage(topicId: string, messageId: number, text: string): Promise<boolean> {
    try {
      await this.api("editMessageText", {
        chat_id: config.TELEGRAM_OWNER_USER_ID,
        message_thread_id: Number(topicId),
        message_id: messageId,
        text
      });
      return true;
    } catch (error) {
      logger.warn({ err: error, topicId, messageId }, "Telegram pinned context message edit failed");
      return false;
    }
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
    const pendingId = `question:${request.id}`;
    this.sessionGuard.beginInteraction(topicId, pendingId);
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
      this.sessionGuard.endInteraction(topicId, pendingId);
      throw error;
    }
  }

  async postPermission(topicId: string, displayName: string, request: OpenCodePermissionRequest): Promise<string> {
    const pendingId = `permission:${request.id}`;
    this.sessionGuard.beginInteraction(topicId, pendingId);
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
    const widgetId = this.nextInlineWidgetId++;
    this.permissionWidgets.set(widgetId, request);
    const choices: Array<{ text: string; callback_data: string }> = [
      { text: "Allow once", callback_data: `ap:${widgetId}:once` },
      { text: "Deny", callback_data: `ap:${widgetId}:reject` }
    ];
    if (request.always.length > 0) {
      choices.push({ text: "Always allow", callback_data: `ap:${widgetId}:always` });
    }
    if (text.length > MAX_MESSAGE_LENGTH) {
      await this.send(topicId, text);
      const messageId = await this.sendWithKeyboard(
        topicId,
        "Choose an action below" + (request.always.length
          ? " or reply with **allow once**, **deny**, or **always allow**."
          : " or reply with **allow once** or **deny**."),
        [choices]
      );
      return String(messageId);
    }
    const messageId = await this.sendWithKeyboard(
      topicId,
      text,
      [choices],
    );
    return String(messageId);
    } catch (error) {
      this.sessionGuard.endInteraction(topicId, pendingId);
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
      if (topicId) {
        const pendingProvider = this.oauthCodeRequests.get(topicId);
        if (pendingProvider && !file) {
          const code = text.trim();
          if (!code) {
            await this.send(topicId, `Reply with the OAuth code for '${pendingProvider}'.`);
            return;
          }
          const instance = this.registry.getByTopic(topicId);
          if (!instance) {
            this.oauthCodeRequests.consume(topicId);
            await this.send(topicId, "This agent topic is no longer available.");
            return;
          }
          try {
            await this.callbacks.completeProviderOAuth(instance.id, pendingProvider, code);
            this.oauthCodeRequests.consume(topicId);
            await this.send(topicId, "Provider OAuth completed.");
          } catch (error) {
            logger.error(
              { err: error, topicId, instanceId: instance.id, providerId: pendingProvider },
              "OAuth code callback failed"
            );
            await this.send(
              topicId,
              `Could not complete OAuth for '${pendingProvider}'. Check the code and reply with it again.`
            );
          }
          return;
        }
      }
      if (!file && text.startsWith("/")) {
        await this.handleCommand(topicId, text);
        return;
      }
      if (!topicId && this.creationWizard.isNaming()) {
        await this.creationWizard.finishName(text);
        return;
      }
      if (topicId && this.newSessionWizard.hasTopic(topicId)) {
        await this.newSessionWizard.finish(topicId, text);
        return;
      }
      if (topicId && this.renameSessionWizard.hasTopic(topicId)) {
        await this.renameSessionWizard.finish(topicId, text);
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
      if (this.sessionGuard.isDeleting(topicId)) {
        await this.send(topicId, "A session deletion is in progress. Please try again shortly.");
        return;
      }
      if (question) {
        await this.callbacks.submitAnswer(question, String(message.from.id), input);
        this.sessionGuard.endInteraction(topicId, `question:${question.questionId}`);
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
        this.sessionGuard.endInteraction(topicId, `permission:${permission.permissionId}`);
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
      await this.sessionGuard.enqueuePrompt(topicId, async () => {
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
        let latestDraft: { text: string; htmlText?: string } = { text: "" };
        let hasSentDraftUpdate = false;
        const updateDraft = async (text: string, kind?: "reasoning") => {
          let nextText = text.trim();
          let htmlText: string | undefined;
          if (kind === "reasoning" && nextText) {
            const recentLines = nextText.split(/\r\n?|\n/).slice(-15).join("\n").slice(-3500).trimStart();
            const quotedLines = recentLines.split("\n").map(line => `> ${line}`).join("\n");
            nextText = `Let me think\n${quotedLines}`;
            htmlText = `Let me think\n<blockquote>${escapeHtml(recentLines)}</blockquote>`;
          }
          if (nextText === lastDraftText) return;
          lastDraftText = nextText;
          latestDraft = {
            text: nextText.slice(0, MAX_MESSAGE_LENGTH),
            ...(htmlText ? { htmlText } : {})
          };
          if (!hasSentDraftUpdate) {
            hasSentDraftUpdate = true;
            await this.sendDraft(topicId, draftId, latestDraft.text, latestDraft.htmlText).catch(error => {
              logger.warn({ err: error, topicId, draftId }, "Telegram draft update failed");
            });
            return;
          }
          if (draftTimer) return;
          draftTimer = setTimeout(() => {
            draftTimer = undefined;
            void this.sendDraft(topicId, draftId, latestDraft.text, latestDraft.htmlText).catch(error => {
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
    } catch (error) {
      logger.error({ err: error, topicId, updateId: update.update_id }, "Telegram message handling failed");
      const explanation = error instanceof Error && error.message === "Telegram file exceeds the 20 MB download limit"
        ? "Telegram files cannot exceed 20 MB."
        : error instanceof OpenCodeInteractionError ? error.message
        : "I could not process that message. Please check the format and orchestrator logs.";
      await this.send(topicId, explanation);
    }
  }

  private async handleCommand(topicId: string | undefined, text: string): Promise<void> {
    const [commandToken = "", ...args] = text.trim().split(/\s+/);
    const commandName = commandToken.split("@")[0]?.replace(/^\//, "") ?? "";
    const registeredCommand = findTelegramCommand(commandName);
    if (!registeredCommand) {
      await this.send(topicId, "Unknown command.");
      return;
    }
    await registeredCommand.handler(this.commandContext, { topicId, args, text });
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
        this.sessionGuard.endInteraction(topicId, `question:${pending.questionId}`);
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
        this.sessionGuard.endInteraction(topicId, `question:${pending.questionId}`);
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
        this.sessionGuard.endInteraction(topicId, `permission:${pending.permissionId}`);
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
    if (await handleMenuCallback(
      this.commandContext,
      callback,
      topicId,
      (commandTopicId, command) => this.handleCommand(commandTopicId, command)
    )) return;
    if (topicId && data === "ans_skip") {
      await this.newSessionWizard.skip(topicId, callback.id);
      return;
    }
    if (topicId && data && await this.callbackRouter.dispatch(data, callback, topicId)) return;
    if (data?.startsWith("ac_identity:")) {
      await this.creationWizard.selectIdentity(Number(data.slice("ac_identity:".length)), callback.id);
      return;
    }
    if (data === "ac_cancel") {
      await this.creationWizard.cancel(undefined, callback.id);
      return;
    }
    if (data === "ac_confirm") {
      await this.creationWizard.confirm(callback.id);
      return;
    }
    await this.api("answerCallbackQuery", { callback_query_id: callback.id });
  }
}

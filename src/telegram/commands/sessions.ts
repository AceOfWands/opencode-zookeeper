import { randomBytes } from "node:crypto";
import { logger } from "../../logger.js";
import type { AgentInstance } from "../../types.js";
import type { InteractionCallbacks, TelegramCommandContext, TelegramCommandInput } from "./context.js";
import type { TelegramCommand } from "./registry.js";
import type { CachedSessionList, TelegramSession } from "../state/session-browser.js";
import { SESSION_SWITCH_BLOCKED_MESSAGE } from "../state/new-session-wizard.js";
import type { InlineKeyboard } from "../ui/keyboard.js";

type SessionContext = Omit<
  Pick<
    TelegramCommandContext,
    "send" | "sendWithKeyboard" | "api" | "requireAgent" | "registry" |
    "callbacks" | "sessionBrowser" | "sessionGuard"
  >,
  "callbacks"
> & {
  callbacks: Pick<InteractionCallbacks, "listSessions" | "selectSession" | "deleteSession" | "isProcessingInteraction">;
};

type SessionCommandContext = Pick<SessionContext, "send" | "sendWithKeyboard" | "api" | "requireAgent" | "registry" | "callbacks" | "sessionBrowser" | "sessionGuard">;
type SessionCallbackContext = Pick<SessionContext, "send" | "sendWithKeyboard" | "api" | "registry" | "callbacks" | "sessionBrowser" | "sessionGuard">;

interface SessionCallback {
  id: string;
  data?: string;
}

type SessionLoadKind = "list" | "search" | "delete";

function getSessions(response: Awaited<ReturnType<InteractionCallbacks["listSessions"]>>): TelegramSession[] {
  return response.data ?? response.items ?? response.sessions ?? [];
}

async function loadSessions(
  context: SessionCommandContext,
  topicId: string,
  instance: AgentInstance,
  search: string | undefined,
  kind: SessionLoadKind
): Promise<void> {
  try {
    await context.send(topicId, "Loading sessions...");
    const response = search
      ? await context.callbacks.listSessions(instance.id, 100, undefined, search)
      : await context.callbacks.listSessions(instance.id, 100);
    const cached: CachedSessionList = {
      instanceId: instance.id,
      sessions: getSessions(response),
      nextCursor: response.cursor?.next,
      previousCursor: response.cursor?.previous,
      search
    };
    if (kind === "delete") {
      cached.deleteWidgetId = randomBytes(8).toString("hex");
      cached.deletedIds = new Set();
    }
    context.sessionBrowser.set(topicId, cached);
    await sendSessionPage(context, topicId, 0);
  } catch (error) {
    const messages = {
      list: ["List OpenCode sessions failed", "Could not list sessions. Check the orchestrator logs."],
      search: ["Search OpenCode sessions failed", "Could not search sessions. Check the orchestrator logs."],
      delete: ["List OpenCode sessions for deletion failed", "Could not list sessions for deletion. Check the orchestrator logs."]
    } as const;
    logger.error({ err: error, topicId, instanceId: instance.id, ...(kind === "list" ? {} : { search }) }, messages[kind][0]);
    await context.send(topicId, messages[kind][1]);
  }
}

async function sendSessionPage(
  context: SessionCallbackContext,
  topicId: string,
  page: number
): Promise<void> {
  const instance = context.registry.getByTopic(topicId);
  const cached = instance ? context.sessionBrowser.get(topicId, instance.id) : undefined;
  if (!instance || !cached) {
    await context.send(topicId, "The session list expired. Run the command again.");
    return;
  }

  try {
    await context.sessionBrowser.loadUntilPage(cached, page, (cursor, search) =>
      search
        ? context.callbacks.listSessions(instance.id, 100, cursor, search)
        : context.callbacks.listSessions(instance.id, 100, cursor));
  } catch (error) {
    logger.error({
      err: error,
      topicId,
      instanceId: instance.id,
      cursor: cached.nextCursor,
      search: cached.search
    }, "Load next OpenCode session page failed");
    await context.send(topicId, "Could not load more sessions. Check the orchestrator logs.");
    return;
  }

  const { items: visible, start: pageStart } = context.sessionBrowser.getPage(cached, page);
  if (visible.length === 0) {
    await context.send(topicId, cached.search
      ? `No sessions match "${cached.search}".`
      : "No sessions are available.");
    return;
  }
  const heading = cached.search
    ? `Sessions matching "${cached.search}" (newest first, page ${page + 1})`
    : `Sessions (newest first, page ${page + 1})`;
  const text = `${heading}:\n${visible.map((session, index) =>
    `${pageStart + index + 1}. ${session.title?.trim() || "Untitled"}${cached.deletedIds?.has(session.id) ? " (deleted)" : ""}\n   ${session.id} — ${context.sessionBrowser.formatSessionTime(session)}`).join("\n")}`;
  const keyboard: InlineKeyboard = visible.flatMap((session, index) =>
    cached.deletedIds?.has(session.id) ? [] : [[{
      text: `${cached.deleteWidgetId ? "Delete" : "Select"} ${session.title?.trim().slice(0, 30) || `session ${pageStart + index + 1}`}`,
      callback_data: cached.deleteWidgetId
        ? `adelete_session:${cached.deleteWidgetId}:${page}:${index}`
        : `asession:${page}:${index}`
    }]]);
  if (pageStart + visible.length < cached.sessions.length || cached.nextCursor) {
    keyboard.push([{ text: "Load next page", callback_data: cached.deleteWidgetId
      ? `adelete_page:${cached.deleteWidgetId}:${page + 1}` : `alist_sessions:${page + 1}` }]);
  }
  if (page > 0) {
    keyboard.push([{ text: "Previous page", callback_data: cached.deleteWidgetId
      ? `adelete_page:${cached.deleteWidgetId}:${page - 1}` : `alist_sessions:${page - 1}` }]);
  }
  if (keyboard.length) await context.sendWithKeyboard(topicId, text, keyboard);
  else await context.send(topicId, text);
}

async function rejectSessionSwitch(context: SessionCallbackContext, callback: SessionCallback): Promise<void> {
  await context.api("answerCallbackQuery", {
    callback_query_id: callback.id,
    text: SESSION_SWITCH_BLOCKED_MESSAGE,
    show_alert: true
  });
}

export async function listSessions(
  context: SessionCommandContext,
  { topicId, args }: TelegramCommandInput
): Promise<void> {
  const instance = await context.requireAgent(topicId);
  if (!instance || !topicId) return;
  if (args.length !== 0) {
    await context.send(topicId, "Usage: /list_sessions");
    return;
  }
  await loadSessions(context, topicId, instance, undefined, "list");
}

export async function compactSession(
  context: Pick<TelegramCommandContext, "send" | "requireAgent" | "sessionGuard"> & {
    callbacks: Pick<InteractionCallbacks, "compactSession">;
  },
  { topicId, args }: TelegramCommandInput
): Promise<void> {
  const instance = await context.requireAgent(topicId);
  if (!instance || !topicId) return;
  if (args.length !== 0) {
    await context.send(topicId, "Usage: /compact");
    return;
  }
  if (context.sessionGuard.isSwitchBlocked(topicId)) {
    await context.send(topicId, "Wait for the current interaction to finish before compacting the session.");
    return;
  }
  await context.sessionGuard.enqueuePrompt(topicId, async () => {
    try {
      await context.callbacks.compactSession(instance.id);
    } catch (error) {
      logger.error({ err: error, topicId, instanceId: instance.id }, "Compact OpenCode session failed");
      await context.send(topicId, "Could not compact the session. Check the orchestrator logs and select a model if needed.");
      return;
    }
    await context.send(topicId, "Session compaction requested.");
  });
}

export async function forkSession(
  context: Pick<TelegramCommandContext, "send" | "requireAgent" | "sessionGuard"> & {
    callbacks: Pick<InteractionCallbacks, "forkSession" | "isProcessingInteraction">;
  },
  { topicId, args }: TelegramCommandInput
): Promise<void> {
  const instance = await context.requireAgent(topicId);
  if (!instance || !topicId) return;
  if (args.length !== 0) {
    await context.send(topicId, "Usage: /fork");
    return;
  }
  if (context.sessionGuard.isSwitchBlocked(topicId) || context.callbacks.isProcessingInteraction(instance.id)) {
    await context.send(topicId, "Wait for the current interaction to finish before forking the session.");
    return;
  }
  await context.sessionGuard.enqueuePrompt(topicId, async () => {
    try {
      const forked = await context.callbacks.forkSession(instance.id);
      await context.send(topicId, `Session forked and selected: ${forked.title?.trim() || "Untitled"} — ${forked.id}`);
    } catch (error) {
      logger.error({ err: error, topicId, instanceId: instance.id }, "Fork OpenCode session failed");
      await context.send(topicId, "Could not fork the session. Check the orchestrator logs.");
    }
  });
}

export async function renameSession(
  context: Pick<TelegramCommandContext, "send" | "requireAgent" | "sessionGuard" | "renameSessionWizard"> & {
    callbacks: Pick<InteractionCallbacks, "renameSession" | "isProcessingInteraction">;
  },
  { topicId, args }: TelegramCommandInput
): Promise<void> {
  const instance = await context.requireAgent(topicId);
  if (!instance || !topicId) return;
  const title = args.join(" ").trim();
  if (!title) {
    await context.renameSessionWizard.start(instance.id, topicId);
    return;
  }
  if (title.length > 100) {
    await context.send(topicId, "Session title is limited to 100 characters.");
    return;
  }
  context.renameSessionWizard.cancel(topicId);
  if (context.sessionGuard.isSwitchBlocked(topicId) || context.callbacks.isProcessingInteraction(instance.id)) {
    await context.send(topicId, "Wait for the current interaction to finish before renaming the session.");
    return;
  }
  await context.sessionGuard.enqueuePrompt(topicId, async () => {
    try {
      const renamed = await context.callbacks.renameSession(instance.id, title);
      await context.send(topicId, `Session renamed: ${renamed.title?.trim() || title} — ${renamed.id}`);
    } catch (error) {
      logger.error({ err: error, topicId, instanceId: instance.id }, "Rename OpenCode session failed");
      await context.send(topicId, "Could not rename the session. Check the orchestrator logs.");
    }
  });
}

export async function searchSessions(
  context: SessionCommandContext,
  { topicId, args }: TelegramCommandInput
): Promise<void> {
  const instance = await context.requireAgent(topicId);
  if (!instance || !topicId) return;
  const search = args.join(" ").trim();
  if (!search) {
    await context.send(topicId, "Usage: /search_session QUERY");
    return;
  }
  if (search.length > 100) {
    await context.send(topicId, "Search text is limited to 100 characters.");
    return;
  }
  await loadSessions(context, topicId, instance, search, "search");
}

export async function deleteSessions(
  context: SessionCommandContext,
  { topicId, args }: TelegramCommandInput
): Promise<void> {
  const instance = await context.requireAgent(topicId);
  if (!instance || !topicId) return;
  const search = args.join(" ").trim();
  if (search.length > 100) {
    await context.send(topicId, "Search text is limited to 100 characters.");
    return;
  }
  await loadSessions(context, topicId, instance, search || undefined, "delete");
}

export async function handleSessionSelectCallback(
  context: SessionCallbackContext,
  callback: SessionCallback,
  topicId: string
): Promise<void> {
  const parts = callback.data?.split(":") ?? [];
  const page = Number(parts[1]);
  const index = Number(parts[2]);
  if (!Number.isSafeInteger(page) || page < 0 || !Number.isSafeInteger(index) || index < 0) {
    await context.api("answerCallbackQuery", { callback_query_id: callback.id, text: "Invalid session selection.", show_alert: true });
    return;
  }
  const instance = context.registry.getByTopic(topicId);
  const cached = instance ? context.sessionBrowser.get(topicId, instance.id) : undefined;
  if (!instance || !cached || cached.deleteWidgetId) {
    await context.api("answerCallbackQuery", { callback_query_id: callback.id, text: "The session list expired. Run /list-sessions or /search-session again.", show_alert: true });
    return;
  }
  const session = context.sessionBrowser.getSession(cached, page, index);
  if (!session) {
    await context.api("answerCallbackQuery", { callback_query_id: callback.id, text: "The selected session is no longer available.", show_alert: true });
    return;
  }
  if (context.sessionGuard.isSwitchBlocked(topicId)) {
    await rejectSessionSwitch(context, callback);
    return;
  }
  await context.api("answerCallbackQuery", { callback_query_id: callback.id, text: "Selecting session..." });
  try {
    const selected = await context.callbacks.selectSession(instance.id, session.id);
    await context.send(topicId, `Session selected: ${selected.title?.trim() || "Untitled"} — ${selected.id}`);
  } catch (error) {
    logger.error({ err: error, topicId, instanceId: instance.id, sessionId: session.id }, "Select OpenCode session failed");
    await context.send(topicId, "Could not select that session. Check the orchestrator logs.");
  }
}

export async function handleDeleteSessionCallback(
  context: SessionCallbackContext,
  callback: SessionCallback,
  topicId: string
): Promise<void> {
  const match = /^adelete_session:([a-f0-9]{16}):(\d+):(\d+)$/.exec(callback.data ?? "");
  const instance = context.registry.getByTopic(topicId);
  const cached = instance ? context.sessionBrowser.get(topicId, instance.id) : undefined;
  const widgetId = match?.[1];
  const page = Number(match?.[2]);
  const index = Number(match?.[3]);
  if (!match || !Number.isSafeInteger(page) ||
      !Number.isSafeInteger(index) || index >= 10 ||
      !cached || cached.deleteWidgetId !== widgetId || !instance) {
    await context.api("answerCallbackQuery", { callback_query_id: callback.id, text: "This session list expired. Run /delete_session again.", show_alert: true });
    return;
  }
  const session = context.sessionBrowser.getSession(cached, page, index);
  if (!session || cached.deletedIds?.has(session.id)) {
    await context.api("answerCallbackQuery", { callback_query_id: callback.id, text: "This session is no longer available.", show_alert: true });
    return;
  }
  if (context.sessionGuard.isSwitchBlocked(topicId) || context.callbacks.isProcessingInteraction(instance.id)) {
    await rejectSessionSwitch(context, callback);
    return;
  }
  context.sessionGuard.beginDelete(topicId);
  try {
    await context.api("answerCallbackQuery", { callback_query_id: callback.id, text: "Deleting session..." });
    const replacement = await context.callbacks.deleteSession(instance.id, session.id);
    cached.deletedIds?.add(session.id);
    try {
      await context.send(topicId, `Session deleted: ${session.title?.trim() || "Untitled"} — ${session.id}${replacement ? `\nNew session created and selected: ${replacement.id}` : ""}`);
    } catch (error) {
      logger.error({ err: error, topicId, instanceId: instance.id, sessionId: session.id }, "Session deleted but confirmation failed");
    }
  } catch (error) {
    logger.error({ err: error, topicId, instanceId: instance.id, sessionId: session.id }, "Delete OpenCode session failed");
    await context.send(topicId, "Could not delete that session. If it was active, a replacement may already have been selected. Check the orchestrator logs.");
  } finally {
    context.sessionGuard.endDelete(topicId);
  }
}

export async function handleDeleteSessionPageCallback(
  context: SessionCallbackContext,
  callback: SessionCallback,
  topicId: string
): Promise<void> {
  const match = /^adelete_page:([a-f0-9]{16}):(\d+)$/.exec(callback.data ?? "");
  const instance = context.registry.getByTopic(topicId);
  const cached = instance ? context.sessionBrowser.get(topicId, instance.id) : undefined;
  const widgetId = match?.[1];
  const page = Number(match?.[2]);
  if (!match || !Number.isSafeInteger(page) ||
      !cached || cached.deleteWidgetId !== widgetId || !instance) {
    await context.api("answerCallbackQuery", { callback_query_id: callback.id, text: "This session list expired. Run /delete_session again.", show_alert: true });
    return;
  }
  await context.api("answerCallbackQuery", { callback_query_id: callback.id, text: "Loading sessions..." });
  await sendSessionPage(context, topicId, page);
}

export async function handleSessionPageCallback(
  context: SessionCallbackContext,
  callback: SessionCallback,
  topicId: string
): Promise<void> {
  const page = Number(callback.data?.slice("alist_sessions:".length));
  if (!Number.isSafeInteger(page) || page < 0) {
    await context.api("answerCallbackQuery", { callback_query_id: callback.id, text: "Invalid sessions page.", show_alert: true });
    return;
  }
  await context.api("answerCallbackQuery", { callback_query_id: callback.id, text: "Loading sessions..." });
  await sendSessionPage(context, topicId, page);
}

export const listSessionsCommand: TelegramCommand = {
  name: "list_sessions", aliases: ["list-sessions"], description: "List sessions for this agent",
  menu: [{ category: "Sessions", id: "list-sessions", label: "List sessions", command: "/list_sessions" }], handler: listSessions
};
export const compactSessionCommand: TelegramCommand = {
  name: "compact", aliases: [], description: "Compact the current OpenCode session",
  menu: [{ category: "Sessions", id: "compact-session", label: "Compact session", command: "/compact" }], handler: compactSession
};
export const forkSessionCommand: TelegramCommand = {
  name: "fork", aliases: [], description: "Fork and select the current OpenCode session",
  menu: [{ category: "Sessions", id: "fork-session", label: "Fork session", command: "/fork" }], handler: forkSession
};
export const renameSessionCommand: TelegramCommand = {
  name: "rename_session", aliases: ["rename-session"], description: "Rename the current OpenCode session",
  menu: [{
    category: "Sessions",
    id: "rename-session",
    label: "Rename session",
    suggestion: "Use /rename_session <title> to rename the current session."
  }], handler: renameSession
};
export const searchSessionsCommand: TelegramCommand = {
  name: "search_session", aliases: ["search-session"], description: "Search sessions by title",
  menu: [{
    category: "Sessions",
    id: "search-sessions",
    label: "Search sessions: /search_session <query>",
    suggestion: "Use /search_session <query> to search sessions."
  }], handler: searchSessions
};
export const deleteSessionsCommand: TelegramCommand = {
  name: "delete_session", aliases: ["delete-session"], description: "Delete sessions, optionally filtering by title",
  menu: [{ category: "Sessions", id: "delete-sessions", label: "Delete sessions", command: "/delete_session" }], handler: deleteSessions
};

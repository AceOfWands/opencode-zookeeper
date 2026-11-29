import { config } from "../../config.js";
import type { TelegramCommandContext, TelegramCommandInput, TelegramMenuCategory } from "./context.js";
import type { TelegramCommand } from "./registry.js";
import { inlineButton, type InlineKeyboard } from "../ui/keyboard.js";

type MenuContext = Pick<TelegramCommandContext, "api" | "send" | "getMenuCategories">;

interface MenuCallback {
  id: string;
  data?: string;
  message?: { message_id: number };
}

function categoryCallbackData(category: TelegramMenuCategory): string {
  return `menu:category:${category.name.toLowerCase()}`;
}

function categoryKeyboard(categories: TelegramMenuCategory[]): InlineKeyboard {
  const rows: InlineKeyboard = [];
  for (let index = 0; index < categories.length; index += 2) {
    rows.push(categories.slice(index, index + 2).map(category =>
      inlineButton(`${category.name} menu`, categoryCallbackData(category))
    ));
  }
  return rows;
}

function commandKeyboard(category: TelegramMenuCategory): InlineKeyboard {
  return [
    ...category.commands.map(command => [
      inlineButton(command.label, `menu:action:${command.id}`)
    ]),
    [inlineButton("Back to categories", "menu:categories")]
  ];
}

async function sendMenu(
  context: MenuContext,
  topicId: string | undefined,
  keyboard: InlineKeyboard
): Promise<void> {
  await context.api("sendMessage", {
    chat_id: config.TELEGRAM_OWNER_USER_ID,
    ...(topicId ? { message_thread_id: Number(topicId) } : {}),
    text: "Menu",
    reply_markup: { inline_keyboard: keyboard }
  });
}

async function editMenu(
  context: MenuContext,
  messageId: number,
  keyboard: InlineKeyboard
): Promise<void> {
  await context.api("editMessageText", {
    chat_id: config.TELEGRAM_OWNER_USER_ID,
    message_id: messageId,
    text: "Menu",
    reply_markup: { inline_keyboard: keyboard }
  });
}

async function showCategories(context: MenuContext, topicId: string | undefined): Promise<void> {
  await sendMenu(context, topicId, categoryKeyboard(context.getMenuCategories()));
}

export async function start(
  context: MenuContext,
  { topicId }: TelegramCommandInput
): Promise<void> {
  await showCategories(context, topicId);
}

export async function handleMenuCallback(
  context: MenuContext,
  callback: MenuCallback,
  topicId: string | undefined,
  runCommand: (topicId: string | undefined, command: string) => Promise<void>
): Promise<boolean> {
  const data = callback.data;
  if (!data?.startsWith("menu:")) return false;

  const messageId = callback.message?.message_id;
  if (!messageId) {
    await context.api("answerCallbackQuery", {
      callback_query_id: callback.id,
      text: "This menu is no longer available.",
      show_alert: true
    });
    return true;
  }

  const categories = context.getMenuCategories();
  if (data === "menu:categories") {
    await context.api("answerCallbackQuery", { callback_query_id: callback.id });
    await editMenu(context, messageId, categoryKeyboard(categories));
    return true;
  }

  const category = categories.find(candidate => categoryCallbackData(candidate) === data);
  if (category) {
    await context.api("answerCallbackQuery", { callback_query_id: callback.id });
    await editMenu(context, messageId, commandKeyboard(category));
    return true;
  }

  const command = categories.flatMap(candidate => candidate.commands)
    .find(candidate => `menu:action:${candidate.id}` === data);
  if (!command) {
    await context.api("answerCallbackQuery", {
      callback_query_id: callback.id,
      text: "This menu option is no longer available.",
      show_alert: true
    });
    return true;
  }

  await context.api("answerCallbackQuery", { callback_query_id: callback.id });
  if ("command" in command) await runCommand(topicId, command.command);
  else await context.send(topicId, command.suggestion);
  return true;
}

export const startCommand: TelegramCommand = {
  name: "start", aliases: [], description: "Open the main menu", handler: start
};

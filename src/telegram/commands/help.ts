import type { TelegramCommandContext, TelegramCommandInput } from "./context.js";
import type { TelegramCommand } from "./registry.js";

export async function help(
  context: Pick<TelegramCommandContext, "send" | "formatHelp">,
  { topicId }: TelegramCommandInput
): Promise<void> {
  await context.send(topicId, `Available commands:\n${context.formatHelp()}`);
}

export const helpCommand: TelegramCommand = {
  name: "help", aliases: [], description: "Show available commands", handler: help
};

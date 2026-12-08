import type {
  TelegramCommandContext, TelegramCommandInput, TelegramMenuCategory, TelegramMenuCategoryName,
  TelegramMenuCommand
} from "./context.js";
import {
  agentCreateCommand, cancelCommand, createCommand, identitiesCommand,
  newSessionCommand, rebootCommand, startAgentCommand, statusCommand, stopAgentCommand
} from "./agent.js";
import { startCommand } from "./menu.js";
import { helpCommand } from "./help.js";
import { currentModelCommand, modelsCommand } from "./models.js";
import { oauthCommand } from "./oauth.js";
import {
  compactSessionCommand, deleteSessionsCommand, forkSessionCommand,
  listSessionsCommand, renameSessionCommand, searchSessionsCommand
} from "./sessions.js";

export interface TelegramCommand {
  name: string;
  aliases: string[];
  description: string;
  menu?: Array<{ category: TelegramMenuCategoryName } & TelegramMenuCommand>;
  handler: (context: TelegramCommandContext, input: TelegramCommandInput) => Promise<void>;
}

export const TELEGRAM_COMMANDS: TelegramCommand[] = [
  startCommand,
  createCommand,
  cancelCommand,
  identitiesCommand,
  agentCreateCommand,
  modelsCommand,
  currentModelCommand,
  statusCommand,
  newSessionCommand,
  compactSessionCommand,
  forkSessionCommand,
  renameSessionCommand,
  listSessionsCommand,
  searchSessionsCommand,
  deleteSessionsCommand,
  oauthCommand,
  rebootCommand,
  stopAgentCommand,
  startAgentCommand,
  helpCommand
];

export function findTelegramCommand(name: string): TelegramCommand | undefined {
  return TELEGRAM_COMMANDS.find(command =>
    command.name === name || command.aliases.includes(name)
  );
}

export function getTelegramCommandDescriptions(): Array<{ command: string; description: string }> {
  return TELEGRAM_COMMANDS.map(({ name, description }) => ({ command: name, description }));
}

export function getTelegramMenuCategories(): TelegramMenuCategory[] {
  const categories: TelegramMenuCategoryName[] = ["Agent", "Sessions", "Models", "Providers"];
  return categories.flatMap(name => {
    const commands = TELEGRAM_COMMANDS.flatMap(command =>
      command.menu?.filter(entry => entry.category === name).map(entry =>
        "command" in entry
          ? { id: entry.id, label: entry.label, command: entry.command }
          : { id: entry.id, label: entry.label, suggestion: entry.suggestion }
      ) ?? []
    );
    return commands.length ? [{ name, commands }] : [];
  });
}

export function formatTelegramHelp(): string {
  return TELEGRAM_COMMANDS.map(({ name, aliases, description }) =>
    `/${name}${aliases.length ? ` (${aliases.map(alias => `/${alias}`).join(", ")})` : ""} - ${description}`
  ).join("\n");
}

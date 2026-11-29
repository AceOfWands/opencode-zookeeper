import type { TelegramCommandContext, TelegramCommandInput } from "./context.js";
import {
  agentCreateCommand, cancelCommand, createCommand, identitiesCommand,
  modelCommand, newSessionCommand, rebootCommand, startCommand, statusCommand
} from "./agent.js";
import { helpCommand } from "./help.js";

export interface TelegramCommand {
  name: string;
  aliases: string[];
  description: string;
  legacy?: boolean;
  handler: (context: TelegramCommandContext, input: TelegramCommandInput) => Promise<void>;
}

function command(name: string, aliases: string[], description: string): TelegramCommand {
  return {
    name,
    aliases,
    description,
    legacy: true,
    handler: (context, input) => context.dispatch(name, input)
  };
}

export const TELEGRAM_COMMANDS: TelegramCommand[] = [
  startCommand,
  createCommand,
  cancelCommand,
  identitiesCommand,
  agentCreateCommand,
  command("models", [], "List or search available models in an agent topic"),
  modelCommand,
  statusCommand,
  newSessionCommand,
  command("list_sessions", ["list-sessions"], "List sessions for this agent"),
  command("search_session", ["search-session"], "Search sessions by title"),
  command("delete_session", ["delete-session"], "Delete sessions, optionally filtering by title"),
  command("agent_oauth", [], "Manage provider OAuth"),
  rebootCommand,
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

export function formatTelegramHelp(): string {
  return TELEGRAM_COMMANDS.map(({ name, aliases, description }) =>
    `/${name}${aliases.length ? ` (${aliases.map(alias => `/${alias}`).join(", ")})` : ""} - ${description}`
  ).join("\n");
}

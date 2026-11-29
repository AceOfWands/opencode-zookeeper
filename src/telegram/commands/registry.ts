export interface TelegramCommandContext {
  dispatch(topicId: string | undefined, text: string): Promise<void>;
  showHelp(topicId: string | undefined): Promise<void>;
}

export interface TelegramCommand {
  name: string;
  aliases: string[];
  description: string;
  handler: (
    context: TelegramCommandContext,
    topicId: string | undefined,
    text: string
  ) => Promise<void>;
}

function command(name: string, aliases: string[], description: string): TelegramCommand {
  return {
    name,
    aliases,
    description,
    handler: (context, topicId, text) => context.dispatch(topicId, text)
  };
}

export const TELEGRAM_COMMANDS: TelegramCommand[] = [
  command("start", [], "Open the main menu"),
  command("create", [], "Create a new agent"),
  command("cancel", [], "Cancel agent creation"),
  command("identities", [], "List available identities"),
  command("agent_create", [], "Create an agent with explicit arguments"),
  command("models", [], "List or search available models in an agent topic"),
  command("model", [], "Show the current model in an agent topic"),
  command("status", [], "Show the agent status in its topic"),
  command("new_session", ["new-session"], "Create a new OpenCode session for this agent"),
  command("list_sessions", ["list-sessions"], "List sessions for this agent"),
  command("search_session", ["search-session"], "Search sessions by title"),
  command("delete_session", ["delete-session"], "Delete sessions, optionally filtering by title"),
  command("agent_oauth", [], "Manage provider OAuth"),
  command("reboot", [], "Reboot this agent"),
  {
    name: "help",
    aliases: [],
    description: "Show available commands",
    handler: (context, topicId) => context.showHelp(topicId)
  }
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

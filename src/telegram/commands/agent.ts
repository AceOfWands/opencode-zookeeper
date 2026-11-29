import { logger } from "../../logger.js";
import { config } from "../../config.js";
import { inlineButton, inlineKeyboard } from "../ui/keyboard.js";
import type { InteractionCallbacks, TelegramCommandContext, TelegramCommandInput } from "./context.js";
import type { TelegramCommand } from "./registry.js";

type AgentCommandContext = Pick<TelegramCommandContext, "send" | "requireAgent"> & {
  callbacks: Pick<InteractionCallbacks, "isProcessingInteraction" | "getCurrentModel" | "restartAgent">;
};
type IdentityCommandContext = Pick<TelegramCommandContext, "send"> & {
  catalog: Pick<TelegramCommandContext["catalog"], "list">;
};

export async function start(context: Pick<TelegramCommandContext, "api">, { topicId }: TelegramCommandInput): Promise<void> {
  await context.api("sendMessage", {
    chat_id: config.TELEGRAM_OWNER_USER_ID,
    ...(topicId ? { message_thread_id: Number(topicId) } : {}),
    text: "OpenCode Agent Manager\n\nChoose a command:",
    reply_markup: {
      inline_keyboard: inlineKeyboard(
        [inlineButton("Create agent", "menu_create")],
        [inlineButton("List identities", "menu_identities")],
        [inlineButton("Provider OAuth", "menu_oauth")]
      )
    }
  });
}

export async function create(context: Pick<TelegramCommandContext, "creationWizard">): Promise<void> {
  await context.creationWizard.start();
}

export async function cancel(
  context: Pick<TelegramCommandContext, "creationWizard">,
  { topicId }: TelegramCommandInput
): Promise<void> {
  await context.creationWizard.cancel(topicId);
}

export async function newSession(
  context: Pick<TelegramCommandContext, "send" | "requireAgent" | "newSessionWizard">,
  { topicId, args }: TelegramCommandInput
): Promise<void> {
  const instance = await context.requireAgent(topicId);
  if (!instance || !topicId) return;
  if (args.length !== 0) {
    await context.send(topicId, "Usage: /new-session");
    return;
  }
  await context.newSessionWizard.start(instance.id, topicId);
}

export async function sendIdentities(
  context: IdentityCommandContext,
  topicId: string | undefined
): Promise<void> {
  const identities = await context.catalog.list();
  await context.send(topicId, identities.length
    ? `Available identities:\n${identities.map(identity => `${identity.id} - ${identity.name} (v${identity.version})`).join("\n")}`
    : "No valid identities are available.");
}

export async function identities(
  context: IdentityCommandContext,
  { topicId }: TelegramCommandInput
): Promise<void> {
  await sendIdentities(context, topicId);
}

export async function agentCreate(
  context: Pick<TelegramCommandContext, "send" | "createAgent">,
  { topicId, args }: TelegramCommandInput
): Promise<void> {
  const [identityId, ...name] = args;
  const displayName = name.join(" ").trim();
  if (!identityId || !/^[a-z0-9][a-z0-9-]*$/.test(identityId) || !displayName || displayName.length > 60) {
    await context.send(topicId, "Usage: /agent_create <identity-id> <agent name> (name: 1-60 characters).");
    return;
  }
  await context.send(topicId, `Creating ${displayName}...`);
  const instance = await context.createAgent(identityId, displayName);
  await context.send(topicId, `Created ${instance.displayName} (${instance.identityId}@${instance.identityVersion}).`);
}

export async function status(context: AgentCommandContext, { topicId, args }: TelegramCommandInput): Promise<void> {
  const instance = await context.requireAgent(topicId);
  if (!instance) return;
  if (args.length !== 0) {
    await context.send(topicId, "Usage: /status");
    return;
  }
  const interaction = context.callbacks.isProcessingInteraction(instance.id) ? "in progress" : "none";
  await context.send(topicId, `Agent: ${instance.displayName}\nRuntime status: ${instance.status}\nOrchestrator interaction: ${interaction}`);
}

export async function model(context: AgentCommandContext, { topicId, args }: TelegramCommandInput): Promise<void> {
  const instance = await context.requireAgent(topicId);
  if (!instance) return;
  if (args.length !== 0) {
    await context.send(topicId, "Usage: /model");
    return;
  }
  try {
    const currentModel = await context.callbacks.getCurrentModel(instance.id);
    await context.send(topicId, currentModel
      ? `Current model: ${currentModel.providerId}/${currentModel.modelId}${currentModel.modelName ? ` - ${currentModel.modelName}` : ""}`
      : "No model information is available for this agent.");
  } catch (error) {
    logger.error({ err: error, topicId, instanceId: instance.id }, "Get current model failed");
    await context.send(topicId, "Could not get the current model. Check the orchestrator logs.");
  }
}

export async function reboot(context: AgentCommandContext, { topicId, args }: TelegramCommandInput): Promise<void> {
  const instance = await context.requireAgent(topicId);
  if (!instance) return;
  if (args.length !== 0) {
    await context.send(topicId, "Usage: /reboot");
    return;
  }
  try {
    await context.callbacks.restartAgent(instance.id);
    await context.send(topicId, `${instance.displayName} rebooted.`);
  } catch (error) {
    logger.error({ err: error, topicId, instanceId: instance.id }, "Agent reboot failed");
    await context.send(topicId, "Could not reboot the agent. Check the orchestrator logs.");
  }
}

export const modelCommand: TelegramCommand = {
  name: "model", aliases: [], description: "Show the current model in an agent topic", handler: model
};
export const startCommand: TelegramCommand = {
  name: "start", aliases: [], description: "Open the main menu", handler: start
};
export const createCommand: TelegramCommand = {
  name: "create", aliases: [], description: "Create a new agent", handler: create
};
export const cancelCommand: TelegramCommand = {
  name: "cancel", aliases: [], description: "Cancel agent creation", handler: cancel
};
export const newSessionCommand: TelegramCommand = {
  name: "new_session", aliases: ["new-session"], description: "Create a new OpenCode session for this agent", handler: newSession
};
export const identitiesCommand: TelegramCommand = {
  name: "identities", aliases: [], description: "List available identities", handler: identities
};
export const agentCreateCommand: TelegramCommand = {
  name: "agent_create", aliases: [], description: "Create an agent with explicit arguments", handler: agentCreate
};
export const statusCommand: TelegramCommand = {
  name: "status", aliases: [], description: "Show the agent status in its topic", handler: status
};
export const rebootCommand: TelegramCommand = {
  name: "reboot", aliases: [], description: "Reboot this agent", handler: reboot
};

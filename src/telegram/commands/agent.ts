import { logger } from "../../logger.js";
import type { InteractionCallbacks, TelegramCommandContext, TelegramCommandInput } from "./context.js";
import type { TelegramCommand } from "./registry.js";

type AgentCommandContext = Pick<TelegramCommandContext, "send" | "requireAgent"> & {
  callbacks: Pick<InteractionCallbacks, "isProcessingInteraction" | "getCurrentModel" | "restartAgent">;
};
type IdentityCommandContext = Pick<TelegramCommandContext, "send"> & {
  catalog: Pick<TelegramCommandContext["catalog"], "list">;
};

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

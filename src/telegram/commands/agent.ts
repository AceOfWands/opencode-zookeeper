import { logger } from "../../logger.js";
import type { InteractionCallbacks, TelegramCommandContext, TelegramCommandInput } from "./context.js";
import type { TelegramCommand } from "./registry.js";

type AgentCommandContext = Pick<TelegramCommandContext, "send" | "requireAgent"> & {
  callbacks: Pick<InteractionCallbacks, "isProcessingInteraction" | "getCurrentModel" | "restartAgent">;
};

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
export const statusCommand: TelegramCommand = {
  name: "status", aliases: [], description: "Show the agent status in its topic", handler: status
};
export const rebootCommand: TelegramCommand = {
  name: "reboot", aliases: [], description: "Reboot this agent", handler: reboot
};

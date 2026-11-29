import { logger } from "../../logger.js";
import type { InteractionCallbacks, TelegramCommandContext, TelegramCommandInput } from "./context.js";
import type { TelegramCommand } from "./registry.js";
import type { TelegramModel, ModelBrowser } from "../state/model-browser.js";

type ModelCommandContext = Pick<TelegramCommandContext, "send" | "sendWithKeyboard" | "requireAgent"> & {
  callbacks: Pick<InteractionCallbacks, "getCurrentModel" | "listModels" | "setModel">;
  modelBrowser: ModelBrowser;
};

interface ModelCallback {
  id: string;
  data?: string;
}

type ModelCallbackContext = Pick<TelegramCommandContext, "send" | "sendWithKeyboard" | "api" | "registry"> & {
  callbacks: Pick<InteractionCallbacks, "listModels" | "setModel">;
  modelBrowser: ModelBrowser;
};

async function showPage(
  context: Pick<ModelCommandContext, "send" | "sendWithKeyboard" | "modelBrowser">,
  topicId: string,
  models: TelegramModel[],
  page: number,
  searchQuery?: string
): Promise<void> {
  const result = context.modelBrowser.formatPage(models, page, searchQuery);
  if (result.keyboard.length) {
    await context.sendWithKeyboard(topicId, result.text, result.keyboard);
  } else {
    await context.send(topicId, result.text);
  }
}

export async function currentModel(
  context: Pick<ModelCommandContext, "send" | "requireAgent" | "callbacks">,
  { topicId, args }: TelegramCommandInput
): Promise<void> {
  const instance = await context.requireAgent(topicId);
  if (!instance) return;
  if (args.length !== 0) {
    await context.send(topicId, "Usage: /model");
    return;
  }
  try {
    const current = await context.callbacks.getCurrentModel(instance.id);
    await context.send(topicId, current
      ? `Current model: ${current.providerId}/${current.modelId}${current.modelName ? ` - ${current.modelName}` : ""}`
      : "No model information is available for this agent.");
  } catch (error) {
    logger.error({ err: error, topicId, instanceId: instance.id }, "Get current model failed");
    await context.send(topicId, "Could not get the current model. Check the orchestrator logs.");
  }
}

export async function models(
  context: ModelCommandContext,
  { topicId, args }: TelegramCommandInput
): Promise<void> {
  const instance = await context.requireAgent(topicId);
  if (!instance || !topicId) return;
  const searchQuery = args.join(" ").trim();
  if (args[0]?.toLowerCase() === "set") {
    const modelReference = args.slice(1).join("").trim();
    const separator = modelReference.indexOf("/");
    if (separator <= 0 || separator === modelReference.length - 1) {
      await context.send(topicId, "Usage: /models set <provider>/<model-id>");
      return;
    }
    try {
      await context.callbacks.setModel(
        instance.id, modelReference.slice(0, separator), modelReference.slice(separator + 1)
      );
      await context.send(topicId, `Model set to ${modelReference}.`);
    } catch (error) {
      logger.error({ err: error, topicId, instanceId: instance.id, model: modelReference }, "Set model failed");
      await context.send(topicId, "Could not set the model. Check the orchestrator logs.");
    }
    return;
  }
  if (searchQuery.length > 100) {
    await context.send(topicId, "Model search is limited to 100 characters.");
    return;
  }
  const cached = context.modelBrowser.getModels(topicId, instance.id);
  const available = cached ?? await context.callbacks.listModels(instance.id);
  context.modelBrowser.set(topicId, instance.id, available, searchQuery || undefined);
  await showPage(context, topicId, available, 0, searchQuery || undefined);
}

export async function handleModelSetCallback(
  context: ModelCallbackContext,
  callback: ModelCallback,
  topicId: string
): Promise<void> {
  const parts = callback.data?.split(":") ?? [];
  const page = Number(parts[1]);
  const localIndex = Number(parts[2]);
  if (!Number.isSafeInteger(page) || page < 0 || !Number.isSafeInteger(localIndex) || localIndex < 0) {
    await context.api("answerCallbackQuery", { callback_query_id: callback.id, text: "Invalid model selection.", show_alert: true });
    return;
  }
  const instance = context.registry.getByTopic(topicId);
  if (!instance) {
    await context.api("answerCallbackQuery", { callback_query_id: callback.id, text: "This agent topic is no longer available.", show_alert: true });
    return;
  }
  const available = context.modelBrowser.getModels(topicId, instance.id);
  if (!available) {
    await context.api("answerCallbackQuery", { callback_query_id: callback.id, text: "The model list expired. Run /models again.", show_alert: true });
    return;
  }
  const searchQuery = context.modelBrowser.getSearchQuery(topicId, instance.id);
  const model = context.modelBrowser.getVisibleModel(available, page, localIndex, searchQuery);
  if (!model) {
    await context.api("answerCallbackQuery", { callback_query_id: callback.id, text: "The selected model is no longer available.", show_alert: true });
    return;
  }
  await context.api("answerCallbackQuery", { callback_query_id: callback.id, text: "Setting model..." });
  try {
    await context.callbacks.setModel(instance.id, model.providerId, model.modelId);
    await context.send(topicId, `Model set to ${model.providerId}/${model.modelId} - ${model.modelName}.`);
  } catch (error) {
    logger.error({ err: error, topicId, instanceId: instance.id, model: model.modelId }, "Inline set model failed");
    await context.send(topicId, "Could not set the model. Check the orchestrator logs.");
  }
}

export async function handleModelsPageCallback(
  context: ModelCallbackContext,
  callback: ModelCallback,
  topicId: string
): Promise<void> {
  const page = Number(callback.data?.slice("amodel:".length));
  if (!Number.isSafeInteger(page) || page < 1) {
    await context.api("answerCallbackQuery", { callback_query_id: callback.id, text: "Invalid models page.", show_alert: true });
    return;
  }
  const instance = context.registry.getByTopic(topicId);
  if (!instance) {
    await context.api("answerCallbackQuery", { callback_query_id: callback.id, text: "This agent topic is no longer available.", show_alert: true });
    return;
  }
  await context.api("answerCallbackQuery", { callback_query_id: callback.id, text: "Loading models..." });
  const cached = context.modelBrowser.getModels(topicId, instance.id);
  const available = cached ?? await context.callbacks.listModels(instance.id);
  const searchQuery = context.modelBrowser.getSearchQuery(topicId, instance.id);
  if (!cached) context.modelBrowser.set(topicId, instance.id, available, searchQuery);
  await showPage(context, topicId, available, page, searchQuery);
}

export const currentModelCommand: TelegramCommand = {
  name: "model", aliases: [], description: "Show the current model in an agent topic", handler: currentModel
};
export const modelsCommand: TelegramCommand = {
  name: "models", aliases: [], description: "List or search available models in an agent topic", handler: models
};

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
  instanceId: string,
  models: TelegramModel[],
  page: number,
  searchQuery?: string
): Promise<void> {
  const result = context.modelBrowser.formatPage(models, page, searchQuery, topicId, instanceId);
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
  let available = cached;
  if (!available) {
    await context.send(topicId, "Loading models...");
    available = await context.callbacks.listModels(instance.id);
  }
  context.modelBrowser.set(topicId, instance.id, available, searchQuery || undefined);
  await showPage(context, topicId, instance.id, available, 0, searchQuery || undefined);
}

export async function handleModelSetCallback(
  context: ModelCallbackContext,
  callback: ModelCallback,
  topicId: string
): Promise<void> {
  const selectionId = callback.data?.startsWith("ams:")
    ? callback.data.slice("ams:".length)
    : "";
  if (!selectionId || selectionId.includes(":")) {
    await context.api("answerCallbackQuery", { callback_query_id: callback.id, text: "Invalid model selection.", show_alert: true });
    return;
  }
  const instance = context.registry.getByTopic(topicId);
  if (!instance) {
    await context.api("answerCallbackQuery", { callback_query_id: callback.id, text: "This agent topic is no longer available.", show_alert: true });
    return;
  }
  const model = context.modelBrowser.getSelection(selectionId, topicId, instance.id);
  if (!model) {
    await context.api("answerCallbackQuery", { callback_query_id: callback.id, text: "The model list expired. Run /models again.", show_alert: true });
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
  let available = cached;
  if (!available) {
    await context.send(topicId, "Loading models...");
    available = await context.callbacks.listModels(instance.id);
  }
  const searchQuery = context.modelBrowser.getSearchQuery(topicId, instance.id);
  if (!cached) context.modelBrowser.set(topicId, instance.id, available, searchQuery);
  await showPage(context, topicId, instance.id, available, page, searchQuery);
}

export const currentModelCommand: TelegramCommand = {
  name: "model", aliases: [], description: "Show the current model in an agent topic",
  menu: [{ category: "Models", id: "current-model", label: "Current model", command: "/model" }], handler: currentModel
};
export const modelsCommand: TelegramCommand = {
  name: "models", aliases: [], description: "List or search available models in an agent topic",
  menu: [
    { category: "Models", id: "list-models", label: "List models", command: "/models" },
    {
      category: "Models",
      id: "search-models",
      label: "Search models: /models <query>",
      suggestion: "Use /models <query> to search available models."
    },
    { category: "Models", id: "set-model", label: "Set model by provider/model", command: "/models set" }
  ],
  handler: models
};

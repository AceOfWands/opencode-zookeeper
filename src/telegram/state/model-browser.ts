import { randomUUID } from "node:crypto";
import { ExpiringCache } from "./expiring-cache.js";
import { filterList, paginate } from "../ui/list.js";
import { inlineButton } from "../ui/keyboard.js";
import type { InlineKeyboard } from "../ui/keyboard.js";

export interface TelegramModel {
  providerId: string;
  providerName: string;
  modelId: string;
  modelName: string;
}

interface CachedModelList {
  instanceId: string;
  models: TelegramModel[];
  searchQuery?: string;
}

interface ModelSelection {
  topicId: string;
  instanceId: string;
  model: TelegramModel;
}

export class ModelBrowser {
  private readonly pageSize = 10;
  private readonly cache = new ExpiringCache<string, CachedModelList>(100, 5 * 60 * 1000);
  private readonly selections = new ExpiringCache<string, ModelSelection>(1000, 5 * 60 * 1000);

  getModels(topicId: string, instanceId: string): TelegramModel[] | undefined {
    const cached = this.cache.get(topicId);
    if (!cached || cached.instanceId !== instanceId) return undefined;
    return cached.models;
  }

  getSearchQuery(topicId: string, instanceId: string): string | undefined {
    const cached = this.cache.get(topicId);
    if (!cached || cached.instanceId !== instanceId) return undefined;
    return cached.searchQuery;
  }

  set(topicId: string, instanceId: string, models: TelegramModel[], searchQuery?: string): void {
    this.cache.set(topicId, { instanceId, models, searchQuery });
  }

  getSelection(selectionId: string, topicId: string, instanceId: string): TelegramModel | undefined {
    const selection = this.selections.get(selectionId);
    if (!selection || selection.topicId !== topicId || selection.instanceId !== instanceId) return undefined;
    return selection.model;
  }

  formatPage(
    models: TelegramModel[],
    page: number,
    searchQuery: string | undefined,
    topicId: string,
    instanceId: string
  ): { text: string; keyboard: InlineKeyboard } {
    const normalizedQuery = searchQuery?.trim().toLowerCase();
    const visibleModels = filterList(models, normalizedQuery, model => [
      model.providerId, model.providerName, model.modelId, model.modelName
    ]);
    const { items: pageModels, start } = paginate(visibleModels, page, this.pageSize);
    const title = normalizedQuery
      ? `Models matching "${searchQuery?.trim()}" (page ${page + 1})`
      : `Available models (page ${page + 1})`;
    const text = pageModels.length
      ? `${title}:\n${pageModels.map(model =>
        `${model.providerId}/${model.modelId} - ${model.modelName}`).join("\n")}`
      : normalizedQuery
        ? `No models match "${searchQuery?.trim()}".`
        : "No models are available.";
    const keyboard: InlineKeyboard = pageModels.map(model => [
      inlineButton(`Set ${model.modelName}`, this.createSelection(model, topicId, instanceId))
    ]);
    if (start + pageModels.length < visibleModels.length) {
      keyboard.push([inlineButton("Load next page", `amodel:${page + 1}`)]);
    }
    return { text, keyboard };
  }

  private createSelection(model: TelegramModel, topicId: string, instanceId: string): string {
    const selectionId = randomUUID();
    this.selections.set(selectionId, { topicId, instanceId, model });
    return `ams:${selectionId}`;
  }
}

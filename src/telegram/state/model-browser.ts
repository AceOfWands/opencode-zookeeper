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

export class ModelBrowser {
  private readonly pageSize = 10;
  private readonly cache = new ExpiringCache<string, CachedModelList>(100, 5 * 60 * 1000);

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

  getVisibleModel(
    models: TelegramModel[],
    page: number,
    localIndex: number,
    searchQuery?: string
  ): TelegramModel | undefined {
    const visibleModels = filterList(models, searchQuery?.trim().toLowerCase(), model => [
      model.providerId, model.providerName, model.modelId, model.modelName
    ]);
    return visibleModels[page * this.pageSize + localIndex];
  }

  formatPage(
    models: TelegramModel[],
    page: number,
    searchQuery?: string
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
    const keyboard: InlineKeyboard = pageModels.map((model, index) => [
      inlineButton(`Set ${model.modelName}`, `ams:${page}:${index}`)
    ]);
    if (start + pageModels.length < visibleModels.length) {
      keyboard.push([inlineButton("Load next page", `amodel:${page + 1}`)]);
    }
    return { text, keyboard };
  }
}

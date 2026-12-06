import { ExpiringCache } from "./expiring-cache.js";
import { paginate } from "../ui/list.js";
import { inlineButton } from "../ui/keyboard.js";
import type { InlineKeyboard } from "../ui/keyboard.js";
import type { OpenCodeProvider } from "../../opencode/client.js";

export interface ProviderAuthList {
  providers: OpenCodeProvider[];
  connected: string[];
  oauthProviders: string[];
}

interface CachedProviderList {
  instanceId: string;
  result: ProviderAuthList;
}

export class ProviderBrowser {
  private readonly pageSize = 10;
  private readonly cache = new ExpiringCache<string, CachedProviderList>(100, 5 * 60 * 1000);

  set(topicId: string, instanceId: string, result: ProviderAuthList): void {
    this.cache.set(topicId, { instanceId, result });
  }

  get(topicId: string, instanceId: string): ProviderAuthList | undefined {
    const cached = this.cache.get(topicId);
    if (!cached || cached.instanceId !== instanceId) return undefined;
    return cached.result;
  }

  formatPage(
    result: ProviderAuthList,
    page: number
  ): { text: string; keyboard: InlineKeyboard } {
    const oauthProviders = result.providers.filter(provider =>
      result.oauthProviders.includes(provider.id)
    );
    const { items, start } = paginate(oauthProviders, page, this.pageSize);
    const text = items.length
      ? `OAuth providers (page ${page + 1}):\n${items.map(provider =>
        `${provider.id} - ${provider.name}${result.connected.includes(provider.id) ? " (connected)" : ""}${result.oauthProviders.includes(provider.id) ? " (OAuth)" : ""}`
      ).join("\n")}`
      : "No OAuth providers are available.";
    const keyboard: InlineKeyboard = [];
    if (page > 0) {
      keyboard.push([inlineButton("Previous page", `aprovider:${page - 1}`)]);
    }
    if (start + items.length < oauthProviders.length) {
      keyboard.push([inlineButton("Load next page", `aprovider:${page + 1}`)]);
    }
    return { text, keyboard };
  }
}

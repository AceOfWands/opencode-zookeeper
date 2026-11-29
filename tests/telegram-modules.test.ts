import { describe, expect, it, vi } from "vitest";
import { CallbackRouter } from "../src/telegram/callbacks/router.js";
import { ExpiringCache } from "../src/telegram/state/expiring-cache.js";
import { filterList, paginate } from "../src/telegram/ui/list.js";

describe("Telegram reusable modules", () => {
  it("routes callback data to the matching registered prefix", async () => {
    const router = new CallbackRouter<[string]>();
    const handler = vi.fn(async () => {});
    router.registerPrefix("sessions:", handler);

    await expect(router.dispatch("sessions:next", "topic-1")).resolves.toBe(true);
    await expect(router.dispatch("models:next", "topic-1")).resolves.toBe(false);
    expect(handler).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledWith("topic-1");
  });

  it("expires cached interactive lists after the configured TTL", async () => {
    const cache = new ExpiringCache<string, { items: string[] }>(10, 10);
    cache.set("topic-1", { items: ["session"] });
    expect(cache.get("topic-1")).toEqual({ items: ["session"] });

    await new Promise(resolve => setTimeout(resolve, 30));
    expect(cache.get("topic-1")).toBeUndefined();
  });

  it("shares query filtering and page slicing for interactive lists", () => {
    const models = [
      { provider: "alpha", name: "One" },
      { provider: "beta", name: "Two" }
    ];
    const filtered = filterList(models, "TWO", model => [model.provider, model.name]);

    expect(paginate(filtered, 0, 1)).toEqual({ items: [models[1]], start: 0 });
  });
});

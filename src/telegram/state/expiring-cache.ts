import { LRUCache } from "lru-cache";

export class ExpiringCache<K extends {}, V extends {}> {
  private readonly cache: LRUCache<K, V>;

  constructor(max = 100, ttl = 5 * 60 * 1000) {
    this.cache = new LRUCache<K, V>({ max, ttl });
  }

  get(key: K): V | undefined {
    return this.cache.get(key);
  }

  set(key: K, value: V): void {
    this.cache.set(key, value);
  }
}

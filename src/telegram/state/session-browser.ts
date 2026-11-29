import { ExpiringCache } from "./expiring-cache.js";
import { paginate } from "../ui/list.js";
import type { Page } from "../ui/list.js";

export interface TelegramSession {
  id: string;
  title?: string;
  createdAt?: string | number;
  time?: { created?: number; updated?: number };
}

export interface SessionListResponse {
  data?: TelegramSession[];
  items?: TelegramSession[];
  sessions?: TelegramSession[];
  cursor?: { next?: string; previous?: string };
}

export interface CachedSessionList {
  instanceId: string;
  sessions: TelegramSession[];
  nextCursor?: string;
  previousCursor?: string;
  search?: string;
  deleteWidgetId?: string;
  deletedIds?: Set<string>;
}

export class SessionBrowser {
  private readonly pageSize = 10;
  private readonly cache = new ExpiringCache<string, CachedSessionList>(100, 5 * 60 * 1000);

  get(topicId: string, instanceId: string): CachedSessionList | undefined {
    const cached = this.cache.get(topicId);
    if (!cached || cached.instanceId !== instanceId) return undefined;
    return cached;
  }

  set(topicId: string, cached: CachedSessionList): void {
    this.cache.set(topicId, cached);
  }

  async loadUntilPage(
    cached: CachedSessionList,
    page: number,
    loadSessions: (cursor: string, search?: string) => Promise<SessionListResponse>
  ): Promise<void> {
    const start = page * this.pageSize;
    while (start >= cached.sessions.length && cached.nextCursor) {
      const response = await loadSessions(cached.nextCursor, cached.search);
      const sessions = response.data ?? response.items ?? response.sessions ?? [];
      const knownIds = new Set(cached.sessions.map(session => session.id));
      for (const session of sessions) {
        if (!knownIds.has(session.id)) {
          cached.sessions.push(session);
          knownIds.add(session.id);
        }
      }
      cached.nextCursor = response.cursor?.next;
      cached.previousCursor = response.cursor?.previous;
    }
  }

  getPage(cached: CachedSessionList, page: number): Page<TelegramSession> {
    return paginate(cached.sessions, page, this.pageSize);
  }

  getSession(cached: CachedSessionList, page: number, index: number): TelegramSession | undefined {
    return cached.sessions[page * this.pageSize + index];
  }

  formatSessionTime(session: Pick<TelegramSession, "createdAt" | "time">): string {
    const timestamp = typeof session.createdAt === "number" ? session.createdAt
      : typeof session.createdAt === "string" ? Date.parse(session.createdAt)
      : session.time?.created;
    if (!timestamp || !Number.isFinite(timestamp)) return "date unavailable";
    const milliseconds = timestamp < 1_000_000_000_000 ? timestamp * 1000 : timestamp;
    return new Date(milliseconds).toISOString().replace("T", " ").replace(".000Z", " UTC");
  }
}

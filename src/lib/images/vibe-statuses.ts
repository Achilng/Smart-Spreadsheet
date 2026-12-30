import { getRowVibeStatus } from "../api";

const MAX_CONCURRENT_REQUESTS = 4;
const MAX_CACHED_STATUSES = 1000;

type Listener = (count: number | null) => void;
interface StatusRequest {
  rowId: number;
  listeners: Set<Listener>;
}

class VibeStatusLoader {
  readonly #cache = new Map<number, number | null>();
  readonly #pending = new Map<number, StatusRequest>();
  readonly #queue = new Set<StatusRequest>();
  #activeRequests = 0;

  subscribe(rowId: number, listener: Listener) {
    const cached = this.#cache.get(rowId);
    if (cached !== undefined) {
      this.#cache.delete(rowId);
      this.#cache.set(rowId, cached);
      listener(cached);
      return;
    }

    let request = this.#pending.get(rowId);
    if (!request) {
      request = { rowId, listeners: new Set() };
      this.#pending.set(rowId, request);
      this.#queue.add(request);
    }
    request.listeners.add(listener);
    this.#drain();
    return () => {
      request.listeners.delete(listener);
      if (!request.listeners.size && this.#queue.delete(request)) this.#pending.delete(rowId);
    };
  }

  /** 资料库内容变化后行 ID 可能复用，旧状态不得继续显示。 */
  clear(): void {
    this.#queue.clear();
    this.#cache.clear();
    this.#pending.clear();
  }

  #drain(): void {
    for (const request of this.#queue) {
      if (this.#activeRequests >= MAX_CONCURRENT_REQUESTS) break;
      this.#queue.delete(request);
      this.#activeRequests++;
      void this.#run(request);
    }
  }

  async #run(request: StatusRequest): Promise<void> {
    const { rowId, listeners } = request;
    try {
      const count = await getRowVibeStatus(rowId).catch(() => undefined);
      if (count === undefined || this.#pending.get(rowId) !== request) return;
      this.#cache.set(rowId, count);
      if (this.#cache.size > MAX_CACHED_STATUSES) this.#cache.delete(this.#cache.keys().next().value!);
      for (const listener of listeners) listener(count);
    } finally {
      if (this.#pending.get(rowId) === request) this.#pending.delete(rowId);
      this.#activeRequests--;
      this.#drain();
    }
  }
}

/** 全应用共享的 VIBE 引用数加载器（可见区限流 + LRU 缓存）。 */
export const vibeStatuses = new VibeStatusLoader();

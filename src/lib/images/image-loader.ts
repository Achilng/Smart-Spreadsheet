import { binaryBuffer } from "./binary";
import { useDisplayPressure, usePressure, type Pressure } from "./memory-pressure";

export { binaryBuffer };

interface CachedImage {
  url: string;
  bytes: number;
}

interface QueuedRequest {
  rowId: number;
  generation: number;
  promise: Promise<string>;
  resolve: (url: string) => void;
  reject: (error: unknown) => void;
  consumers: Set<symbol>;
  persistent: boolean;
}

type ImageFetcher = (rowId: number, ensureCurrent?: () => void) => Promise<ArrayBuffer | Blob>;
type Budget = readonly [requests: number, entries: number, mebibytes: number];
type Tier = "overview" | "compact" | "thumbnail" | "gallery" | "detail" | "original" | "material";
const budgets: Record<Tier, Record<Pressure, Budget>> = {
  overview: { normal: [24, 2400, 24], saving: [8, 800, 10], critical: [2, 160, 3] },
  compact: { normal: [16, 800, 24], saving: [6, 300, 10], critical: [2, 80, 3] },
  thumbnail: { normal: [6, 360, 64], saving: [2, 120, 24], critical: [3, 60, 10] },
  gallery: { normal: [2, 96, 96], saving: [1, 24, 24], critical: [1, 8, 8] },
  detail: { normal: [2, 8, 48], saving: [1, 4, 20], critical: [1, 2, 8] },
  original: { normal: [1, 1, 64], saving: [1, 1, 32], critical: [1, 0, 0] },
  material: { normal: [4, 144, 48], saving: [2, 48, 16], critical: [1, 16, 6] },
};

/**
 * 取消类失败（离开可视区域、缓存重置、请求过期）。
 * 与真实加载失败区分开：UI 对取消不应显示“不可用”，重新进入视口会自动重试。
 */
export class ImageLoadCancelled extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImageLoadCancelled";
  }
}

export function isImageLoadCancelled(error: unknown): boolean {
  return error instanceof ImageLoadCancelled;
}

export class ImageLoader {
  readonly #cache = new Map<number, CachedImage>();
  readonly #pending = new Map<number, QueuedRequest>();
  readonly #queue: QueuedRequest[] = [];
  readonly #fetch: ImageFetcher;
  readonly #supportsChunks: boolean;
  readonly #pins = new Map<number, number>();
  readonly #idle = new Set<number>();
  readonly #stopMonitoring: () => void;
  #maxConcurrentRequests = 1;
  #maxCachedUrls = 0;
  #maxBytes = 0;
  #cachedBytes = 0;
  readonly #mimeType: string | undefined;
  #activeRequests = 0;
  #generation = 0;
  #disposed = false;

  constructor(
    fetch: ImageFetcher,
    maxConcurrentRequests: number,
    maxCachedUrls: number,
    mimeType?: string,
    tier: Tier = "material",
  ) {
    this.#fetch = fetch;
    this.#supportsChunks = tier === "original" || tier === "detail" || tier === "gallery";
    this.#mimeType = mimeType;
    const visible = tier === "thumbnail" || tier === "gallery";
    const adapt = () => {
      const level = usePressure.getState();
      const limits = budgets[tier];
      // 仅后端受限时，缓存继续收紧，首屏请求仍按整机余量发出。
      const [requests] = limits[visible ? useDisplayPressure.getState() : level];
      const [, entries, mebibytes] = limits[level];
      this.#maxConcurrentRequests = Math.min(maxConcurrentRequests, requests);
      this.#maxCachedUrls = Math.min(maxCachedUrls, entries);
      this.#maxBytes = mebibytes * 1024 * 1024;
      this.#evict();
      this.#drain();
    };
    adapt();
    const stop = usePressure.subscribe(adapt);
    const stopDisplay = visible ? useDisplayPressure.subscribe(adapt) : null;
    this.#stopMonitoring = () => {
      stop();
      stopDisplay?.();
    };
  }

  pin(rowId: number): () => void {
    this.#idle.delete(rowId);
    this.#pins.set(rowId, (this.#pins.get(rowId) ?? 0) + 1);
    return () => {
      const remaining = (this.#pins.get(rowId) ?? 1) - 1;
      if (remaining) this.#pins.set(rowId, remaining);
      else {
        this.#pins.delete(rowId);
        if (this.#cache.has(rowId)) this.#idle.add(rowId);
      }
      this.#evict();
    };
  }

  cached(rowId: number): string | null {
    const cached = this.#cache.get(rowId);
    if (!cached) {
      return null;
    }
    if (this.#idle.delete(rowId)) this.#idle.add(rowId);
    return cached.url;
  }

  /** Discard only the decoded URL that failed, without flushing other images. */
  invalidate(rowId: number, expectedUrl: string): void {
    const cached = this.#cache.get(rowId);
    if (!cached || cached.url !== expectedUrl) return;
    URL.revokeObjectURL(cached.url);
    this.#cachedBytes -= cached.bytes;
    this.#cache.delete(rowId);
    this.#idle.delete(rowId);
  }

  remove(rowIds: ReadonlySet<number>): void {
    for (const rowId of rowIds) {
      const cached = this.#cache.get(rowId);
      if (cached) this.invalidate(rowId, cached.url);
      const pending = this.#pending.get(rowId);
      if (!pending) continue;
      this.#pending.delete(rowId);
      pending.reject(new ImageLoadCancelled("图片已删除"));
    }
    for (let index = this.#queue.length - 1; index >= 0; index--) {
      if (rowIds.has(this.#queue[index].rowId)) this.#queue.splice(index, 1);
    }
  }

  load(rowId: number, priority = false, signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) return Promise.reject(new ImageLoadCancelled("图片已离开可视区域"));
    if (this.#disposed) {
      return Promise.reject(new Error("图片加载器已关闭"));
    }
    const cached = this.cached(rowId);
    if (cached) {
      return Promise.resolve(cached);
    }
    const pending = this.#pending.get(rowId);
    if (pending) {
      return this.#subscribe(pending, signal);
    }

    let resolveRequest!: (url: string) => void;
    let rejectRequest!: (error: unknown) => void;
    const promise = new Promise<string>((resolve, reject) => {
      resolveRequest = resolve;
      rejectRequest = reject;
    });
    const request: QueuedRequest = {
      rowId,
      generation: this.#generation,
      promise,
      resolve: resolveRequest,
      reject: rejectRequest,
      consumers: new Set(),
      persistent: false,
    };
    this.#pending.set(rowId, request);
    if (priority) {
      this.#queue.unshift(request);
    } else {
      this.#queue.push(request);
    }
    const subscribed = this.#subscribe(request, signal);
    this.#drain();
    return subscribed;
  }

  // Each component owns its demand. Unmounting one copy must not cancel another
  // mounted copy, and queued requests with no remaining consumers never decode.
  #subscribe(request: QueuedRequest, signal?: AbortSignal): Promise<string> {
    if (!signal) {
      request.persistent = true;
      return request.promise;
    }
    const token = Symbol();
    request.consumers.add(token);
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        signal.removeEventListener("abort", abort);
        request.consumers.delete(token);
      };
      const abort = () => {
        cleanup();
        const error = new ImageLoadCancelled("图片已离开可视区域");
        reject(error);
        if (!request.persistent && request.consumers.size === 0) {
          const index = this.#queue.indexOf(request);
          if (index >= 0) {
            this.#queue.splice(index, 1);
            if (this.#pending.get(request.rowId) === request) this.#pending.delete(request.rowId);
            request.reject(error);
          }
        }
      };
      signal.addEventListener("abort", abort, { once: true });
      request.promise.then(url => { cleanup(); resolve(url); }, error => { cleanup(); reject(error); });
    });
  }

  retain(rowIds: ReadonlySet<number>): void {
    for (const rowId of rowIds) {
      this.cached(rowId);
    }
    const retained: QueuedRequest[] = [];
    for (const request of this.#queue.splice(0)) {
      if (rowIds.has(request.rowId) || request.consumers.size > 0) {
        retained.push(request);
      } else {
        this.#pending.delete(request.rowId);
        request.reject(new ImageLoadCancelled("缩略图已离开可视区域"));
      }
    }
    this.#queue.push(...retained);
  }

  dispose(): void {
    this.#disposed = true;
    this.#stopMonitoring();
    this.#pins.clear();
    this.#cachedBytes = 0;
    this.#generation += 1;
    for (const request of this.#queue.splice(0)) {
      request.reject(new ImageLoadCancelled("图片加载器已关闭"));
    }
    for (const image of this.#cache.values()) {
      URL.revokeObjectURL(image.url);
    }
    this.#cache.clear();
    this.#idle.clear();
    this.#pending.clear();
  }

  /** 清空缓存与排队请求；工作簿替换后行 ID 可能重复，必须丢弃旧图。 */
  clear(): void {
    this.#generation += 1;
    this.#cachedBytes = 0;
    for (const request of this.#queue.splice(0)) {
      request.reject(new ImageLoadCancelled("图片缓存已重置"));
    }
    for (const image of this.#cache.values()) {
      URL.revokeObjectURL(image.url);
    }
    this.#cache.clear();
    this.#idle.clear();
    this.#pending.clear();
  }

  #drain(): void {
    while (
      !this.#disposed &&
      this.#activeRequests < this.#maxConcurrentRequests &&
      this.#queue.length > 0
    ) {
      const request = this.#queue.shift();
      if (!request) {
        return;
      }
      this.#activeRequests += 1;
      void this.#run(request);
    }
  }

  #ensureCurrent(request: QueuedRequest): void {
    const current = this.#pending.get(request.rowId) === request;
    if (!current || this.#disposed || request.generation !== this.#generation
      || (!request.persistent && !request.consumers.size && !this.#pins.has(request.rowId))) {
      // 异步关闭旧资源之前解除订阅入口，重新打开同一行时使用新请求。
      if (current) this.#pending.delete(request.rowId);
      throw new ImageLoadCancelled("图片请求已过期");
    }
  }

  async #run(request: QueuedRequest): Promise<void> {
    try {
      const response = await (this.#supportsChunks
        ? this.#fetch(request.rowId, () => this.#ensureCurrent(request))
        : this.#fetch(request.rowId));
      this.#ensureCurrent(request);
      const blob = response instanceof Blob
        ? response
        : new Blob([binaryBuffer(response)], { type: this.#mimeType });
      const url = URL.createObjectURL(blob);
      this.#cache.set(request.rowId, { url, bytes: blob.size });
      if (!this.#pins.has(request.rowId)) this.#idle.add(request.rowId);
      this.#cachedBytes += blob.size;
      this.#evict(request.rowId);
      request.resolve(url);
    } catch (error) {
      request.reject(error);
    } finally {
      if (this.#pending.get(request.rowId) === request) {
        this.#pending.delete(request.rowId);
      }
      this.#activeRequests -= 1;
      this.#drain();
    }
  }

  #evict(delivering?: number): void {
    const limit = Math.max(this.#maxCachedUrls, this.#pins.size + Math.floor(this.#maxCachedUrls / 4));
    while (this.#cache.size > limit || this.#cachedBytes > this.#maxBytes) {
      const oldestRowId = this.#idle.values().next().value;
      if (oldestRowId === undefined || oldestRowId === delivering) return;
      const image = this.#cache.get(oldestRowId);
      if (image) this.invalidate(oldestRowId, image.url);
    }
  }
}

import type { RowRecord } from "../../lib/api";
import type { StoreApi } from "zustand";
import { usePressure } from "../../lib/images/memory-pressure";
import { errorText } from "../../lib/utils/format";
import { trimPageCache } from "../../lib/utils/page-cache";
import { createRequestQueue } from "../../lib/utils/request-queue";
import type { SectionSelection } from "./selection";
import { PAGE_SIZE, MAX_CACHED_ROW_PAGES } from "./library";

type PageLayout = Pick<RowRecord, "imageWidth" | "imageHeight">[];
const recordsByLayout = new WeakMap<PageLayout, RowRecord[]>();
const releasedRows = new WeakMap<PageLayout, WeakRef<RowRecord[]>>();
const pageLimit = () => ({ normal: MAX_CACHED_ROW_PAGES, saving: 4, critical: 3 })[usePressure.getState()];

export class SectionPages {
  readonly layout: ReadonlyMap<number, PageLayout>;

  constructor(layout: ReadonlyMap<number, PageLayout> = new Map()) {
    this.layout = layout;
  }

  get size() {
    let count = 0;
    for (const key of this.layout.values()) if (recordsByLayout.has(key)) count++;
    return count;
  }

  get(page: number) {
    const key = this.layout.get(page);
    return key && recordsByLayout.get(key);
  }

  private loadedLayouts() {
    return new Map([...this.layout].filter(([, key]) => recordsByLayout.has(key)));
  }

  withPage(page: number, rows: RowRecord[], visible?: ReadonlySet<number>) {
    const pages = page ? new Map(this.layout) : new Map<number, PageLayout>();
    const layout = rows.map(({ imageWidth, imageHeight }) => ({ imageWidth, imageHeight }));
    recordsByLayout.set(layout, rows);
    pages.set(page, layout);
    const pins = new Set([0, page]);
    for (const neighbour of visible ?? [page - 1, page + 1]) {
      if (pages.has(neighbour)) pins.add(neighbour);
    }
    if (!this.layout.has(page)) return new SectionPages(trimPageCache(pages, pins, pageLimit()));
    const next = new SectionPages(pages);
    next.releaseOffscreenRows(pins);
    return next;
  }

  releaseOffscreenRows(visible?: ReadonlySet<number>) {
    const limit = pageLimit();
    if (this.layout.size <= limit) return;
    const loaded = this.loadedLayouts();
    const pins = new Set([0]);
    for (const page of visible ?? []) if (loaded.has(page)) pins.add(page);
    trimPageCache(loaded, pins, limit);
    for (const [page, key] of this.layout) {
      if (loaded.has(page)) continue;
      const rows = recordsByLayout.get(key);
      if (!rows) continue;
      if (typeof WeakRef !== "undefined") releasedRows.set(key, new WeakRef(rows));
      recordsByLayout.delete(key);
    }
  }
}

export interface SectionMembers {
  pages: SectionPages;
  ids: ReadonlyMap<number, number[]>;
  totalCount: number;
  loading: boolean;
  errors: ReadonlyMap<number, string>;
  stale?: boolean;
  accessed?: number;
}

export function firstPage(data?: SectionMembers) {
  const rows = data?.pages.get(0);
  return data && !data.stale && rows?.length ? { rows, totalCount: data.totalCount } : undefined;
}

interface SectionState {
  members: Record<string, SectionMembers>;
  expanded: string[];
}

function limitSectionCache<State extends SectionState>(store: StoreApi<State>, visible: ReadonlyMap<string, ReadonlySet<number>>) {
  function trimClosed(current: State) {
    const expanded = new Set(current.expanded);
    const closed = Object.entries(current.members)
      .filter(([key, value]) => !expanded.has(key) && !value.loading)
      .sort(([, left], [, right]) => (right.accessed ?? 0) - (left.accessed ?? 0));
    let remaining = { normal: 1200, saving: 400, critical: 0 }[usePressure.getState()];
    let trimmed: Record<string, SectionMembers> | undefined;
    for (const [index, [key, value]] of closed.entries()) {
      const size = value.pages.size * PAGE_SIZE;
      if (value.stale || index >= 8 || size > remaining) {
        trimmed ??= { ...current.members };
        delete trimmed[key];
      } else {
        remaining -= size;
      }
    }
    if (trimmed) store.setState({ ...current, members: trimmed });
  }
  usePressure.subscribe(level => {
    const state = store.getState();
    if (level !== "normal") {
      for (const key of state.expanded) {
        const data = state.members[key];
        if (data && !data.stale) data.pages.releaseOffscreenRows(visible.get(key));
      }
    }
    trimClosed(state);
  });
  store.subscribe((current, previous) => {
    if (current.members !== previous.members || current.expanded !== previous.expanded) trimClosed(current);
  });
}

/** Request just the pages intersecting the grid, even after a jump to a distant position. */
export function createSectionPager<State extends SectionState>(
  store: StoreApi<State>,
  fetch: (key: string, offset: number, limit: number) => Promise<{ rows: RowRecord[]; totalCount: number }>,
) {
  let generation = 0, signature = "";
  const pending = new Map<string, { task: Promise<void>; mustLoad: boolean }>();
  const visible = new Map<string, ReadonlySet<number>>();
  const enqueue = createRequestQueue();
  limitSectionCache(store, visible);

  function write(key: string, value: SectionMembers) {
    store.setState(state => ({ ...state, members: { ...state.members, [key]: value } }));
  }

  function load(key: string, page = 0, mustLoad = true): Promise<void> {
    const current = store.getState().members[key];
    const request = generation;
    const token = JSON.stringify([key, page]);
    const running = pending.get(token);
    if (running) {
      if (mustLoad) running.mustLoad = true;
      return running.task;
    }
    if (current && !current.stale && current.pages.get(page)) return Promise.resolve();
    // Refresh page zero first to establish the new count. Keep the old grid
    // mounted during the request so edits don't collapse the scroll area.
    if (page === 0) write(key, {
      pages: current?.pages ?? new SectionPages(), ids: new Map(), totalCount: current?.totalCount ?? 0,
      loading: true, errors: new Map(), stale: true,
    });
    const task: Promise<void> = enqueue(
      () => {
        const entry = pending.get(token);
        if (entry?.task !== task) return false;
        if (entry.mustLoad || visible.get(key)?.has(page)) return true;
        pending.delete(token);
        return false;
      },
      () => {
        const data = store.getState().members[key];
        if (page && data && !data.stale) {
          // 只复用本轮布局里尚未被回收的页。刷新时先加载首页并替换整套布局。
          const layout = data.pages.layout.get(page);
          const rows = layout && releasedRows.get(layout)?.deref();
          if (rows) return Promise.resolve({ rows, totalCount: data.totalCount });
        }
        return fetch(key, page * PAGE_SIZE, PAGE_SIZE);
      },
    )
      .then(result => {
        const latest = store.getState().members[key];
        if (!result || request !== generation || !latest || (page && latest.stale)) return;
        const pages = latest.pages.withPage(page, result.rows, visible.get(key));
        const ids = new Map(page ? latest.ids : undefined);
        const errors = new Map(latest.errors);
        errors.delete(page);
        ids.set(page, result.rows.map(row => row.id));
        write(key, { pages, ids, totalCount: result.totalCount, loading: false, errors, accessed: performance.now() });
      }).catch(error => {
        const latest = store.getState().members[key];
        if (request !== generation || !latest) return;
        write(key, { ...latest, loading: false, errors: new Map(latest.errors).set(page, errorText(error)) });
      }).finally(() => { if (pending.get(token)?.task === task) pending.delete(token); });
    pending.set(token, { task, mustLoad: mustLoad || page === 0 });
    return task;
  }

  return {
    sync(next: string, force = false, clear = false): boolean {
      if (!force && signature === next) return false;
      signature = next;
      generation++;
      pending.clear();
      visible.clear();
      const state = store.getState();
      const members = clear ? {} : Object.fromEntries(state.expanded
        .filter(key => state.members[key])
        .map(key => [key, { ...state.members[key], loading: false, stale: true }]));
      store.setState({ ...state, members });
      return true;
    },
    load,
    show(key: string, pages: readonly number[]) {
      const active = new Set(pages);
      visible.set(key, active);
      const current = store.getState().members[key];
      if (!current?.errors.has(0)) {
        for (const page of active) {
          if (!current?.pages.get(page) && !current?.errors.has(page)) void load(key, page, false);
        }
      }
      return () => { if (visible.get(key) === active) visible.delete(key); };
    },
  };
}

/** Leave gaps for unseen pages so Shift selection can report missing images. */
export function sectionOrder(scope: SectionSelection["scope"], sections: { key: string; data?: SectionMembers; expanded: boolean }[]) {
  const offsets = new Map<string, number>();
  const ranges: { start: number; end: number; data: SectionMembers }[] = [];
  let end = 0;
  for (const { key, data, expanded } of sections) {
    if (!expanded || !data) continue;
    const start = end;
    offsets.set(key, start);
    end += data.totalCount;
    ranges.push({ start, end, data });
  }
  const selection: SectionSelection = {
    scope,
    indexOf(id) {
      for (const { start, data } of ranges) {
        for (const [page, ids] of data.ids) {
          const index = ids.indexOf(id);
          if (index >= 0) return start + page * PAGE_SIZE + index;
        }
      }
      return -1;
    },
    rowIdAt(index) {
      let low = 0, high = ranges.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (ranges[mid].end <= index) low = mid + 1;
        else high = mid;
      }
      const range = ranges[low];
      if (!range) return undefined;
      const local = index - range.start;
      return range.data.ids.get(Math.floor(local / PAGE_SIZE))?.[local % PAGE_SIZE];
    },
  };
  return { selection, offsets };
}

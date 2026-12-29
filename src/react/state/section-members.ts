import type { RowRecord } from "../../lib/api";
import type { StoreApi } from "zustand";
import { usePressure } from "../../lib/images/memory-pressure";
import { errorText } from "../../lib/utils/format";
import { trimPageCache } from "../../lib/utils/page-cache";
import { createRequestQueue } from "../../lib/utils/request-queue";
import type { SectionSelection } from "./selection";
import { PAGE_SIZE, MAX_CACHED_ROW_PAGES } from "./library";

export interface SectionMembers {
  pages: ReadonlyMap<number, RowRecord[]>;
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

export function limitClosedSections<State extends { members: Record<string, SectionMembers>; expanded: string[] }>(store: StoreApi<State>) {
  function trim(current: State) {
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
  usePressure.subscribe(() => trim(store.getState()));
  store.subscribe((current, previous) => {
    if (current.members !== previous.members || current.expanded !== previous.expanded) trim(current);
  });
}

/** Request just the pages intersecting the grid, even after a jump to a distant position. */
export function createSectionPager(adapter: {
  read: (key: string) => SectionMembers | undefined;
  write: (key: string, value: SectionMembers) => void;
  clear: (preserve: boolean) => void;
  fetch: (key: string, offset: number, limit: number) => Promise<{ rows: RowRecord[]; totalCount: number }>;
}) {
  let generation = 0, signature = "";
  const pending = new Map<string, { task: Promise<void>; required: boolean }>();
  const visible = new Map<string, ReadonlySet<number>>();
  const enqueue = createRequestQueue();

  function load(key: string, page = 0, required = true): Promise<void> {
    const current = adapter.read(key);
    const request = generation;
    const token = JSON.stringify([key, page]);
    const running = pending.get(token);
    if (running) {
      // A bookmark or retry can claim a queued viewport page. Once requested
      // explicitly, it must run even if the album scrolls away.
      if (required) running.required = true;
      return running.task;
    }
    if (current && !current.stale && current.pages.has(page)) return Promise.resolve();
    // Refresh page zero first to establish the new count. Keep the old grid
    // mounted during the request so edits don't collapse the scroll area.
    if (page === 0) adapter.write(key, {
      pages: current?.pages ?? new Map(), ids: new Map(), totalCount: current?.totalCount ?? 0,
      loading: true, errors: new Map(), stale: true,
    });
    const task: Promise<void> = enqueue(
      () => {
        const entry = pending.get(token);
        if (entry?.task !== task) return false;
        if (entry.required || visible.get(key)?.has(page)) return true;
        // Release the slot before the next layout can request this page again.
        pending.delete(token);
        return false;
      },
      () => adapter.fetch(key, page * PAGE_SIZE, PAGE_SIZE),
    )
      .then(result => {
        const latest = adapter.read(key);
        if (!result || request !== generation || !latest || (page && latest.stale)) return;
        const pages = new Map(page ? latest.pages : undefined);
        const ids = new Map(page ? latest.ids : undefined);
        const errors = new Map(latest.errors);
        errors.delete(page);
        pages.set(page, result.rows);
        ids.set(page, result.rows.map(row => row.id));
        const limit = { normal: MAX_CACHED_ROW_PAGES, saving: 4, critical: 3 }[usePressure.getState()];
        // An album can span more pages than the low-memory limit. Evicting a
        // displayed page would immediately request it again.
        const keep = new Set([0, page]);
        for (const neighbour of visible.get(key) ?? [page - 1, page + 1]) {
          if (pages.has(neighbour)) keep.add(neighbour);
        }
        trimPageCache(pages, keep, limit);
        adapter.write(key, { pages, ids, totalCount: result.totalCount, loading: false, errors, accessed: performance.now() });
      }).catch(error => {
        const latest = adapter.read(key);
        if (request !== generation || !latest) return;
        adapter.write(key, { ...latest, loading: false, errors: new Map(latest.errors).set(page, errorText(error)) });
      }).finally(() => { if (pending.get(token)?.task === task) pending.delete(token); });
    pending.set(token, { task, required: required || page === 0 });
    return task;
  }

  return {
    sync(next: string, force = false, clear = false): boolean {
      if (!force && signature === next) return false;
      signature = next;
      generation++;
      pending.clear();
      visible.clear();
      adapter.clear(!clear);
      return true;
    },
    load,
    show(key: string, pages: readonly number[]) {
      const active = new Set(pages);
      visible.set(key, active);
      const current = adapter.read(key);
      if (!current?.errors.has(0)) {
        for (const page of active) {
          if (!current?.pages.has(page) && !current?.errors.has(page)) void load(key, page, false);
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

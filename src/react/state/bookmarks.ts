import { create } from "zustand";
import type { RowQuery, DedupeMode } from "../../lib/api";
import { type BrowseRoute, useNavigation } from "./navigation";
import { useWorkspace } from "./workspace";
import { PAGE_SIZE, useLibrary, useRows } from "./library";
import { clusterLabel, orderedClusters, useDuplicates } from "./duplicates";
import { orderedGroups, useGroups } from "./groups";
import { notify } from "./notices";

export type Point = { key?: string; rowId?: number; index?: number };
export interface Bookmark {
  id: string;
  name: string;
  customName?: boolean;
  time: number;
  route: BrowseRoute;
  layout: "shelf" | "list";
  search: string;
  expanded: boolean;
  keys: string[];
  ids: number[];
}

type State = { items: Bookmark[]; active?: string; editing?: string; jumping: boolean };
export const useBookmarks = create<State>(() => ({ items: [], jumping: false }));
const directory = () => useLibrary.getState().snapshot?.dataDirectory;
const storageKey = () => "smart-spreadsheet.bookmarks.v1:" + directory();

function readBookmarks() {
  let items: Bookmark[] = [];
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey()) ?? "[]");
    if (Array.isArray(saved)) items = saved.filter(m => m?.route?.query && typeof m.name === "string"
      && Array.isArray(m.ids) && Array.isArray(m.keys) && (m.ids.length || m.keys.length))
      // Table bookmarks use the same ordered query and image IDs as the gallery.
      .map(m => m.route.view === "table" ? { ...m, route: { ...m.route, view: "gallery" } } : m);
  } catch { notify("无法读取这个图库的书签", "error"); }
  useBookmarks.setState({ items, active: undefined, editing: undefined, jumping: false });
}
export function watchBookmarks() {
  readBookmarks();
  const stop = useLibrary.subscribe((next, prev) => {
    if (next.snapshot?.dataDirectory !== prev.snapshot?.dataDirectory) readBookmarks();
  });
  const onStorage = (event: StorageEvent) => { if (event.key === storageKey()) readBookmarks(); };
  window.addEventListener("storage", onStorage);
  return () => { stop(); window.removeEventListener("storage", onStorage); };
}

function commit(items: Bookmark[], active?: string) {
  try {
    localStorage.setItem(storageKey(), JSON.stringify(items));
    useBookmarks.setState({ items, active, editing: undefined });
    return true;
  } catch {
    notify("书签未能保存，请检查本地存储空间", "error");
    return false;
  }
}

export function renameBookmark(id: string, name: string) {
  const { items, active } = useBookmarks.getState();
  if (name.trim()) commit(items.map(item => item.id === id ? { ...item, name: name.trim(), customName: true } : item), active);
}

function change(old: Bookmark | undefined, next: Bookmark | undefined) {
  const { items, active } = useBookmarks.getState();
  if (old && !items.includes(old)) return notify("书签已变化，请重新选择");
  const id = (next ?? old)!.id;
  const remaining = items.filter(m => m.id !== id);
  const newActive = next?.id ?? (active === id ? undefined : active);
  if (!commit(next ? [next, ...remaining] : remaining, newActive)) return;
  const library = directory();
  // Revert just this edit. A later move or rename must not be undone by an older toast.
  const unchanged = () => library === directory() && useBookmarks.getState().items.find(m => m.id === id) === next;
  notify(next ? (old ? "已移动书签" : "已添加书签") : "已删除书签", "success", [
    ...(!old ? [{ label: "重命名", run: () => { if (unchanged()) useBookmarks.setState({ editing: id }); } }] : []),
    { label: "撤销", run: () => {
      if (!unchanged()) return notify("书签已变更，无法撤销这次操作");
      const now = useBookmarks.getState();
      const rest = now.items.filter(m => m.id !== id);
      if (old) rest.push(old);
      commit(rest.sort((a, b) => b.time - a.time), now.active === newActive ? active : now.active);
    } },
  ]);
}

export function removeBookmark(item: Bookmark) { change(item, undefined); }

export function clearBookmarks(confirmed: Bookmark[]) {
  const { items, active } = useBookmarks.getState();
  const library = directory();
  if (!library || !items.length || items !== confirmed) {
    notify("书签已变化，请重新确认");
    return false;
  }
  const cleared: Bookmark[] = [];
  if (!commit(cleared)) return false;
  notify(`已清除 ${items.length} 个书签`, "success", [{ label: "撤销", run: () => {
    // Never restore a snapshot over later saves or into a different library.
    if (directory() !== library || useBookmarks.getState().items !== cleared) {
      return notify("书签已变更，无法撤销这次操作");
    }
    if (commit(items, active)) notify(`已恢复 ${items.length} 个书签`);
  } }]);
  return true;
}

export function albumOrder() {
  if (useWorkspace.getState().viewMode === "duplicates") {
    const { clusters, sortByCount, mode } = useDuplicates.getState();
    return orderedClusters(clusters, sortByCount, mode).map(c => ({ key: c.key, label: clusterLabel(c, mode) }));
  }
  const { visibleGroups, sortByCount, search, ungroupedCount } = useGroups.getState();
  const groups = orderedGroups(visibleGroups, sortByCount, search).map(g => ({ key: String(g.id), label: g.name }));
  if (ungroupedCount && "未分组".includes(search.trim())) groups.push({ key: "ungrouped", label: "未分组" });
  return groups;
}

export function bookmarkQuery(mark: Bookmark): [RowQuery, DedupeMode] {
  const { view, query, duplicateMode } = mark.route;
  const full = { ...query, limit: 1, offset: 0 };
  if (view === "group") return [{ ...full, dedupe: "none", groupView: false }, "none"];
  if (view === "duplicates") return [{ ...full, groupView: false }, duplicateMode];
  return [full, "none"];
}

export function currentPoint(): Point | undefined {
  const root = document.querySelector<HTMLElement>(".r-main-area :is(.r-section-list,.r-gallery)");
  if (!root) return;
  const bounds = root.getBoundingClientRect();
  const top = bounds.top;
  // Ignore overscan and prefer the first substantially visible row to a clipped sliver.
  const visible = [...root.querySelectorAll<HTMLElement>("[data-bookmark-row],[data-album-key]")].map(node => {
    const rect = node.getBoundingClientRect();
    return { node, rect, seen: Math.min(bounds.bottom, rect.bottom) - Math.max(top, rect.top) };
  }).filter(item => item.seen > 0).sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left);
  const readable = visible.filter(v => v.seen >= Math.min(v.rect.height * .5, 90));
  const first = readable[0] ?? visible[0];
  if (!first) return;
  const { dataset } = first.node;
  if (dataset.albumKey !== undefined) {
    // In a long expanded section the sticky header stays put as images scroll.
    const row = readable.find(v => v.node.dataset.bookmarkGroup === dataset.albumKey);
    if (!row) return { key: dataset.albumKey };
    return pointFromRow(row.node);
  }
  return pointFromRow(first.node);
}

function pointFromRow(node: HTMLElement): Point {
  return { key: node.dataset.bookmarkGroup, rowId: Number(node.dataset.bookmarkRow), index: Number(node.dataset.bookmarkIndex) };
}

const nearby = [0, 1, 2, 3, 4, 5, -1, -2, -3];
export function saveBookmark(point = currentPoint(), old?: Bookmark) {
  const view = useWorkspace.getState().viewMode;
  const groups = useGroups.getState(), duplicates = useDuplicates.getState(), rows = useRows.getState();
  const state = view === "duplicates" ? duplicates : groups;
  const grouped = view === "group" || view === "duplicates";
  if (!point || !directory() || view === "materials" || view === "promptDocs" || rows.loading || rows.refreshing
    || useNavigation.getState().restoring || useBookmarks.getState().jumping || (grouped && state.loading)) {
    return notify("当前没有可保存的位置，请等图片加载后再试");
  }
  const key = point.key ?? (grouped && state.layout === "shelf" ? state.expanded[0] : undefined);
  const order = grouped ? albumOrder() : [];
  const at = order.findIndex(album => album.key === key);
  if (grouped && at < 0) return notify("这个相册已不在列表中");
  const keys = grouped ? nearby.flatMap(delta => order[at + delta]?.key ? [order[at + delta].key] : []) : [];
  const pages = grouped ? state.members[key!]?.pages : rows.pages;
  const ids = point.index === undefined ? [] : nearby.flatMap(delta => {
    const index = point.index! + delta;
    const row = pages?.get(Math.floor(index / PAGE_SIZE))?.[index % PAGE_SIZE];
    return row ? [row.id] : [];
  });
  if (ids[0] !== point.rowId || !(ids.length || keys.length)) return notify("当前位置已变化，请重新选择");
  const route = { view, query: structuredClone(rows.query), groupSort: groups.sortByCount,
    duplicateMode: duplicates.mode, duplicateSort: duplicates.sortByCount };
  const title = point.rowId ? (grouped ? order[at].label.slice(0, 24) + " · " : "") + "#" + point.rowId : order[at].label;
  const same = useBookmarks.getState().items.find(item => item.route.view === view && item.keys[0] === keys[0] && item.ids[0] === ids[0]
    && (!grouped || item.layout === state.layout) && (view !== "duplicates" || item.route.duplicateMode === duplicates.mode)
    && JSON.stringify(item.route.query) === JSON.stringify(route.query));
  if (!old && same) {
    useBookmarks.setState({ active: same.id });
    return notify("这里已有书签「" + same.name + "」");
  }
  change(old, { id: old?.id ?? crypto.randomUUID(), customName: old?.customName,
    name: old?.customName ? old.name : title.slice(0, 60), time: Date.now(),
    route, keys, ids, layout: state.layout, search: view === "group" ? groups.search : "",
    expanded: grouped && state.expanded.includes(key!) });
}

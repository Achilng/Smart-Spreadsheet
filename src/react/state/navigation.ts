import { create } from "zustand";
import { getRowIndex, getRowsByIds } from "../../lib/api";
import { createNavigationHistory } from "../../lib/utils/navigation-history";
import { viewLabel } from "../../lib/utils/view-modes";
import { errorText } from "../../lib/utils/format";
import { defaultFilters, hasActiveFilters, browsingScrollSnapshot, registerQueryNavigation, reloadRows, switchViewQuery, useLibrary, useRows } from "./library";
import { useWorkspace } from "./workspace";
import { clearSelection, selectedCount, useSelection } from "./selection";
import { notify } from "./notices";
import { loadGroupMembers, syncGroups, useGroups } from "./groups";
import { loadClusterMembers, syncDuplicates, useDuplicates } from "./duplicates";

const route = () => ({ view: useWorkspace.getState().viewMode, query: structuredClone(useRows.getState().query), groupSort: useGroups.getState().sortByCount, duplicateMode: useDuplicates.getState().mode, duplicateSort: useDuplicates.getState().sortByCount });
const position = () => ({ scroll: browsingScrollSnapshot(), activeId: useRows.getState().activeRow?.id ?? null,
  detailOpen: useWorkspace.getState().detailOpen, cardSize: useWorkspace.getState().galleryCardSize, rowHeight: useWorkspace.getState().tableRowHeight, groups: { expanded: [...useGroups.getState().expanded], layout: useGroups.getState().layout, search: useGroups.getState().search }, duplicates: { expanded: [...useDuplicates.getState().expanded], layout: useDuplicates.getState().layout } });
export type BrowseRoute = ReturnType<typeof route>;
type Route = BrowseRoute;
type Entry = { route: Route; position: ReturnType<typeof position> };
const history = createNavigationHistory<Route, ReturnType<typeof position>>();
type Arrival = { id: number; returnLabel: string };
export const useNavigation = create<{ back: string; forward: string; restoring: boolean; token: number; arrival: Arrival | null }>(() => ({ back: "", forward: "", restoring: false, token: 0, arrival: null }));
let serial = 0;
let applyingRoute = false;
const label = (value: Route) => [viewLabel(value.view), value.query.search && `搜索：${value.query.search}`, value.query.tags.length && `Tag：${value.query.tags.join("、")}`].filter(Boolean).join(" · ");
// A checked set belongs to its original filters. Keep at most one return trip,
// never a copy of every large selection in the browser history.
let returnSelection: {
  selection: ReturnType<typeof useSelection.getState>;
  snapshot: ReturnType<typeof useLibrary.getState>["snapshot"];
  resetToken: number;
  version: number;
} | undefined;
const sync = () => {
  returnSelection = undefined;
  useNavigation.setState({ back: history.back ? label(history.back.route) : "", forward: history.forward ? label(history.forward.route) : "", arrival: null });
};

export function installNavigation(): () => void {
  history.reset({ route: route(), position: position() }); sync();
  const record = (searchSession?: number, savedPosition?: ReturnType<typeof position>) => {
    if (applyingRoute) return;
    const next = route();
    const previous = history.current?.route;
    if (JSON.stringify(previous) === JSON.stringify(next)) return;
    serial++;
    if (!useNavigation.getState().restoring) history.save(savedPosition ?? position());
    useNavigation.setState({ restoring: false });
    const searchOnly = previous && JSON.stringify({ ...previous, query: { ...previous.query, search: next.query.search } }) === JSON.stringify(next);
    history.record({ route: next, position: position() }, searchOnly && searchSession !== undefined ? `search:${searchSession}` : undefined); sync();
  };
  const unsubscribeQuery = registerQueryNavigation(record);
  const unsubscribeView = useWorkspace.subscribe((next, previous) => {
    if (next.viewMode !== previous.viewMode) {
      const leaving = position();
      switchViewQuery(previous.viewMode, next.viewMode, applyingRoute);
      record(undefined, leaving);
      clearSelection();
    }
  });
  const unsubscribeLibrary = useLibrary.subscribe((next, previous) => {
    if (next.snapshot?.dataDirectory !== previous.snapshot?.dataDirectory) {
      serial++; useNavigation.setState({ restoring: false });
      history.reset({ route: route(), position: position() }); sync();
    }
  });
  const unsubscribeGroups = useGroups.subscribe((next, previous) => { if (next.sortByCount !== previous.sortByCount) record(); });
  const unsubscribeDuplicates = useDuplicates.subscribe((next, previous) => { if (next.mode !== previous.mode || next.sortByCount !== previous.sortByCount) { record(); clearSelection(); } });
  return () => { unsubscribeQuery(); unsubscribeView(); unsubscribeLibrary(); unsubscribeGroups(); unsubscribeDuplicates(); serial++; useNavigation.setState({ restoring: false }); };
}

export async function navigateHistory(direction: -1 | 1): Promise<void> {
  if (useNavigation.getState().restoring || document.querySelector('[role="dialog"]')) return;
  if (!(direction === -1 ? history.back : history.forward)) return;
  const saved = direction === -1 ? returnSelection : undefined;
  const restoreChecks = saved && saved.version === useSelection.getState().version && saved.resetToken === useRows.getState().resetToken;
  history.save(position());
  const restored = await restoreEntry(history.go(direction)!);
  if (restored && restoreChecks && saved.snapshot === useLibrary.getState().snapshot && !useRows.getState().error && !selectedCount(useSelection.getState())) {
    useSelection.setState(state => ({ ...saved.selection, version: state.version + 1 }));
  }
}

let locating = 0;
export async function locateImage(id: number, inputStillCurrent?: () => boolean) {
  if (useNavigation.getState().restoring) return;
  const request = ++locating;
  const origin = serial;
  const current = () => request === locating && origin === serial && (inputStillCurrent?.() ?? true);
  const source = route();
  const { sort, search } = source.query;
  try {
    // Enter can precede the debounced search. A missing number stays a normal text search.
    if (inputStillCurrent && useRows.getState().numberHit?.id !== id) {
      if (!(await getRowsByIds([id])).length || !current()) return;
    }
    const index = await getRowIndex(id, sort);
    if (!current()) return;
    if (index < 0) throw new Error("图片已不存在");
    const next = position();
    if (inputStillCurrent && useRows.getState().refreshing) next.activeId = null;
    const selection = useSelection.getState();
    const snapshot = useLibrary.getState().snapshot;
    history.save(next);
    const entry: Entry = {
      route: { ...source, view: "gallery", query: { ...defaultFilters, sort } },
      position: { ...next, activeId: id, detailOpen: true, scroll: {
        positions: [], filtered: false, unfilteredPositions: null, unfilteredRanges: null,
        ranges: [["gallery", { first: index, last: index, anchor: { index, offset: 0, center: true } }]],
      } },
    };
    history.record(entry, undefined, true);
    if (!await restoreEntry(entry) || useRows.getState().error) return;
    if (selectedCount(selection) && !selectedCount(useSelection.getState())) {
      returnSelection = { selection, snapshot, resetToken: useRows.getState().resetToken, version: useSelection.getState().version };
    }
    const arrival = { id, returnLabel: search.trim() ? "返回搜索结果" : hasActiveFilters(source.query) ? "返回筛选结果" : "返回原位置" };
    useNavigation.setState({ arrival });
    setTimeout(() => {
      if (useNavigation.getState().arrival === arrival) useNavigation.setState({ arrival: null });
    }, 5000);
  } catch (error) {
    if (current()) notify(`无法定位 #${id}，${errorText(error)}`, "error");
  }
}

// A bookmark can move within the same query. Keep the origin as a separate
// history entry even when the only changes are the scroll offset and album.
export async function navigateBookmark(target: BrowseRoute, layout: "shelf" | "list", search: string, expanded: string[], index?: number) {
  if (useNavigation.getState().restoring) return false;
  history.save(position());
  const next = position();
  next.activeId = null;
  next.scroll.positions = [];
  next.scroll.ranges = index !== undefined && (target.view === "gallery" || target.view === "table")
    ? [[target.view, { first: index, last: index, anchor: { index, offset: -16 } }]] : [];
  next.scroll.unfilteredPositions = null;
  next.scroll.unfilteredRanges = null;
  next.scroll.filtered = hasActiveFilters(target.query);
  if (target.view === "duplicates") next.duplicates = { layout, expanded };
  if (target.view === "group") next.groups = { layout, search, expanded };
  const entry = { route: target, position: next };
  history.record(entry, undefined, true);
  return restoreEntry(entry);
}

async function restoreEntry(entry: Entry) {
  const current = ++serial;
  useNavigation.setState(state => ({ restoring: true, token: state.token + 1 }));
  clearSelection();
  applyingRoute = true;
  useWorkspace.setState({ viewMode: entry.route.view, detailOpen: entry.position.detailOpen, galleryCardSize: entry.position.cardSize, tableRowHeight: entry.position.rowHeight });
  useRows.setState({ query: structuredClone(entry.route.query), activeRow: null });
  useGroups.setState({ sortByCount: entry.route.groupSort });
  useDuplicates.setState({ mode: entry.route.duplicateMode, sortByCount: entry.route.duplicateSort });
  applyingRoute = false;
  try { localStorage.setItem("smart-spreadsheet.image-sort", entry.route.query.sort); } catch { /* Session navigation still works. */ }
  sync();
  try {
    const [, rows] = await Promise.all([reloadRows({ navigation: entry.position.scroll, keepActive: true }), entry.position.activeId === null ? Promise.resolve([]) : getRowsByIds([entry.position.activeId])]);
    if (current !== serial) return;
    await syncGroups(); syncDuplicates();
    if (current !== serial) return;
    useGroups.setState({ expanded: [...entry.position.groups.expanded], layout: entry.position.groups.layout, search: entry.position.groups.search });
    useDuplicates.setState({ expanded: [...entry.position.duplicates.expanded], layout: entry.position.duplicates.layout });
    // The viewport will request any additional pages at the restored offset.
    if (entry.route.view === "group") {
      await Promise.all(entry.position.groups.expanded.map(key => loadGroupMembers(key)));
    } else if (entry.route.view === "duplicates") {
      await Promise.all(entry.position.duplicates.expanded.map(key => loadClusterMembers(key)));
    }
    if (current === serial && !useRows.getState().activeRow) useRows.setState({ activeRow: rows[0] ?? null });
    return current === serial;
  } catch (error) { if (current === serial) notify(`恢复浏览状态失败：${errorText(error)}`, "error"); }
  finally { if (current === serial) useNavigation.setState({ restoring: false }); }
}

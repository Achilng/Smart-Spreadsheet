import { create } from "zustand";
import { getRowsByIds } from "../../lib/api";
import { createNavigationHistory } from "../../lib/utils/navigation-history";
import { viewLabel } from "../../lib/utils/view-modes";
import { errorText } from "../../lib/utils/format";
import { hasActiveFilters, browsingScrollSnapshot, registerQueryNavigation, reloadRows, switchViewQuery, useLibrary, useRows } from "./library";
import { useWorkspace } from "./workspace";
import { clearSelection } from "./selection";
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
export const useNavigation = create<{ back: string; forward: string; restoring: boolean; token: number }>(() => ({ back: "", forward: "", restoring: false, token: 0 }));
let serial = 0;
let applyingRoute = false;
const label = (value: Route) => [viewLabel(value.view), value.query.search && `搜索：${value.query.search}`, value.query.tags.length && `Tag：${value.query.tags.join("、")}`].filter(Boolean).join(" · ");
const sync = () => useNavigation.setState({ back: history.back ? label(history.back.route) : "", forward: history.forward ? label(history.forward.route) : "" });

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
  history.save(position());
  await restoreEntry(history.go(direction)!);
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

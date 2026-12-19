import { browseGroupMembers, loadGroups, useGroups } from "./groups";
import { getDedupeClusterMembers, listDedupeClusters, type RowPage } from "../../lib/api";
import { duplicateQueryArgs, useDuplicates } from "./duplicates";
import { defaultFilters, setQuery, useLibrary, useRows } from "./library";
import { materializeSelection, selectAllFiltered, setExplicitSelection, useSelection } from "./selection";
import { useWorkspace } from "./workspace";

/** A fixed result set can include rows outside the previous view or its deduplication. */
export function showOnlyImages(rowIds: number[]): void {
  const { viewMode, setView } = useWorkspace.getState();
  if (viewMode !== "gallery" && viewMode !== "table") setView("gallery");
  const { sort, tagMode } = useRows.getState().query;
  setQuery({ ...defaultFilters, sort, tagMode, filters: [{ type: "selectedImages", rowIds }] });
  setExplicitSelection(rowIds);
}

export async function showOnlySelectedImages(): Promise<void> {
  const selection = useSelection.getState();
  if (!selection.filtered) {
    if (selection.ids.size) showOnlyImages([...selection.ids]);
    return;
  }
  const resolved = await materializeSelection();
  if (resolved.kind === "explicit" && resolved.rowIds.length) showOnlyImages(resolved.rowIds);
}

/** Enumerate collapsed sections too: the selection must match the whole view. */
export async function selectAllCurrentView(): Promise<void> {
  const mode = useWorkspace.getState().viewMode;
  if (mode === "materials" || mode === "promptDocs") return;
  if (mode !== "group" && mode !== "duplicates") return selectAllFiltered();
  // A selection may span many requests. Discard it if the user leaves the
  // album or changes the set of groups while enumeration is in flight.
  const signature = () => {
    const state = mode === "group" ? useGroups.getState() : useDuplicates.getState();
    return JSON.stringify([useWorkspace.getState().viewMode, useLibrary.getState().snapshot?.dataDirectory,
      useRows.getState().query, useRows.getState().resetToken, useSelection.getState().version,
      state.layout, state.layout === "shelf" ? state.expanded[0] : null, "search" in state ? state.search : state.mode]);
  };
  const before = signature(), ids = new Set<number>();
  const append = async (fetch: (offset: number) => Promise<RowPage>) => {
    for (let offset = 0; ; offset += 500) {
      if (signature() !== before) return;
      const page = await fetch(offset);
      for (const row of page.rows) ids.add(row.id);
      if (!page.hasMore || !page.rows.length) return;
    }
  };
  if (mode === "group") {
    await loadGroups();
    if (signature() !== before) return;
    const groups = useGroups.getState();
    if (groups.error) throw new Error(groups.error);
    const search = groups.search.trim().toLocaleLowerCase();
    const keys = groups.layout === "shelf" && groups.expanded.length ? [groups.expanded[0]] : [
      ...groups.visibleGroups.filter(group => group.name.toLocaleLowerCase().includes(search)).map(group => String(group.id)),
      ...(groups.ungroupedCount && "未分组".includes(search) ? ["ungrouped"] : []),
    ];
    for (const key of keys) await append(offset => browseGroupMembers(key, offset, 500));
  } else {
    const filters = duplicateQueryArgs();
    const duplicates = useDuplicates.getState();
    const opened = duplicates.layout === "shelf" ? duplicates.expanded[0] : undefined;
    const clusters = opened !== undefined ? [{ key: opened }] : await listDedupeClusters(...filters);
    for (const cluster of clusters) {
      const [dedupe, query] = filters;
      await append(offset => getDedupeClusterMembers(dedupe, cluster.key, query, offset, 500, query.sort));
    }
  }
  if (signature() === before) setExplicitSelection([...ids]);
}

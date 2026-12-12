import { create } from "zustand";
import { albumCovers, getDedupeClusterMembers, listDedupeClusters, setDedupeAlias, type DedupeCluster, type DedupeMode } from "../../lib/api";
import { errorText } from "../../lib/utils/format";
import { queryForView, useLibrary, useRows } from "./library";
import { createSectionPager, limitClosedSections, type SectionMembers } from "./section-members";
import { recordHistory } from "./history";
import { useWorkspace } from "./workspace";
import { notifyToolboxLibraryChanged } from "../../lib/windows/library-events";
import type { SortMode } from "../../lib/api";

export type DuplicateMode = Exclude<DedupeMode, "none">;
export const useDuplicates = create<{ mode: DuplicateMode; memberSort: SortMode; layout: "shelf" | "list"; sortByCount: boolean; clusters: DedupeCluster[]; expanded: string[]; members: Record<string, SectionMembers>; renderLimits: Record<string, number>; loading: boolean; error: string | null; version: number }>(() => ({ mode: "artists", memberSort: "timeAsc", layout: "shelf", sortByCount: true, clusters: [], expanded: [], members: {}, renderLimits: {}, loading: false, error: null, version: 0 }));
limitClosedSections(useDuplicates);
const memberPager = createSectionPager({
  read: key => useDuplicates.getState().members[key],
  write: (key, value) => useDuplicates.setState(state => ({ members: { ...state.members, [key]: value } })),
  clear: preserve => useDuplicates.setState(state => ({ members: preserve ? Object.fromEntries(state.expanded.filter(key => state.members[key]).map(key => [key, { ...state.members[key], loading: false, stale: true }])) : {} })),
  fetch: (key, offset, limit) => {
    const [mode, ...filters] = duplicateQueryArgs();
    return getDedupeClusterMembers(mode, key, ...filters, offset, limit, useDuplicates.getState().memberSort);
  },
});
let listGeneration = 0;
let directory: string | null | undefined;
let memberMode: DuplicateMode | undefined;
export function duplicateQueryArgs(): Parameters<typeof listDedupeClusters> {
  return [useDuplicates.getState().mode, { ...queryForView("duplicates"), groupView: false, offset: 0, limit: 1 }];
}
export function syncDuplicates(force = false): void {
  const nextDirectory = useLibrary.getState().snapshot?.dataDirectory;
  const changedDirectory = directory !== nextDirectory;
  const active = useWorkspace.getState().viewMode === "duplicates";
  const next = JSON.stringify([nextDirectory, active, useRows.getState().resetToken, ...duplicateQueryArgs(), useDuplicates.getState().memberSort]);
  const changedMode = memberMode !== useDuplicates.getState().mode;
  if (!memberPager.sync(next, force, changedDirectory || changedMode || !active)) return;
  directory = nextDirectory;
  memberMode = useDuplicates.getState().mode;
  useDuplicates.setState(state => ({ renderLimits: {}, version: state.version + 1, ...(changedDirectory ? { clusters: [], expanded: [] } : {}) }));
  if (!active) {
    listGeneration++;
    useDuplicates.setState({ clusters: [], loading: false, error: null });
    return;
  }
  void loadClusters();
  for (const key of useDuplicates.getState().expanded) void loadClusterMembers(key);
}
export const invalidateDuplicates = () => syncDuplicates(true);
export function setDuplicateMemberSort(memberSort: SortMode): void {
  if (useDuplicates.getState().memberSort === memberSort) return;
  useDuplicates.setState({ memberSort });
  syncDuplicates();
}
export function setDuplicateMode(mode: DuplicateMode): void {
  if (useDuplicates.getState().mode === mode) return;
  useDuplicates.setState({ mode, expanded: [], clusters: [] }); syncDuplicates(true);
}
export async function loadClusters(): Promise<void> {
  const request = ++listGeneration;
  useDuplicates.setState(state => ({ loading: !state.clusters.length, error: null }));
  try {
    const clusters = await listDedupeClusters(...duplicateQueryArgs());
    if (request === listGeneration) useDuplicates.setState(state => ({ clusters, expanded: state.expanded.filter(key => clusters.some(cluster => cluster.key === key)) }));
  } catch (error) { if (request === listGeneration) useDuplicates.setState({ error: errorText(error) }); }
  finally { if (request === listGeneration) useDuplicates.setState({ loading: false }); }
}
export const loadClusterMembers = memberPager.load;
export function loadClusterCovers(keys: string[]) {
  const [mode, query] = duplicateQueryArgs();
  return albumCovers(query, mode, keys, useDuplicates.getState().memberSort);
}
export function toggleCluster(key: string): void {
  const state = useDuplicates.getState();
  const expanded = state.expanded.includes(key) ? state.expanded.filter(item => item !== key) : [...state.expanded, key];
  useDuplicates.setState({ expanded }); if (expanded.includes(key)) void loadClusterMembers(key);
}
export function clusterLabel(cluster: DedupeCluster, mode = useDuplicates.getState().mode): string { return cluster.alias || (mode === "vibes" ? `VIBE 组合 ${cluster.key.slice(0, 8)}` : cluster.key); }
export async function renameCluster(cluster: DedupeCluster, alias: string): Promise<void> {
  const mode = useDuplicates.getState().mode;
  await setDedupeAlias(mode, cluster.key, alias.trim());
  notifyToolboxLibraryChanged("main");
  recordHistory({ label: "重命名重复项", undo: async () => { await setDedupeAlias(mode, cluster.key, cluster.alias ?? ""); await loadClusters(); }, redo: async () => { await setDedupeAlias(mode, cluster.key, alias.trim()); await loadClusters(); } });
  await loadClusters();
}

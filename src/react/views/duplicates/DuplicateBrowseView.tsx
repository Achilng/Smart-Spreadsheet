import { useWorkspace } from "../../state/workspace";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, LayoutGrid, List } from "lucide-react";
import type { DedupeCluster } from "../../../lib/api";
import { errorText } from "../../../lib/utils/format";
import { orderedClusters, clusterLabel, loadClusterMembers, loadClusters, renameCluster, setDuplicateMode, showClusterPages, syncDuplicates, toggleCluster, useDuplicates } from "../../state/duplicates";
import { useLibrary, useRows } from "../../state/library";
import { clearSelection } from "../../state/selection";
import { runTask, useTasks } from "../../state/tasks";
import { Button, Input, Menu, Modal, Segmented, Select, type MenuItem } from "../../ui/controls";
import { FilterLayout, ImageActionsMenu, ImageFilterToggle } from "../CanvasHeader";
import { AlbumGallery } from "../Gallery";
import { SectionBrowseList, SectionList, SectionToolbar, type BrowseSection } from "../groups/SectionParts";
import { DuplicateAlbumShelf } from "./DuplicateAlbumShelf";
import { useAlbumTransition } from "../../ui/use-album-transition";
import "../groups/groups.css";

export function DuplicateBrowseView({ filtersOpen, onFilters }: { filtersOpen: boolean; onFilters: () => void }) {
  const motion = useAlbumTransition();
  const state = useDuplicates(), resetToken = useRows(value => value.resetToken), query = useRows(value => value.query), directory = useLibrary(value => value.snapshot?.dataDirectory), taskBusy = useTasks(value => value.busy);
  const [renaming, setRenaming] = useState<DedupeCluster | null>(null), [name, setName] = useState(""), [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  useEffect(() => { syncDuplicates(); }, [state.mode, resetToken, query, directory]);
  const shelf = state.layout === "shelf";
  const opened = shelf ? state.expanded[0] : undefined;
  const currentCluster = state.clusters.find(cluster => cluster.key === opened);
  const albumOpen = opened !== undefined;
  const positionKey = JSON.stringify(albumOpen ? ["duplicates", state.mode, "album", opened, query.sort] : ["duplicates", state.mode, state.layout, state.sortByCount, shelf ? null : query.sort]);
  const sorted = useMemo(() => orderedClusters(state.clusters, state.sortByCount, state.mode), [state.clusters, state.sortByCount, state.mode]);
  function clearActive() { clearSelection(); useRows.setState({ activeRow: null }); }
  const openAlbum = useCallback((key: string) => { void motion.navigate("enter", key, () => { clearSelection(); useRows.setState({ activeRow: null }); useDuplicates.setState({ expanded: [key] }); void loadClusterMembers(key); }, () => loadClusterMembers(key)); }, [motion.navigate]);
  function setLayout(layout: "shelf" | "list") { const update = () => { clearActive(); useDuplicates.setState({ layout, expanded: [] }); }; if (albumOpen && layout === "shelf") void motion.navigate("leave", opened, update); else update(); }
  const clusterActions = useCallback((cluster: DedupeCluster): MenuItem[] => {
    return [{ label: "重命名", disabled: taskBusy, action: () => { setRenaming(cluster); setName(cluster.alias ?? clusterLabel(cluster, state.mode)); setError(null); } }];
  }, [taskBusy, state.mode]);
  const sections = useMemo<BrowseSection[]>(() => {
    if (shelf) return [];
    const expanded = new Set(state.expanded);
    return sorted.map(cluster => ({ key: cluster.key, label: clusterLabel(cluster, state.mode),
      suffix: cluster.alias && state.mode !== "vibes" ? cluster.key : undefined,
      count: cluster.memberCount, expanded: expanded.has(cluster.key), data: state.members[cluster.key], items: clusterActions(cluster),
      onToggle: () => toggleCluster(cluster.key), onLoad: (page: number) => void loadClusterMembers(cluster.key, page),
    }));
  }, [shelf, sorted, state.mode, state.expanded, state.members, clusterActions]);
  async function rename() {
    if (!renaming || busy || taskBusy) return;
    setBusy(true); setError(null);
    try { await runTask("设置重复项别名", () => renameCluster(renaming, name)); setRenaming(null); }
    catch (cause) { setError(errorText(cause)); } finally { setBusy(false); }
  }
  return <div ref={motion.root} className={`r-section-view${albumOpen ? " r-group-album-detail" : ""}`}>
    {albumOpen ? <header className="r-page-head r-group-detail-header">
      <div className="r-group-detail-title"><Button variant="ghost" size="icon" aria-label="返回所有重复项" data-tooltip="返回所有重复项" onClick={() => setLayout("shelf")}><ArrowLeft size={20} /></Button><h1 className="r-page-title" data-tooltip={currentCluster ? clusterLabel(currentCluster) : opened}>{currentCluster ? clusterLabel(currentCluster) : opened}</h1>{currentCluster && <span className="r-page-count">{currentCluster.memberCount.toLocaleString()} 张</span>}</div>
      <div className="r-page-actions"><ImageFilterToggle filtersOpen={filtersOpen} onFilters={onFilters} />{currentCluster && <Menu label="重复项操作" items={clusterActions(currentCluster)} />}<ImageActionsMenu /></div>
    </header> : <>
      <header className="r-page-head"><div className="r-group-detail-title">
        <Button variant="ghost" size="icon" aria-label="返回图库" data-tooltip="返回图库" onClick={() => useWorkspace.getState().setView("gallery")}><ArrowLeft size={20} /></Button>
        <h1 className="r-page-title">重复项<span className="r-page-count" aria-label={`${state.clusters.length.toLocaleString()} 组重复项`}>{state.clusters.length.toLocaleString()}</span></h1></div><div className="r-page-actions"><ImageFilterToggle filtersOpen={filtersOpen} onFilters={onFilters} /><ImageActionsMenu /></div></header>
      <div className="r-page-toolbar"><Select pill label="重复项依据" value={state.mode} onChange={mode => { clearActive(); setDuplicateMode(mode); }} options={[["artists", "按画师串"], ["positivePrompt", "按正向提示词"], ["vibes", "按 VIBE 引用"]]} /><Select pill label="重复项顺序" value={state.sortByCount ? "count" : "name"} onChange={value => useDuplicates.setState({ sortByCount: value === "count" })} options={[["count", "按图片数排序"], ["name", "按名称排序"]]} /><span className="r-toolbar-spacer" /><Segmented label="重复项布局" value={shelf ? "shelf" : "list"} onChange={value => setLayout(value)} options={[{ value: "shelf", label: "书架", icon: <LayoutGrid size={14} /> }, { value: "list", label: "列表", icon: <List size={14} /> }]} /></div>
    </>}
    {(albumOpen || !shelf) && <SectionToolbar />}
    <FilterLayout>
    {state.loading && <p className="r-group-status" role="status">正在加载重复项…</p>}
    {state.error && <div className="r-group-status" role="alert"><p className="r-group-error">加载失败：{state.error}</p><Button onClick={() => void loadClusters()}>重试</Button></div>}
    {!state.loading && !state.error && !state.clusters.length && <p className="r-group-status">{state.mode === "vibes" ? "未找到共用同一组 VIBE 引用的图片。" : "未找到重复项（所有条目均唯一）。"}</p>}
    {albumOpen ? <AlbumGallery albumKey={opened} key={JSON.stringify([directory, positionKey])} positionKey={positionKey}
      data={state.members[opened]} scope="duplicates" onLoad={page => void loadClusterMembers(opened, page)}
      onVisiblePages={pages => showClusterPages(opened, pages)} /> :
    <SectionList key={`${directory}:${positionKey}`} positionKey={positionKey} loading={state.loading || state.expanded.some(key => !state.members[key] || state.members[key].loading)} version={state.version}>
      {shelf ? <DuplicateAlbumShelf clusters={sorted} mode={state.mode} version={state.version} onOpen={openAlbum} menuFor={clusterActions} /> : <SectionBrowseList sections={sections} scope="duplicates" showPages={showClusterPages} />}
    </SectionList>}
    </FilterLayout>
    <Modal open={Boolean(renaming)} onClose={() => setRenaming(null)} title="重命名重复项" description="自定义名称方便识别；留空可恢复原来的名称。" busy={busy} footer={<><Button disabled={busy} onClick={() => setRenaming(null)}>取消</Button><Button variant="primary" disabled={busy || taskBusy} onClick={() => void rename()}>保存</Button></>}><Input aria-label="重复项名称" value={name} disabled={busy} onChange={event => setName(event.target.value)} onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing) void rename(); }} />{error && <p role="alert" className="r-group-error">{error}</p>}</Modal>
  </div>;
}

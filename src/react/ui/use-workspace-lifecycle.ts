import { useEffect } from "react";
import { snapshotQueryFilters } from "../../lib/utils/library-query";
import { emitTo, listen } from "@tauri-apps/api/event";
import { getAppSnapshot } from "../../lib/api";
import type { MainStateChange } from "../../lib/windows/library-events";
import type { MultiSource } from "../../lib/windows/multi";
import { installCloseGuards, registerCloseGuard } from "../../lib/stores/close-guard";
import { installNavigation, navigateHistory } from "../state/navigation";
import { clearHistory, undoLastAction, redoLastAction } from "../state/history";
import { clearSelection, selectedCount, selectionDto, useSelection } from "../state/selection";
import { selectAllCurrentView } from "../state/view-selection";
import { useTasks } from "../state/tasks";
import { useMaterials } from "../state/materials";
import { useGalleryPick, startGalleryPick, finishGalleryPick } from "../state/gallery-pick";
import { useWorkspace } from "../state/workspace";
import { notify } from "../state/notices";
import { errorText } from "../../lib/utils/format";
import { hasFieldDrafts } from "./FieldEditor";
import { useLibrary, useRows } from "../state/library";
import { refreshLibrary } from "../state/library-changes";
import { connectLibrary, runStartupMaintenance, useMaintenance } from "../state/library-session";
import { listenDragDrop } from "../state/drop-import";
import { cancelPendingFileDrag } from "../state/file-drag";
import { requestDelete } from "../state/row-actions";
import { revealRow } from "../state/reveal-row";
import { syncGroups, useGroups } from "../state/groups";
import { syncDuplicates } from "../state/duplicates";
import { installAgentBridge } from "./agent-bridge";
import { takeComboExportRequest } from "../state/combo-export-request";


function groupScope() {
  const groups = useGroups.getState();
  return groups.layout === "shelf" ? groups.expanded[0] : undefined;
}

function multiSource(): MultiSource {
  if (selectedCount(useSelection.getState())) return { selected: true, selection: selectionDto() };
  const filters = snapshotQueryFilters(useRows.getState().query);
  const view = useWorkspace.getState().viewMode;
  const group = view === "group" ? groupScope() : undefined;
  let label: string | undefined;
  if (group !== undefined) {
    filters.filters.push(group === "ungrouped" ? { type: "group", operator: "isEmpty", groupId: null } : { type: "group", operator: "is", groupId: Number(group) });
    label = "当前分组里筛选出的图片";
  } else if (view === "group" && useGroups.getState().search) {
    label = "主窗口筛选结果（不按分组名称缩小范围）";
  } else if (view === "duplicates") {
    label = "主窗口筛选结果（不限于重复图片）";
  }
  return { selected: false, selection: { kind: "filtered", ...filters, excludedRowIds: [] }, label };
}

export function useWorkspaceLifecycle(): void {
  useEffect(() => {
    let disposed = false;
    let stopClose: (() => void) | undefined;
    const cleanups: (() => void)[] = [];
    const retain = (promise: Promise<() => void>) => { void promise.then(stop => { if (disposed) stop(); else cleanups.push(stop); }).catch(error => { if (!disposed) notify(`窗口同步不可用：${errorText(error)}`, "error"); }); };
    const stopNavigation = installNavigation();
    const stopGuard = registerCloseGuard(() => [useTasks.getState().busy ? `${useTasks.getState().label}正在进行中` : "", useMaintenance.getState().label ? "历史资料索引尚未完成，下次启动可继续" : "", hasFieldDrafts() ? "有未保存的图片编辑草稿" : ""].filter(Boolean).join("；") || null);
    const shareSelection = () => { void emitTo("toolbox", "main://selection-changed", { selection: selectionDto(), count: selectedCount(useSelection.getState()), filteredSelection: { kind: "filtered", ...snapshotQueryFilters(useRows.getState().query), excludedRowIds: [] } }).catch(() => {}); };
    const multiChanged = () => { void emitTo("multi", "multi://changed").catch(() => {}); };
    cleanups.push(useSelection.subscribe((next, previous) => {
      if (next.version !== previous.version) {
        shareSelection();
        if (selectedCount(next) || selectedCount(previous)) multiChanged();
      }
    }));
    cleanups.push(useRows.subscribe((next, previous) => {
      if (next.query !== previous.query) {
        shareSelection();
        if (next.query.sort === previous.query.sort) multiChanged();
      }
    }));
    cleanups.push(useGroups.subscribe((next, previous) => {
      if (useWorkspace.getState().viewMode !== "group" || selectedCount(useSelection.getState())) return;
      if ((previous.layout === "shelf" ? previous.expanded[0] : undefined) !== groupScope() || next.search !== previous.search) multiChanged();
    }));
    retain(listen<string>("multi://request-source", ({ payload: requestId }) => {
      if (!disposed) void emitTo("multi", "multi://source", { requestId, ...multiSource() }).catch(() => {});
    }));
    retain(listen("toolbox://request-selection", shareSelection));
    retain(listen<{ directory: string; enabled: boolean }>("settings://import-prefix", ({ payload }) => {
      const snapshot = useLibrary.getState().snapshot;
      if (snapshot && snapshot.dataDirectory === payload.directory) {
        useLibrary.setState({ snapshot: { ...snapshot, autoArtistPrefixOnImport: payload.enabled } });
      }
    }));
    retain(listen("toolbox://request-combo-source", () => { void emitTo("toolbox", "main://combo-source", takeComboExportRequest()).catch(() => {}); }));
    retain(listen<{ rowId: number }>("toolbox://open-row", event => { void revealRow(event.payload.rowId).catch(error => notify(`无法定位图片：${errorText(error)}`, "error")); }));
    retain(listen<{ sampleId: number; requestId: string }>("compare://pick-target", ({ payload }) => {
      if (disposed) return;
      if (useTasks.getState().busy || useMaterials.getState().editorOpen) {
        notify("请先完成当前操作，再到图库选择对比目标。");
        return;
      }
      startGalleryPick({ kind: "compare", sampleId: payload.sampleId, onFinish: row => {
        void emitTo("compare", "compare://pick-finished", { ...payload, row })
          .catch(error => notify(`无法返回对比窗口：${errorText(error)}`, "error"));
      } });
    }));
    // Serialize notifications so a slow refresh cannot overwrite a later switch.
    let updates = Promise.resolve();
    retain(listen<MainStateChange>("toolbox://app-state-changed", event => {
      updates = updates.then(async () => {
        if (disposed) return;
        clearHistory();
        if (event.payload === "libraryEdited") await refreshLibrary({ origin: "toolbox" });
        else { await connectLibrary(await getAppSnapshot()); void runStartupMaintenance(); notify(event.payload === "reset" ? "表格已重置，请重新导入数据。" : "数据目录已迁移，主窗口已重新连接。"); }
      }).catch(error => notify(`刷新资料库失败：${errorText(error)}`, "error"));
    }));
    // Background extraction refreshes without clearing selection or taking the foreground task lock.
    let llmTimer: ReturnType<typeof setTimeout> | undefined;
    let llmRefreshing = false, llmDirty = false;
    const refreshLlm = async () => {
      llmTimer = undefined;
      if (disposed) return;
      if (llmRefreshing || useTasks.getState().busy || hasFieldDrafts()) { llmTimer = setTimeout(() => void refreshLlm(), 1200); return; }
      llmRefreshing = true; llmDirty = false;
      try { await refreshLibrary({ preserveSelection: true }); }
      catch (error) { if (!disposed) notify(`刷新提取结果失败：${errorText(error)}`, "error"); }
      finally { llmRefreshing = false; if (llmDirty && !disposed && !llmTimer) llmTimer = setTimeout(() => void refreshLlm(), 1200); }
    };
    retain(listen("llm://library-changed", () => { llmDirty = true; if (!llmTimer && !llmRefreshing) llmTimer = setTimeout(() => void refreshLlm(), 1200); }));
    cleanups.push(() => clearTimeout(llmTimer));
    cleanups.push(listenDragDrop());
    cleanups.push(installAgentBridge());
    const syncSections = () => { const snapshot = useLibrary.getState().snapshot; if (snapshot?.dataDirectory && !snapshot.startupError) { void syncGroups(); syncDuplicates(); } };
    cleanups.push(useRows.subscribe((next, previous) => { if (next.resetToken !== previous.resetToken) syncSections(); }));
    cleanups.push(useLibrary.subscribe((next, previous) => { if (next.snapshot?.dataDirectory !== previous.snapshot?.dataDirectory) syncSections(); }));
    void installCloseGuards().then(stop => { if (disposed) stop(); else stopClose = stop; }).catch(error => { if (!disposed) notify(`无法安装窗口关闭保护：${errorText(error)}`, "error"); });
    const beforeUnload = (event: BeforeUnloadEvent) => { if (hasFieldDrafts() || useTasks.getState().busy) { event.preventDefault(); event.returnValue = ""; } };
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable="true"]') || event.isComposing || document.querySelector('[role="dialog"]')) return;
      if (event.altKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) { event.preventDefault(); if (!event.repeat) void navigateHistory(event.key === "ArrowLeft" ? -1 : 1); return; }
      if (["materials", "promptDocs"].includes(useWorkspace.getState().viewMode)) return;
      if (useGalleryPick.getState().pick) {
        if (event.key === "Escape") { event.preventDefault(); finishGalleryPick(); return; }
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") { event.preventDefault(); return; }
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") { event.preventDefault(); void (event.shiftKey ? redoLastAction() : undoLastAction()); }
      else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "y") { event.preventDefault(); void redoLastAction(); }
      else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") {
        event.preventDefault(); void selectAllCurrentView().catch(error => notify(`选择失败：${errorText(error)}`, "error"));
      } else if (event.key === "Delete" && !target?.closest('button, [role="menu"], [role="listbox"]')) {
        const count = selectedCount(useSelection.getState()), row = useRows.getState().activeRow;
        if (count || row) { event.preventDefault(); void requestDelete(count ? selectionDto() : { kind: "explicit", rowIds: [row!.id] }, count || 1); }
      }
      else if (event.key === "Escape") clearSelection();
    };
    const mouse = (event: MouseEvent) => { if (event.button === 3 || event.button === 4) { event.preventDefault(); if (event.type === "mouseup") void navigateHistory(event.button === 3 ? -1 : 1); } };
    const contextmenu = (event: MouseEvent) => { if (!(event.target instanceof Element && event.target.closest('input, textarea, [contenteditable="true"]'))) event.preventDefault(); };
    window.addEventListener("beforeunload", beforeUnload); window.addEventListener("keydown", keydown);
    for (const name of ["mousedown", "mouseup", "auxclick"] as const) window.addEventListener(name, mouse);
    window.addEventListener("contextmenu", contextmenu);
    return () => { disposed = true; stopClose?.(); stopGuard(); stopNavigation(); cleanups.forEach(stop => stop()); cancelPendingFileDrag(); window.removeEventListener("beforeunload", beforeUnload); window.removeEventListener("keydown", keydown); window.removeEventListener("contextmenu", contextmenu); for (const name of ["mousedown", "mouseup", "auxclick"] as const) window.removeEventListener(name, mouse); };
  }, []);
}

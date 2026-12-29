import { useState } from "react";
import { Upload } from "lucide-react";
import { applyPromptChanges, findReplacePrompt, prefixArtistTag, type PromptChanges, type RowSelection } from "../../lib/api";
import { errorText, formatCount } from "../../lib/utils/format";
import { closeRowAction, useRowActions } from "../state/row-actions";
import { cancelDropImport, confirmDropImport, useDropImport } from "../state/drop-import";
import { recordHistory } from "../state/history";
import { afterLibraryMutation } from "../state/library-changes";
import { useLibrary } from "../state/library";
import { useWorkspace } from "../state/workspace";
import { runTask, useTasks } from "../state/tasks";
import { Button, Input, Modal } from "../ui/controls";
import { DeleteRowsDialog } from "./DeleteRowsDialog";
import { TagAssignDialog } from "./TagAssignDialog";
import { ArtistRepresentativeDialog } from "./ArtistRepresentativeDialog";
import { GroupAssignDialog } from "./groups/GroupAssignDialog";
import "./row-actions.css";

export function RowActionDialogs() {
  const state = useRowActions();
  const request = state.request;
  return <>
    <ArtistRepresentativeDialog />
    {request?.kind === "tags" && <TagAssignDialog key={request.serial} selection={request.selection} count={request.count} onClose={closeRowAction} />}
    {request?.kind === "group" && <GroupAssignDialog key={request.serial} open selection={request.selection} onOpenChange={open => { if (!open) closeRowAction(); }} />}
    {request?.kind === "prompt" && <PromptEditDialog key={request.serial} selection={request.selection} count={request.count} onClose={closeRowAction} />}
    <DeleteRowsDialog />
    <DropImportDialog />
  </>;
}

function syncPromptChange(label: string, changes: PromptChanges): Promise<void> {
  const impact = () => ({ kind: "text" as const, rowIds: changes.rows.map(row => row.rowId) });
  const restore = async (reverse: boolean) => {
    await applyPromptChanges(changes, reverse);
    await afterLibraryMutation({ impact: impact() });
  };
  return afterLibraryMutation({
    impact: impact(),
    history: async () => {
      if (changes.rows.length) recordHistory({ label, undo: () => restore(true), redo: () => restore(false) });
    },
  });
}

export function PromptEditDialog({ selection, count, onClose }: { selection: RowSelection; count: number; onClose: () => void }) {
  const [tab, setTab] = useState<"replace" | "artist">("replace");
  const [find, setFind] = useState("");
  const [replacement, setReplacement] = useState("");
  const [artist, setArtist] = useState("");
  const [busy, setBusy] = useState(false);
  const taskBusy = useTasks(state => state.busy);
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function apply(): Promise<void> {
    if (busy || taskBusy || !(tab === "replace" ? find.trim() : artist.trim())) return;
    setBusy(true); setError(null); setResult(null);
    try {
      const label = tab === "replace" ? "批量替换提示词" : "批量修正画师前缀";
      await runTask(label, async () => {
        const directory = useLibrary.getState().snapshot?.dataDirectory;
        const response = tab === "replace" ? await findReplacePrompt(selection, find, replacement) : await prefixArtistTag(selection, artist.trim());
        if (directory !== useLibrary.getState().snapshot?.dataDirectory) return;
        setResult(tab === "replace" ? `已替换 ${formatCount(response.affectedRows)} 行` : `已修正 ${formatCount(response.affectedRows)} 行画师前缀`);
        if (response.affectedRows) await syncPromptChange(label, response.changes);
      });
    } catch (failure) { setError(errorText(failure)); }
    finally { setBusy(false); }
  }
  const disabled = busy || taskBusy;
  return <Modal open title={`编辑提示词（${formatCount(count)} 行）`} onClose={onClose} busy={busy} width={440}
    footer={<><Button disabled={busy} onClick={onClose}>关闭</Button><Button variant="primary" disabled={disabled || !(tab === "replace" ? find.trim() : artist.trim())} onClick={() => void apply()}>{busy ? "执行中…" : tab === "replace" ? "执行替换" : "修正前缀"}</Button></>}>
    <div className="r-row-edit-tabs" role="tablist" aria-label="提示词编辑方式"><Button role="tab" aria-selected={tab === "replace"} disabled={busy} onClick={() => { setTab("replace"); setError(null); setResult(null); }}>查找替换</Button><Button role="tab" aria-selected={tab === "artist"} disabled={busy} onClick={() => { setTab("artist"); setError(null); setResult(null); }}>修正画师前缀</Button></div>
    <div className="r-row-edit-fields" role="tabpanel">{tab === "replace" ? <>
      <label>查找<Input value={find} onChange={event => setFind(event.target.value)} placeholder="要替换的文本…" disabled={disabled} /></label>
      <label>替换为<Input value={replacement} onChange={event => setReplacement(event.target.value)} placeholder="替换后的文本（可为空）…" disabled={disabled} /></label>
    </> : <>
      <label>画师名（不带 artist:）<Input value={artist} onChange={event => setArtist(event.target.value)} placeholder="例如 parsley_f" disabled={disabled} onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); void apply(); } }} /></label>
      <p className="r-muted">只修正选中图片中完全匹配的该画师 tag；已带 artist: 的会跳过，支持 (tag:1.2)、花/方括号权重、0.7::tag 等格式。</p>
    </>}</div>
    {result && <p role="status" className="r-success">{result}</p>}{error && <p role="alert" className="r-field-error">{error}</p>}
  </Modal>;
}

export function DropImportDialog() {
  const state = useDropImport();
  const autoPrefix = useLibrary(store => store.snapshot?.autoArtistPrefixOnImport);
  const materials = useWorkspace(store => store.viewMode === "materials");
  return <><Modal open={state.open} onClose={cancelDropImport} busy={state.busy} title={`确定要导入以下 ${formatCount(state.paths.length)} 个项目吗？`} description="将追加导入到当前资料库。" width={480}
    footer={<><Button disabled={state.busy} onClick={cancelDropImport}>取消</Button><Button variant="primary" disabled={state.busy} onClick={() => void confirmDropImport()}>{state.busy ? state.jobCount > 1 ? `正在导入第 ${state.currentIndex}/${state.jobCount} 批…` : "导入中…" : "确认导入"}</Button></>}>
    {autoPrefix && <p className="r-row-prefix-hint">已开启自动画师前缀检查：导入完成后直接处理，不会再要求确认。</p>}
    {!!state.ignoredCount && <p className="r-field-error">另有 {formatCount(state.ignoredCount)} 个不支持的文件已被忽略（只支持 PNG、文件夹和 zip / 7z / rar）。</p>}
    <ul className="r-drop-paths">{state.paths.map(path => <li key={path} data-tooltip={path}>{path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? path}</li>)}</ul>
  </Modal>{state.dragging && <div className="r-native-drop-overlay" aria-live="polite"><Upload size={34} /><strong>{materials ? "松开以导入素材" : "松开以导入文件"}</strong><span>{materials ? "图片文件或文件夹" : "PNG 图片、文件夹或压缩包"}</span></div>}</>;
}

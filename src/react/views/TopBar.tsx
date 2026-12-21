import { useEffect, useRef, useState } from "react";
import { Bookmarks } from "./Bookmarks";
import { ArrowLeft, ArrowRight, CornerDownLeft, Crosshair, Grid2X2 } from "lucide-react";
import { useWorkspace } from "../state/workspace";
import { setQuery, useLibrary, useRows } from "../state/library";
import { errorText, formatCount } from "../../lib/utils/format";
import { openMultiWindow } from "../../lib/windows/multi";
import { Button, Hint, SearchField } from "../ui/controls";
import { WindowControls } from "../ui/WindowControls";
import { locateImage, navigateHistory, useNavigation } from "../state/navigation";
import { searchRowId } from "../../lib/utils/library-query";
import { useGalleryPick } from "../state/gallery-pick";
import { selectedCount, useSelection } from "../state/selection";
import { notify } from "../state/notices";
import { setMaterialSearch, useMaterials } from "../state/materials";
import { listenLlmProgress, useLlmProgress } from "../state/llm";

export function TopBar() {
  const llm = useLlmProgress(s => s.progress);
  useEffect(() => {
    let disposed = false; let stop: (() => void) | undefined;
    void listenLlmProgress().then(fn => { if (disposed) fn(); else stop = fn; }).catch(() => {});
    return () => { disposed = true; stop?.(); };
  }, []);
  const view = useWorkspace(state => state.viewMode);
  const total = useLibrary(state => state.snapshot?.library?.rowCount ?? 0);
  const selected = useSelection(selectedCount);
  const rowSearch = useRows(state => state.query.search);
  const materialSearch = useMaterials(state => state.search);
  const materialMode = view === "materials";
  const search = materialMode ? materialSearch : rowSearch;
  const navigation = useNavigation();
  const searchSession = useRef(0);
  const lastInput = useRef(0);
  const [input, setInput] = useState(search);
  const picking = useGalleryPick(state => !!state.pick);
  const numberHit = useRows(state => state.numberHit);
  const id = materialMode || picking ? null : searchRowId(input);
  const hit = numberHit?.id === id && input === search ? numberHit : null;
  const searchTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const composing = useRef(false);
  useEffect(() => { clearTimeout(searchTimer.current); setInput(search); }, [search, navigation.token, view]);
  useEffect(() => () => clearTimeout(searchTimer.current), []);
  const applySearch = (value: string) => {
    if (view !== useWorkspace.getState().viewMode) return;
    if (materialMode) setMaterialSearch(value); else setQuery({ search: value }, searchSession.current);
  };
  const commit = (value: string) => { clearTimeout(searchTimer.current); applySearch(value); searchSession.current++; };
  const schedule = (value: string) => {
    if (Date.now() - lastInput.current > 1500) searchSession.current++;
    lastInput.current = Date.now();
    clearTimeout(searchTimer.current); searchTimer.current = setTimeout(() => applySearch(value), 300);
  };
  return <header className="r-topbar" data-tauri-drag-region>
    <div className="r-topbar-start" data-tauri-drag-region>
      <div className="r-brand" data-tauri-drag-region><span data-tauri-drag-region>智能表格</span><small data-tauri-drag-region>{formatCount(total)} 张图片</small></div>
      <div className="r-history" role="group" aria-label="浏览历史">
        <Hint text={navigation.back ? `后退到 ${navigation.back}` : "没有可后退的浏览记录"}><Button variant="ghost" size="icon" disabled={!navigation.back || navigation.restoring} aria-label="后退" onClick={() => void navigateHistory(-1)}><ArrowLeft size={16} /></Button></Hint>
        <Hint text={navigation.forward ? `前进到 ${navigation.forward}` : "没有可前进的浏览记录"}><Button variant="ghost" size="icon" disabled={!navigation.forward || navigation.restoring} aria-label="前进" onClick={() => void navigateHistory(1)}><ArrowRight size={16} /></Button></Hint>
        <Bookmarks />
      </div>
    </div>
    {view === "promptDocs" ? <div data-tauri-drag-region /> : <SearchField placeholder={materialMode ? "搜索素材名称 / 文本内容…" : "搜索编号 / 文件名 / 提示词 / 画师…"} aria-label={materialMode ? "搜索素材名称和文本" : "搜索编号、文件名、提示词和画师"} value={input}
      data-tooltip={materialMode ? undefined : "输入数字优先显示同编号图片，输入 #202 只查编号。按回车在画廊中定位。"}
      endAction={hit && <button className="r-search-locate" type="button" disabled={navigation.restoring}
        data-tooltip={`${hit.outside ? `#${hit.id} 不在当前筛选范围内，` : ""}在完整画廊中定位 #${hit.id}（Enter）`}
        aria-label={`在画廊中定位 #${hit.id}`} onMouseDown={event => event.preventDefault()} onClick={() => void locateImage(hit.id)}>
        <Crosshair size={14} /><span>{hit.outside ? "在图库中定位" : `定位 #${hit.id}`}</span><CornerDownLeft size={12} />
      </button>}
      onChange={event => { setInput(event.target.value); if (!composing.current) schedule(event.target.value); }}
      onCompositionStart={() => { composing.current = true; clearTimeout(searchTimer.current); }}
      onCompositionEnd={event => { composing.current = false; schedule(event.currentTarget.value); }}
      onBlur={() => { if (!composing.current) commit(input); }}
      onKeyDown={event => {
        if (event.key !== "Enter" || composing.current || event.nativeEvent.isComposing || event.repeat) return;
        event.preventDefault();
        const field = event.currentTarget;
        commit(input);
        if (id !== null) void locateImage(id, () => field.isConnected && field.value === input);
      }}
      onClear={() => { setInput(""); commit(""); }} />}
    <div className="r-topbar-end" data-tauri-drag-region>{llm && (llm.running || llm.message) && <span className="r-llm-status" role="status" data-tooltip={llm.message || `正在进行 ${llm.inFlight} 个请求；详细任务在工具箱 → LLM提取`}>
      {llm.running ? `画风提取 ${llm.done} / ${llm.total}${llm.failed ? ` · 失败 ${llm.failed}` : ""}` : "LLM提取需要处理"}
    </span>}
      {!materialMode && view !== "promptDocs" && <Hint text={selected ? `用勾选的 ${formatCount(selected)} 张图做多维对比` : "没有勾选图片，将用当前筛选出的全部图片做多维对比"}>
        <Button className="r-open-multi" onClick={() => void openMultiWindow().catch(error => notify(`无法打开多维对比：${errorText(error)}`, "error"))}><Grid2X2 size={15} />多维对比</Button>
      </Hint>}
      <WindowControls /></div>
  </header>;
}

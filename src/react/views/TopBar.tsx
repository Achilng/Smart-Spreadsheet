import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Grid2X2, MessageCircle, PanelLeftClose, PanelLeftOpen, Toolbox } from "lucide-react";
import appIcon from "../../../src-tauri/icons/app-icon.svg";
import { useWorkspace } from "../state/workspace";
import { setQuery, useLibrary, useRows } from "../state/library";
import { errorText, formatCount } from "../../lib/utils/format";
import { openMultiWindow } from "../../lib/windows/multi";
import { openToolboxWindow } from "../../lib/windows/toolbox";
import { openAgentWindow } from "../../lib/api/agent";
import { Button, Hint, SearchField } from "../ui/controls";
import { WindowControls } from "../ui/WindowControls";
import { navigateHistory, useNavigation } from "../state/navigation";
import { selectedCount, useSelection } from "../state/selection";
import { notify } from "../state/notices";
import { setMaterialSearch, useMaterials } from "../state/materials";
import { listenLlmProgress, useLlmProgress } from "../state/llm";

export function TopBar({ compact, onToggleRail }: { compact: boolean; onToggleRail: () => void }) {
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
  const railLabel = compact ? "展开侧栏" : "收起侧栏";
  return <header className="r-topbar" data-tauri-drag-region>
    <div className="r-topbar-start" data-tauri-drag-region>
      <div className="r-brand" data-tauri-drag-region title={`图库共 ${formatCount(total)} 张图片`}>
        <img src={appIcon} alt="" draggable={false} /><span>智能表格</span>
      </div>
      <Hint text={railLabel}><Button variant="ghost" size="icon" aria-label={railLabel} aria-controls="album-navigation" aria-expanded={!compact} onClick={onToggleRail}>
        {compact ? <PanelLeftOpen /> : <PanelLeftClose />}
      </Button></Hint>
      <div className="r-history" role="group" aria-label="浏览历史">
        <Hint text={navigation.back ? `后退到 ${navigation.back}` : "没有可后退的浏览记录"}><Button variant="ghost" size="icon" disabled={!navigation.back || navigation.restoring} aria-label="后退" onClick={() => void navigateHistory(-1)}><ChevronLeft /></Button></Hint>
        <Hint text={navigation.forward ? `前进到 ${navigation.forward}` : "没有可前进的浏览记录"}><Button variant="ghost" size="icon" disabled={!navigation.forward || navigation.restoring} aria-label="前进" onClick={() => void navigateHistory(1)}><ChevronRight /></Button></Hint>
      </div>
    </div>
    {view === "promptDocs" ? <div data-tauri-drag-region /> : <SearchField placeholder={materialMode ? "搜索素材名称、文本" : "搜索文件名、提示词、画师"} aria-label={materialMode ? "搜索素材名称和文本" : "搜索文件名、提示词和画师"} value={input}
      onChange={event => { setInput(event.target.value); if (!composing.current) schedule(event.target.value); }}
      onCompositionStart={() => { composing.current = true; clearTimeout(searchTimer.current); }}
      onCompositionEnd={event => { composing.current = false; schedule(event.currentTarget.value); }}
      onBlur={() => { if (!composing.current) commit(input); }}
      onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing) commit(input); }}
      onClear={() => { setInput(""); commit(""); }} />}
    <div className="r-topbar-end" data-tauri-drag-region>{llm && (llm.running || llm.message) && <span className="r-llm-status" role="status" title={llm.message || `正在进行 ${llm.inFlight} 个请求；详细任务在工具箱 → LLM提取`}>
      {llm.running ? `画风提取 ${llm.done} / ${llm.total}${llm.failed ? ` · 失败 ${llm.failed}` : ""}` : "LLM提取需要处理"}
    </span>}
      <div className="r-window-tools" role="group" aria-label="工作区工具">
        {!materialMode && view !== "promptDocs" && <Hint text={selected ? `多维对比 · 已选 ${formatCount(selected)} 张` : "多维对比 · 当前筛选结果"}>
          <Button variant="ghost" size="icon" aria-label="多维对比" onClick={() => void openMultiWindow().catch(error => notify(`无法打开多维对比：${errorText(error)}`, "error"))}><Grid2X2 /></Button>
        </Hint>}
        <Hint text="整理助手"><Button variant="ghost" size="icon" aria-label="助手" disabled={!total} onClick={() => void openAgentWindow().catch(error => notify(`无法打开整理助手：${errorText(error)}`, "error"))}><MessageCircle /></Button></Hint>
        <Hint text="工具箱"><Button variant="ghost" size="icon" aria-label="工具箱" onClick={() => void openToolboxWindow().catch(error => notify(`无法打开工具箱：${errorText(error)}`, "error"))}><Toolbox /></Button></Hint>
      </div>
      <WindowControls /></div>
  </header>;
}

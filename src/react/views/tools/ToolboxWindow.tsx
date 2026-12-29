import { ConfirmationDialog } from "../../ui/ConfirmationDialog";
import { lazy, Suspense, useEffect, useRef, useState, type ComponentType } from "react";
import { Braces, CircleArrowUp, Combine, Database, FileOutput, FolderInput, ListFilter, Redo2, Search, ScanSearch, Settings2, Shuffle, Undo2, Workflow, type LucideIcon } from "lucide-react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { installCloseGuards, registerCloseGuard } from "../../../lib/stores/close-guard";
import { useLibrary } from "../../state/library";
import { useTasks } from "../../state/tasks";
import { clearHistory, redoLastAction, undoLastAction, useHistory } from "../../state/history";
import { reportToolboxStatus } from "../../state/tools/toolbox-status";
import { refreshToolboxSnapshot, useToolProgress } from "../../state/tools/library-actions";
import { notify } from "../../state/notices";
import { errorText } from "../../../lib/utils/format";
import { Button } from "../../ui/controls";
import { Notices } from "../../ui/Notices";
import { WindowControls } from "../../ui/WindowControls";
import { useRevealWindow } from "../../ui/reveal-window";
import ArtistPrefixTool from "./ArtistPrefixTool";
import StyleExtractionTool from "./StyleExtractionTool";

import ArtistGeneratorView from "./ArtistGeneratorView";
import ImportPreferences from "./ImportPreferences";
import DataManagementTool from "./DataManagementTool";
import LibraryMaintenanceTool from "./LibraryMaintenanceTool";
import AppUpdateTool from "./AppUpdateTool";
import JsonDedupeView from "./JsonDedupeView";
import ImageSearchTool from "./ImageSearchTool";
import ImageExportTool from "./ImageExportTool";
import "./toolbox.css";
const AutomationRulesTool = lazy(() => import("./AutomationRulesTool"));
const QuickEditTool = lazy(() => import("./QuickEditTool"));
const ComboExportTool = lazy(() => import("./ComboExportTool"));
type ToolId = "importPreferences" | "llmSettings" | "automationRules" | "quickEdit" | "styleExtraction" | "artistPrefix" | "artist" | "imageSearch" | "imageExport" | "comboExport" | "jsonDedupe" | "maintenance" | "data" | "update";
interface Tool { id: ToolId; label: string; description: string; group: string; requiresLibrary: boolean; icon: LucideIcon; component: ComponentType<{ active: boolean; settingsRequest?: number; updateRequest?: number; comboRequest?: number }>; fullBleed?: boolean }
const params = new URLSearchParams(location.search);
const settings = params.get("window") === "settings";
const title = settings ? "设置" : "工具箱";
const toolboxPages: Tool[] = [
  { id: "styleExtraction", label: "LLM提取", description: "本机后台提取画风，管理提取任务和结果", group: "常用工具", requiresLibrary: false, icon: Braces, component: StyleExtractionTool },
  { id: "automationRules", label: "自动规则", description: "编写导入后自动检查与整理规则", group: "常用工具", requiresLibrary: false, icon: Workflow, component: AutomationRulesTool, fullBleed: true },
  { id: "quickEdit", label: "快速整理", description: "按提示词组合批量打 Tag 或分组", group: "常用工具", requiresLibrary: true, icon: ListFilter, component: QuickEditTool },
  { id: "artistPrefix", label: "画师前缀修正", description: "根据库内已有 artist: 标注修正裸画师 Tag", group: "常用工具", requiresLibrary: true, icon: ScanSearch, component: ArtistPrefixTool },
  { id: "artist", label: "随机画师串", description: "从画师池随机生成 NovelAI 提示词", group: "常用工具", requiresLibrary: true, icon: Shuffle, component: ArtistGeneratorView },
  { id: "imageSearch", label: "以图搜图", description: "使用感知哈希查找库内相似图片", group: "常用工具", requiresLibrary: true, icon: Search, component: ImageSearchTool },
  { id: "imageExport", label: "导出工具", description: "导出主窗口选区或本地图片并按需清除元数据", group: "文件处理", requiresLibrary: false, icon: FileOutput, component: ImageExportTool },
  { id: "comboExport", label: "组合导出 JSON", description: "导出智绘姬预设、酒馆画风测试任务或负面", group: "文件处理", requiresLibrary: true, icon: Combine, component: ComboExportTool },
  { id: "jsonDedupe", label: "智绘姬 JSON 去重", description: "检查并清理重复预设", group: "文件处理", requiresLibrary: false, icon: Braces, component: JsonDedupeView },
];
const settingsPages: Tool[] = [
  { id: "importPreferences", label: "导入偏好", description: "设置新图片的导入方式", group: "偏好设置", requiresLibrary: false, icon: FolderInput, component: ImportPreferences },
  { id: "llmSettings", label: "AI 与模型", description: "配置模型渠道、自动提取和复用白名单", group: "偏好设置", requiresLibrary: false, icon: Braces, component: StyleExtractionTool },
  { id: "maintenance", label: "资料库维护", description: "感知哈希与失败图片目录", group: "资料库", requiresLibrary: true, icon: Settings2, component: LibraryMaintenanceTool },
  { id: "data", label: "数据管理", description: "迁移数据目录或重置资料库", group: "资料库", requiresLibrary: true, icon: Database, component: DataManagementTool },
  { id: "update", label: "应用更新", description: "从 GitHub Release 检查并安装新版本", group: "应用", requiresLibrary: false, icon: CircleArrowUp, component: AppUpdateTool },
];
const tools = settings ? settingsPages : toolboxPages;
const groups = [...new Set(tools.map(tool => tool.group))];
const isEditing = (target: EventTarget | null) => target instanceof HTMLElement && (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target.isContentEditable);

export function ToolboxWindow() {
  const [settingsRequest, setSettingsRequest] = useState(() => params.get("target") === "llmSettings" ? 1 : 0);
  const [updateRequest, setUpdateRequest] = useState(() => params.get("target") === "update" ? 1 : 0);
  const [comboRequest, setComboRequest] = useState(() => params.get("target") === "comboExport" ? 1 : 0);
  const [active, setActive] = useState<ToolId>(() => {
    if (settings) return settingsRequest ? "llmSettings" : updateRequest ? "update" : "importPreferences";
    if (comboRequest) return "comboExport";
    return params.get("target") === "imageExport" ? "imageExport" : "automationRules";
  });
  const [visited, setVisited] = useState<Set<ToolId>>(new Set());
  const library = useLibrary(), tasks = useTasks(), history = useHistory(), deferred = useRef(false), invalidateHistory = useRef(false);
  const hasLibrary = !!library.snapshot?.dataDirectory && !library.snapshot.startupError
    && (settings || (library.snapshot.library?.rowCount ?? 0) > 0);
  const definition = tools.find(tool => tool.id === active)!;
  useRevealWindow(library.loaded);
  useEffect(() => {
    void refreshToolboxSnapshot(); let disposed = false; const cleanups: (() => void)[] = [];
    const keep = (promise: Promise<() => void>) => void promise.then(fn => { if (disposed) fn(); else cleanups.push(fn); }).catch(error => { if (!disposed) notify(errorText(error), "error"); });
    const guard = registerCloseGuard(() => {
      if (useTasks.getState().busy || useHistory.getState().busy) return "还有后台任务正在进行";
      const progress = useToolProgress.getState(); if (progress.phash || progress.migration) return "资料库维护尚未完成";
      const count = useHistory.getState().undoCount; return count ? `关闭后将无法撤回本窗口的 ${count} 步批量修改` : null;
    });
    keep(installCloseGuards());
    if (settings) {
      keep(listen("toolbox://open-llm-settings", () => { setActive("llmSettings"); setSettingsRequest(value => value + 1); }));
      keep(listen("toolbox://open-update", () => { setActive("update"); setUpdateRequest(value => value + 1); }));
    } else {
      keep(reportToolboxStatus());
      keep(listen("toolbox://open-combo-export", () => { setActive("comboExport"); setComboRequest(value => value + 1); }));
      keep(listen("toolbox://open-image-export", () => { setActive("imageExport"); }));
    }
    keep(getCurrentWindow().onFocusChanged(({ payload }) => { if (payload) { if (useTasks.getState().busy) deferred.current = true; else void refreshToolboxSnapshot(); } }));
    keep(listen<string>("main://library-changed", event => {
      if (event.payload !== "toolbox") { clearHistory(); invalidateHistory.current = true; }
      if (useTasks.getState().busy) deferred.current = true; else { invalidateHistory.current = false; void refreshToolboxSnapshot(); }
    }));
    const keydown = (event: KeyboardEvent) => { if (settings || event.defaultPrevented || document.querySelector('[role="dialog"]') || isEditing(event.target) || !(event.ctrlKey || event.metaKey) || event.altKey) return; const key = event.key.toLocaleLowerCase(); if (key === "z") { event.preventDefault(); void (event.shiftKey ? redoLastAction() : undoLastAction()); } else if (key === "y" && !event.shiftKey) { event.preventDefault(); void redoLastAction(); } };
    const contextmenu = (event: MouseEvent) => { if (!isEditing(event.target)) event.preventDefault(); };
    window.addEventListener("keydown", keydown); window.addEventListener("contextmenu", contextmenu);
    return () => { disposed = true; guard(); cleanups.forEach(fn => fn()); window.removeEventListener("keydown", keydown); window.removeEventListener("contextmenu", contextmenu); };
  }, []);
  useEffect(() => { if (!tasks.busy && deferred.current) { deferred.current = false; if (invalidateHistory.current) { clearHistory(); invalidateHistory.current = false; } void refreshToolboxSnapshot(); } }, [tasks.busy]);
  useEffect(() => {
    if (!library.loaded) return;
    const fallback = settings ? "importPreferences" : "jsonDedupe";
    const next = definition.requiresLibrary && !hasLibrary ? fallback : active;
    if (next !== active) setActive(next);
    setVisited(current => current.has(next) ? current : new Set([...current, next]));
  }, [library.loaded, active, definition.requiresLibrary, hasLibrary]);
  return <>
    <div className="rt-window">
      <header className="rt-titlebar" data-tauri-drag-region>
        <div className="rt-brand" data-tauri-drag-region>{title} <small data-tauri-drag-region>智能表格</small></div>
        {!settings && <div className="rt-title-actions">
          <Button variant="ghost" disabled={!history.undoCount || history.busy || tasks.busy} data-tooltip={history.undoLabel ? `撤回：${history.undoLabel}（Ctrl+Z）` : "没有可撤回的操作"} onClick={() => void undoLastAction()}><Undo2 size={15} />撤回</Button>
          <Button variant="ghost" disabled={!history.redoCount || history.busy || tasks.busy} data-tooltip={history.redoLabel ? `重做：${history.redoLabel}（Ctrl+Y）` : "没有可重做的操作"} onClick={() => void redoLastAction()}><Redo2 size={15} />重做</Button>
        </div>}
        <WindowControls />
      </header>
      <div className="rt-body">
        <aside className="rt-nav">
          <nav aria-label={settings ? "设置分类" : "工具列表"}>
            {groups.map(group => <section key={group}>
              <h2>{group}</h2>
              {tools.filter(tool => tool.group === group).map(tool => <button key={tool.id}
                aria-current={active === tool.id ? "page" : undefined}
                disabled={tool.requiresLibrary && !hasLibrary}
                data-tooltip={tool.requiresLibrary && !hasLibrary ? "需要先在主窗口导入资料库" : tool.description}
                onClick={() => setActive(tool.id)}>
                <tool.icon size={17} strokeWidth={1.7} />{tool.label}
              </button>)}
            </section>)}
          </nav>
        </aside>
        <main className="rt-content">
          {!definition.fullBleed && <header key={active} className="rt-content-header"><h2>{definition.label}</h2></header>}
          <div className="rt-stack">
            {!library.loaded ? <div className="rt-empty" role="status">正在读取应用状态…</div> : tools.filter(tool => visited.has(tool.id)).map(tool =>
              <section key={tool.id} className={`rt-panel${tool.fullBleed ? " rt-full" : ""}`} hidden={tool.id !== active} aria-label={tool.label}>
                <Suspense fallback={<div className="rt-empty" role="status">正在加载工具…</div>}>
                  <tool.component key={library.snapshot?.dataDirectory ?? "unconfigured"} active={tool.id === active} settingsRequest={tool.id === "llmSettings" ? settingsRequest : undefined} updateRequest={tool.id === "update" ? updateRequest : undefined} comboRequest={tool.id === "comboExport" ? comboRequest : undefined} />
                </Suspense>
              </section>)}
          </div>
        </main>
      </div>
    </div>
    <ConfirmationDialog /><Notices />
  </>;
}
export default ToolboxWindow;

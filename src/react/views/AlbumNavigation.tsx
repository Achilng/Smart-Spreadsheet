import { forwardRef, type ComponentProps } from "react";
import { Layers, FileText, Folders, FolderInput, Images, Settings, Share, Wrench, type LucideIcon } from "lucide-react";
import { useWorkspace } from "../state/workspace";
import { useLibrary } from "../state/library";
import { useTasks } from "../state/tasks";
import { useSelection } from "../state/selection";
import { buildExportItems, exportScopeLabel } from "../state/export-actions";
import { chooseImageArchive, chooseImageFolder } from "../state/import-actions";
import { openToolboxWindow } from "../../lib/windows/toolbox";
import { notify } from "../state/notices";
import { errorText } from "../../lib/utils/format";
import { Menu } from "../ui/controls";
import "../ui/album.css";

const entries = [{ mode: "gallery", label: "图库", Icon: Images }, { mode: "group", label: "分组", Icon: Folders }, { mode: "materials", label: "素材", Icon: Layers }, { mode: "promptDocs", label: "文档", Icon: FileText }] as const;

const RailButton = forwardRef<HTMLButtonElement, ComponentProps<"button"> & { icon: LucideIcon; label: string }>(function RailButton({ icon: Icon, label, className, ...props }, ref) {
  return <button ref={ref} type="button" className={`r-rail-item${className ? ` ${className}` : ""}`} {...props}>
    <Icon size={21} strokeWidth={1.75} aria-hidden="true" />{label}
  </button>;
});

/** Workspace views on top, file and application actions at the bottom. */
export function AlbumNavigation({ onUpdateImport }: { onUpdateImport: () => void }) {
  const view = useWorkspace(state => state.viewMode), setView = useWorkspace(state => state.setView);
  const total = useLibrary(state => state.snapshot?.library?.rowCount ?? 0);
  const busy = useTasks(state => state.busy);
  useSelection();
  return <nav className="r-album-rail" aria-label="视图切换">
    {entries.map(({ mode, label, Icon }) => <RailButton key={mode} aria-pressed={view === mode || (view === "duplicates" && mode === "gallery")} onClick={() => setView(mode)} icon={Icon} label={label} />)}
    <div className="r-rail-actions">
      <Menu direction="right" disabled={busy} heading="导入图片到图库" trigger={<RailButton disabled={busy} icon={FolderInput} label="导入" />} items={[
        { label: "导入文件夹", action: () => void chooseImageFolder() },
        { label: "导入压缩包", hint: "zip / 7z / rar", action: () => void chooseImageArchive() },
        { label: "更新现有图片", hint: "只更新，不新增；保留 Tag / 分组", separator: true, action: onUpdateImport },
      ]} />
      <Menu direction="right" disabled={!total || busy} heading={`图片导出 · ${exportScopeLabel()}`} trigger={<RailButton disabled={!total || busy} icon={Share} label="导出" />} items={buildExportItems()} />
      <div className="r-rail-divider" />
      <RailButton icon={Wrench} label="工具箱" onClick={() => void openToolboxWindow().catch(error => notify(`无法打开工具箱：${errorText(error)}`, "error"))} />
      <RailButton icon={Settings} label="设置" onClick={() => void openToolboxWindow("settings").catch(error => notify(`无法打开设置：${errorText(error)}`, "error"))} />
    </div>
  </nav>;
}

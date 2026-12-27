import { useBookmarkActions } from "./use-bookmark-actions";
import { useState, type ReactElement } from "react";
import { ContextMenu } from "radix-ui";
import { selectedRowIds, type RowRecord, type RowSelection } from "../../lib/api";
import { openCompareWindow } from "../../lib/windows/compare";
import { openMultiWindow } from "../../lib/windows/multi";
import { errorText, formatCount } from "../../lib/utils/format";
import { copyRowFilePath, copyRowPrompt, exportOriginalImage, filterByArtists, requestDelete, requestGroupAssign, requestPromptEdit, requestTagEdit, selectSameArtists, showRowInExplorer } from "../state/row-actions";
import { isSelected, selectedCount, selectionDto, setExplicitSelection, useSelection } from "../state/selection";
import { useTasks } from "../state/tasks";
import { notify } from "../state/notices";
import { markArtistRepresentative } from "../state/artist-representatives";
import { openComboExport } from "../state/combo-export-request";
import { GlidePill } from "./controls";

type MenuTarget = { selection: RowSelection; count: number };

export function RowContextMenu({ row, children, albumKey, index }: { row: RowRecord; children: ReactElement; albumKey?: string; index: number }) {
  const [target, setTarget] = useState<MenuTarget | null>(null);
  return <ContextMenu.Root onOpenChange={open => {
    if (!open) return;
    const count = selectedCount(useSelection.getState());
    if (!count || !isSelected(row.id)) {
      setTarget({ selection: { kind: "explicit", rowIds: [row.id] }, count: 1 });
      return;
    }
    const selection = selectionDto();
    if (count === 2 && selection.kind === "explicit") selection.rowIds = [...useSelection.getState().ids];
    setTarget({ selection, count });
  }}><ContextMenu.Trigger asChild>{children}</ContextMenu.Trigger>
    {target && <RowMenuContent row={row} target={target} albumKey={albumKey} index={index} />}
  </ContextMenu.Root>;
}

// Virtualized cards can mount in large batches. Build actions only on first use.
function RowMenuContent({ row, target, albumKey, index }: { row: RowRecord; target: MenuTarget; albumKey?: string; index: number }) {
  const bookmark = useBookmarkActions({ rowId: row.id, key: albumKey, index });
  const busy = useTasks(state => state.busy);
  const hasImage = Boolean(row.imagePath?.trim() || row.storedImagePath?.trim());
  const action = (label: string, onSelect: () => void, disabled = false, danger = false) => <ContextMenu.Item className={`r-menu-item ${danger ? "is-danger" : ""}`} disabled={disabled} onSelect={() => {
    if (selectedCount(useSelection.getState()) > 0 && !isSelected(row.id)) setExplicitSelection([row.id]);
    onSelect();
  }}>{label}</ContextMenu.Item>;
  return <ContextMenu.Portal>
    <ContextMenu.Content className="r-menu" collisionPadding={8}>
      {bookmark.actions.map(item => <ContextMenu.Item className="r-menu-item" key={item.label} disabled={busy} onSelect={item.action}>{item.label}</ContextMenu.Item>)}
      <ContextMenu.Separator className="r-menu-separator" />
      {action("复制 Prompt", () => void copyRowPrompt(row), !row.positivePrompt?.trim())}
      {action("导出原图", () => void exportOriginalImage(row), !hasImage || busy)}
      {action("复制文件地址", () => void copyRowFilePath(row), !hasImage)}
      {action("在文件管理器中打开", () => void showRowInExplorer(row), !hasImage)}
      <ContextMenu.Separator className="r-menu-separator" />
      {action(target.count === 2 ? "对比这两张" : "对比", async () => {
        try {
          if (target.count === 2) {
            const ids = target.selection.kind === "explicit" ? target.selection.rowIds : await selectedRowIds(target.selection);
            if (ids.length !== 2) throw new Error("选区已变化，请重新选择两张图片。");
            await openCompareWindow(ids[0], ids[1]);
          } else await openCompareWindow(row.id);
        } catch (error) { notify(`打开对比窗口失败：${errorText(error)}`, "error"); }
      })}
      <ContextMenu.Item className="r-menu-item" onSelect={() => void openMultiWindow().catch(error => notify(`无法打开多维对比：${errorText(error)}`, "error"))}>
        {selectedCount(useSelection.getState()) ? "用选中的图做多维对比" : "用筛选出的全部图片做多维对比"}
      </ContextMenu.Item>
      {action("只看当前画师串", () => filterByArtists(row.artists ?? ""), !row.artists?.trim())}
      {action("选中相同画师串", () => void selectSameArtists(row.artists ?? ""), !row.artists?.trim())}
      {action(row.artistRepresentative ? "取消画师串代表图" : "设为画师串代表图", () => void markArtistRepresentative(row, !row.artistRepresentative), busy || !row.artists?.trim())}
      <ContextMenu.Separator className="r-menu-separator" />
      {action("编辑 Tag", () => void requestTagEdit(target.selection, target.count), busy)}
      {action("移入分组", () => void requestGroupAssign(target.selection, target.count), busy)}
      {action("编辑提示词", () => void requestPromptEdit(target.selection, target.count), busy)}
      {action("导出到酒馆自动测试工具…", () => void openComboExport(target.selection, target.count, true).catch(error => notify(errorText(error), "error")), busy)}
      {action(target.count > 1 ? `组合导出 JSON（${formatCount(target.count)} 张）…` : "组合导出 JSON…", () => void openComboExport(target.selection, target.count).catch(error => notify(`打开组合导出失败：${errorText(error)}`, "error")))}
      <ContextMenu.Separator className="r-menu-separator" />
      {action(target.count > 1 ? `删除已选 ${formatCount(target.count)} 行` : "删除", () => void requestDelete(target.selection, target.count), busy, true)}
      <GlidePill />
    </ContextMenu.Content>
  </ContextMenu.Portal>;
}

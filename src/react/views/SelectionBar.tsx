import { X } from "lucide-react";
import { compareMultiple, comparePair } from "../state/comparison-actions";
import { useState } from "react";
import { clearSelection, selectedCount, selectionDto, useSelection } from "../state/selection";
import { selectAllCurrentView, showOnlySelectedImages } from "../state/view-selection";
import { favoriteSelection, requestDelete, requestGroupAssign, requestPromptEdit, requestTagEdit, useRowActions } from "../state/row-actions";
import { buildExportItems } from "../state/export-actions";
import { useTasks } from "../state/tasks";
import { notify } from "../state/notices";
import { errorText } from "../../lib/utils/format";
import { Button, Menu } from "../ui/controls";

export function SelectionBar() {
  const count = useSelection(selectedCount), busy = useTasks(state => state.busy), preparing = useRowActions(state => state.preparing);
  const [pending, setPending] = useState<"selectAll" | "showOnly" | null>(null);
  if (!count) return null;
  const disabled = busy || preparing || pending !== null;
  async function changeSelection(action: "selectAll" | "showOnly") {
    setPending(action);
    try { await (action === "selectAll" ? selectAllCurrentView() : showOnlySelectedImages()); }
    catch (error) { notify(`${action === "selectAll" ? "全选" : "查看所选图片"}失败：${errorText(error)}`, "error"); }
    finally { setPending(null); }
  }
  return <div className="r-selection-bar">
    <div><strong>{pending ? "处理中…" : `已选 ${count.toLocaleString()} 张`}</strong>
      <Button variant="ghost" size="icon" disabled={pending !== null} onClick={clearSelection} aria-label="取消选择" data-tooltip="取消选择 (Esc)"><X size={15} /></Button>
    </div>
    <div>
      <Button disabled={disabled} onClick={() => void requestTagEdit(selectionDto(), count)}>编辑 Tag</Button>
      <Menu label="对比" disabled={disabled} direction="up" items={[
        { label: "双图对比", hint: count === 2 ? "按勾选顺序打开 A、B" : "请恰好选择两张图片", disabled: count !== 2, action: () => {
          const state = useSelection.getState();
          if (selectedCount(state) === 2) void comparePair(state.filtered ? selectionDto() : { kind: "explicit", rowIds: [...state.ids] });
        } },
        { label: "多维对比", hint: `使用已选的 ${count.toLocaleString()} 张图片`, action: compareMultiple },
      ]} />
      <Menu label="更多操作" disabled={disabled} direction="up" items={[
        { label: "仅看所选图片", action: () => void changeSelection("showOnly") },
        { label: "全选当前视图", hint: "Ctrl+A", action: () => void changeSelection("selectAll") },
        { label: "收藏", separator: true, action: () => void favoriteSelection(selectionDto()) },
        { label: "移入分组", action: () => void requestGroupAssign(selectionDto(), count) },
        { label: "编辑提示词", action: () => void requestPromptEdit(selectionDto(), count) },
        { label: "删除所选", danger: true, separator: true, action: () => void requestDelete(selectionDto(), count) },
      ]} />
      <Menu label="导出" direction="up" variant="primary" disabled={disabled} items={buildExportItems()} />
    </div>
  </div>;
}

import { selectedRowIds, type RowSelection } from "../../lib/api";
import { openCompareWindow } from "../../lib/windows/compare";
import { openMultiWindow } from "../../lib/windows/multi";
import { errorText } from "../../lib/utils/format";
import { notify } from "./notices";

export async function comparePair(selection: RowSelection) {
  try {
    const ids = selection.kind === "explicit" ? selection.rowIds : await selectedRowIds(selection);
    if (ids.length !== 2) throw new Error("选区已变化，请重新选择两张图片。");
    await openCompareWindow(ids[0], ids[1]);
  } catch (error) { notify(`打开对比窗口失败：${errorText(error)}`, "error"); }
}

export function compareMultiple() {
  void openMultiWindow().catch(error => notify(`无法打开多维对比：${errorText(error)}`, "error"));
}

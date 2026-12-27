import type { RowSelection } from "../../lib/api";
import { openToolboxWindow } from "../../lib/windows/toolbox";
import { setExplicitSelection } from "./selection";

/** 打开工具箱时传递明确的图片范围；取出后立即清除。 */
export interface ComboExportRequest { selection: RowSelection; count: number; test?: boolean }

let pending: ComboExportRequest | null = null;

export async function openComboExport(selection: RowSelection, count: number, test = false): Promise<void> {
  pending = { selection, count, test };
  await openToolboxWindow("comboExport");
}

export async function openImageExport(selection: RowSelection): Promise<void> {
  if (selection.kind === "explicit") {
    if (!selection.rowIds.length) throw new Error("当前没有选中图片，请重新选择。");
    setExplicitSelection(selection.rowIds);
  }
  await openToolboxWindow("imageExport");
}

export function takeComboExportRequest(): ComboExportRequest | null {
  const request = pending;
  pending = null;
  return request;
}

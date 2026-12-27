import type { RowSelection } from "../../lib/api";
import { openToolboxWindow } from "../../lib/windows/toolbox";

/** 主窗口右键「组合导出 JSON」时带过去的图片；工具箱打开后来取一次就清掉。 */
export interface ComboExportRequest { selection: RowSelection; count: number; test?: boolean }

let pending: ComboExportRequest | null = null;

export async function openComboExport(selection: RowSelection, count: number, test = false): Promise<void> {
  pending = { selection, count, test };
  await openToolboxWindow("comboExport");
}

export function takeComboExportRequest(): ComboExportRequest | null {
  const request = pending;
  pending = null;
  return request;
}

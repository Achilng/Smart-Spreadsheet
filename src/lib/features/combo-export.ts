import type { ComboBinding, ComboExportItem, ComboSourceRow } from "../api/combo-export";

/** 导出时「正向」一栏写图片的正向提示词，还是画师串。 */
export type ComboPositiveMode = "positive" | "artists";

export interface ComboColumn { id: number; name: string; text: string }

/** 超过这么多条时先提醒一下。 */
export const COMBO_WARN_COUNT = 200;

export const comboCellKey = (rowId: number, presetId: number) => `${rowId}:${presetId}`;

export function comboPositive(row: ComboSourceRow, mode: ComboPositiveMode): string {
  return mode === "artists" ? row.artists : row.positivePrompt;
}

/** 正向（或画师串）为空的图不参与配对。 */
export function usableComboRows(rows: readonly ComboSourceRow[], mode: ComboPositiveMode): ComboSourceRow[] {
  return rows.filter(row => comboPositive(row, mode).trim() !== "");
}

export interface ComboPlan {
  items: ComboExportItem[];
  /** 和前面某条一模一样、不会再导出的格子 → 前面那张图的编号。 */
  duplicateOf: Map<string, number>;
  /** 一个负面都没勾的图有几张。 */
  emptyRows: number;
}

/**
 * 按表格顺序（图从上到下、负面从左到右）排出要导出的组合。
 * 正向和负面都一样才算重复，只保留第一次出现的那条；名字是「#图片编号_序号」，
 * 每张图各自从 1 开始连续编号。
 */
export function planCombos(rows: readonly ComboSourceRow[], columns: readonly ComboColumn[], checked: ReadonlySet<string>, mode: ComboPositiveMode): ComboPlan {
  const items: ComboExportItem[] = [];
  const duplicateOf = new Map<string, number>();
  const firstOwner = new Map<string, number>();
  let emptyRows = 0;
  for (const row of rows) {
    const positive = comboPositive(row, mode);
    let number = 0, any = false;
    for (const column of columns) {
      const key = comboCellKey(row.id, column.id);
      if (!checked.has(key)) continue;
      any = true;
      const identity = `${positive.trim()}\u0000${column.text.trim()}`;
      const owner = firstOwner.get(identity);
      if (owner !== undefined) { duplicateOf.set(key, owner); continue; }
      firstOwner.set(identity, row.id);
      items.push({ name: `#${row.id}_${++number}`, positive, negative: column.text });
    }
    if (!any) emptyRows++;
  }
  return { items, duplicateOf, emptyRows };
}

/** 这张图按绑定应该配哪些负面。 */
export function boundPresetIds(row: ComboSourceRow, bindings: readonly ComboBinding[]): number[] {
  const ids = new Set<number>();
  for (const binding of bindings) {
    const matched = binding.kind === "group"
      ? binding.groupId != null && row.groupId === binding.groupId
      : !!binding.tag && row.tags.includes(binding.tag);
    if (matched) binding.presetIds.forEach(id => ids.add(id));
  }
  return [...ids];
}

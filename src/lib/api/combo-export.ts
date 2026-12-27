import { invoke } from "@tauri-apps/api/core";

import type { RowSelection } from "./types";

/** 参与组合导出的一张图。 */
export interface ComboSourceRow {
  id: number;
  positivePrompt: string;
  artists: string;
  originalNegative: string;
  sampler: string | null;
  noiseSchedule: string | null;
  steps: number | null;
  scale: string | null;
  cfgRescale: string | null;
  seed: string | null;
  groupId: number | null;
  tags: string[];
}

export interface ComboSources {
  /** 选区里一共多少张；超过 limit 时 rows 为空。 */
  total: number;
  limit: number;
  rows: ComboSourceRow[];
}

/** 「在这个分组里 / 带这个 TAG 的图，配这几个负面」。 */
export interface ComboBinding {
  kind: "group" | "tag";
  groupId?: number | null;
  tag?: string | null;
  presetIds: number[];
}

export interface ComboExportItem {
  name: string;
  positive: string;
  negative: string;
}

export interface StyleTestTaskItem {
  name: string;
  positive: string;
  positiveName: string;
  negative: string;
  negativeName: string;
  artist: string;
  parameters: { sampler?: string; noise?: string; steps?: number; scale?: number; rescale?: number; seed?: number };
}

export interface StyleTestTask {
  format: "baibai-style-test";
  version: 2;
  positiveSource: "original" | "artists" | "custom";
  negativeSource: "registered" | "original" | "default" | "custom";
  kind: "tasks" | "negatives";
  repeat: number;
  items: StyleTestTaskItem[];
}

export function comboExportSources(selection: RowSelection): Promise<ComboSources> {
  return invoke<ComboSources>("combo_export_sources", { selection });
}

export function getComboExportBindings(): Promise<ComboBinding[]> {
  return invoke<ComboBinding[]>("get_combo_export_bindings");
}

export function setComboExportBindings(bindings: ComboBinding[]): Promise<ComboBinding[]> {
  return invoke<ComboBinding[]>("set_combo_export_bindings", { bindings });
}

/** 写出智绘姬 JSON，返回写入的条数。 */
export function exportComboJson(path: string, items: ComboExportItem[]): Promise<number> {
  return invoke<number>("export_combo_json", { path, items });
}

export function exportStyleTestJson(path: string, task: StyleTestTask): Promise<number> {
  return invoke<number>("export_style_test_json", { path, task });
}

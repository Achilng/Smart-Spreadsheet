import { invoke } from "@tauri-apps/api/core";

/** 登记的负面：一整段负面的短名字。图片负面去掉首尾空白后与 text 完全一致时显示成 @name。 */
export interface NegativePreset {
  id: number;
  name: string;
  text: string;
  /** 负面和这段文字完全一样的图片张数。 */
  rowCount: number;
  createdAt: string;
  updatedAt: string;
}

/** 资料库里出现过的模型版本（和图片角上的版本徽章一致）及张数。 */
export interface ModelLabelCount { label: string; count: number }

export const NEGATIVE_PRESETS_CHANGED = "negative-presets://changed";

export function listNegativePresets(): Promise<NegativePreset[]> {
  return invoke<NegativePreset[]>("list_negative_presets");
}

export function createNegativePreset(name: string, text: string): Promise<NegativePreset> {
  return invoke<NegativePreset>("create_negative_preset", { name, text });
}

export function updateNegativePreset(id: number, changes: { name?: string; text?: string }): Promise<NegativePreset> {
  return invoke<NegativePreset>("update_negative_preset", { id, name: changes.name ?? null, text: changes.text ?? null });
}

export function deleteNegativePreset(id: number): Promise<NegativePreset> {
  return invoke<NegativePreset>("delete_negative_preset", { id });
}

export function restoreNegativePreset(preset: NegativePreset): Promise<NegativePreset> {
  return invoke<NegativePreset>("restore_negative_preset", { preset });
}

export function listModelLabels(): Promise<ModelLabelCount[]> {
  return invoke<ModelLabelCount[]>("list_model_labels");
}

/** 与后端一致的比较键：去掉首尾空格、制表符和换行。 */
export function negativeKey(text: string | null | undefined): string {
  return (text ?? "").replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
}

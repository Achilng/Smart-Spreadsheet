import { create } from "zustand";
import { listen } from "@tauri-apps/api/event";
import { createNegativePreset, deleteNegativePreset, listNegativePresets, negativeKey, NEGATIVE_PRESETS_CHANGED, restoreNegativePreset, updateNegativePreset, type NegativePreset } from "../../lib/api/negative-presets";
import { errorText } from "../../lib/utils/format";
import { recordHistory } from "./history";
import { reloadRows, useLibrary, useRows } from "./library";

interface NegativePresetsState {
  list: NegativePreset[];
  /** 去掉首尾空白后的负面文字 → 登记。 */
  byText: Map<string, NegativePreset>;
  loaded: boolean;
  error: string | null;
}

export const useNegativePresets = create<NegativePresetsState>(() => ({ list: [], byText: new Map(), loaded: false, error: null }));

let generation = 0;
let started = false;

export async function loadNegativePresets(): Promise<void> {
  const request = ++generation;
  try {
    const list = await listNegativePresets();
    if (request !== generation) return;
    useNegativePresets.setState({ list, byText: new Map(list.map(preset => [preset.text, preset])), loaded: true, error: null });
  } catch (error) {
    if (request === generation) useNegativePresets.setState({ error: errorText(error) });
  }
}

/** 登记变了：重新读取；当前过滤里用到了登记的负面时，图片列表也要刷新。 */
async function presetsChanged(): Promise<void> {
  await loadNegativePresets();
  if (useRows.getState().query.filters.some(filter => filter.type === "negativePreset")) await reloadRows({ keepActive: true });
}

/** 首次使用时读取，并跟随其它窗口（整理助手）的修改和资料库切换。 */
export function ensureNegativePresets(): void {
  if (started) return;
  started = true;
  void listen(NEGATIVE_PRESETS_CHANGED, () => void presetsChanged()).catch(() => {});
  useLibrary.subscribe((next, previous) => {
    if (next.snapshot?.dataDirectory !== previous.snapshot?.dataDirectory) {
      useNegativePresets.setState({ list: [], byText: new Map(), loaded: false });
      void loadNegativePresets();
    }
  });
  void loadNegativePresets();
}

export function presetForNegative(text: string | null | undefined, byText = useNegativePresets.getState().byText): NegativePreset | undefined {
  const key = negativeKey(text);
  return key ? byText.get(key) : undefined;
}

/** 新建登记；Ctrl+Z 可撤销。 */
export async function registerNegative(name: string, text: string): Promise<NegativePreset> {
  let current = await createNegativePreset(name, text);
  recordHistory({
    label: `登记负面 @${current.name}`,
    undo: async () => { current = await deleteNegativePreset(current.id); await presetsChanged(); },
    redo: async () => { current = await restoreNegativePreset(current); await presetsChanged(); },
  });
  await presetsChanged();
  return current;
}

export async function editNegative(preset: NegativePreset, changes: { name?: string; text?: string }): Promise<NegativePreset> {
  const after = await updateNegativePreset(preset.id, changes);
  recordHistory({
    label: `修改登记的负面 @${after.name}`,
    undo: async () => { await updateNegativePreset(preset.id, { name: preset.name, text: preset.text }); await presetsChanged(); },
    redo: async () => { await updateNegativePreset(preset.id, { name: after.name, text: after.text }); await presetsChanged(); },
  });
  await presetsChanged();
  return after;
}

export async function removeNegative(preset: NegativePreset): Promise<void> {
  let current = await deleteNegativePreset(preset.id);
  recordHistory({
    label: `删除登记的负面 @${current.name}`,
    undo: async () => { current = await restoreNegativePreset(current); await presetsChanged(); },
    redo: async () => { current = await deleteNegativePreset(current.id); await presetsChanged(); },
  });
  await presetsChanged();
}

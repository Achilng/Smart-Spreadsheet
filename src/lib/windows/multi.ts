import { invoke } from "@tauri-apps/api/core";
import { emitTo, listen } from "@tauri-apps/api/event";
import type { RowSelection } from "../api";
import { openRowInMainWindow } from "./toolbox";

export interface MultiSource {
  selected: boolean;
  selection: RowSelection;
  label?: string;
}

let opening: Promise<void> | null = null;

export function openMultiWindow(): Promise<void> {
  opening ??= invoke<void>("open_multi_window").finally(() => { opening = null; });
  return opening;
}

export async function getMultiSource(): Promise<MultiSource> {
  const requestId = crypto.randomUUID();
  let receive: (source: MultiSource) => void;
  const response = new Promise<MultiSource>(resolve => { receive = resolve; });
  const stop = await listen<MultiSource & { requestId: string }>("multi://source", ({ payload }) => {
    if (payload.requestId === requestId) receive(payload);
  });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await emitTo("main", "multi://request-source", requestId);
    return await Promise.race([response, new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error("主窗口没有回应，请回主窗口确认图片后重试。")), 10000);
    })]);
  } finally {
    clearTimeout(timeout);
    stop();
  }
}

export const locateMulti = openRowInMainWindow;

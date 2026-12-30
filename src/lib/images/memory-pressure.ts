import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";

export type Pressure = "normal" | "saving" | "critical";
export const usePressure = create<Pressure>(() => "normal");

export const useDisplayPressure = create<Pressure>(() => "normal");

function valid(level: unknown): level is Pressure {
  return level === "normal" || level === "saving" || level === "critical";
}

export function monitorMemory() {
  let pending = false;
  const sample = async () => {
    if (pending) return;
    pending = true;
    try {
      const level = await invoke<Pressure | { capacity: Pressure; display: Pressure }>("memory_pressure", { includeDisplay: true });
      const { capacity, display } = valid(level) ? { capacity: level, display: level } : level;
      if (valid(capacity)) usePressure.setState(capacity, true);
      if (valid(display)) useDisplayPressure.setState(display, true);
    } catch {
      return;
    } finally {
      pending = false;
    }
  };
  void sample();
  const timer = window.setInterval(sample, 4000);
  document.addEventListener("visibilitychange", sample);
  return () => {
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", sample);
  };
}

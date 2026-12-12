import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";

export type Pressure = "normal" | "saving" | "critical";
export const usePressure = create<Pressure>(() => "normal");

export function monitorMemory() {
  let pending = false;
  const sample = async () => {
    if (pending) return;
    pending = true;
    try {
      const level = await invoke<Pressure>("memory_pressure");
      if (level === "normal" || level === "saving" || level === "critical") {
        usePressure.setState(level, true);
      }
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

import { useSyncExternalStore } from "react";
import { useDisplayPressure } from "../../lib/images/memory-pressure";

let preference: MediaQueryList | undefined;
const media = () => preference ??= window.matchMedia("(prefers-reduced-motion: reduce)");
const snapshot = () => media().matches;
const serverSnapshot = () => false;
const subscribe = (notify: () => void) => {
  const query = media();
  query.addEventListener("change", notify);
  return () => query.removeEventListener("change", notify);
};

/** Keep JS animations in sync with live OS changes, just like the CSS media query. */
export function useReducedMotionPreference() {
  const saving = useDisplayPressure(level => level !== "normal");
  return useSyncExternalStore(subscribe, snapshot, serverSnapshot) || saving;
}

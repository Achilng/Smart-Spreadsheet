import { useWorkspace } from "../state/workspace";
import { useDuplicates } from "../state/duplicates";
import { useBookmarks, removeBookmark, saveBookmark, type Point } from "../state/bookmarks";
import type { MenuItem } from "./controls";

export function useSavedBookmark(point: Point) {
  const view = useWorkspace(s => s.viewMode);
  const mode = useDuplicates(s => s.mode);
  return useBookmarks(s => s.items.find(item => item.route.view === view
    && (view !== "duplicates" || item.route.duplicateMode === mode)
    && item.keys[0] === point.key && item.ids[0] === point.rowId));
}

export function useBookmarkToggle(point: Point) {
  const saved = useSavedBookmark(point);
  const toggle = () => saved ? removeBookmark(saved) : saveBookmark(point);
  return { saved, toggle };
}

export function useBookmarkActions(point: Point) {
  const { saved, toggle } = useBookmarkToggle(point);
  const active = useBookmarks(s => s.items.find(item => item.id === s.active));
  const actions: MenuItem[] = [];
  if (active && active.id !== saved?.id) {
    const name = active.name.length > 22 ? active.name.slice(0, 12) + "…" + active.name.slice(-7) : active.name;
    actions.push({ label: "将「" + name + "」移到这里", action: () => saveBookmark(point, active) });
  }
  actions.push({ label: saved ? "移除这里的书签" : "下次从这里继续", action: toggle });
  return { saved, actions, toggle };
}

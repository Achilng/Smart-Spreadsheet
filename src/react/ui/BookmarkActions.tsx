import { Bookmark as Ribbon } from "lucide-react";
import { useWorkspace } from "../state/workspace";
import { useDuplicates } from "../state/duplicates";
import { useBookmarks, removeBookmark, saveBookmark, type Point } from "../state/bookmarks";
import type { MenuItem } from "./controls";

export function useBookmarkActions(point: Point) {
  const view = useWorkspace(s => s.viewMode);
  const mode = useDuplicates(s => s.mode);
  const active = useBookmarks(s => s.items.find(item => item.id === s.active));
  const saved = useBookmarks(s => s.items.find(item => item.route.view === view
    && (view !== "duplicates" || item.route.duplicateMode === mode)
    && item.keys[0] === point.key && item.ids[0] === point.rowId));
  const toggle = () => saved ? removeBookmark(saved) : saveBookmark(point);
  const actions: MenuItem[] = [];
  if (active && active.id !== saved?.id) {
    const name = active.name.length > 14 ? active.name.slice(0, 14) + "…" : active.name;
    actions.push({ label: "将「" + name + "」移到这里", action: () => saveBookmark(point, active) });
  }
  actions.push({ label: saved ? "移除这里的书签" : "下次从这里继续", action: toggle });
  return { saved, actions, toggle };
}

export function AlbumBookmark({ bookmark }: { bookmark: ReturnType<typeof useBookmarkActions> }) {
  const text = bookmark.saved ? "移除书签「" + bookmark.saved.name + "」" : "添加书签，下次从这里继续";
  return <span className="r-album-bookmark"><button type="button" aria-label={text} title={text}
    aria-pressed={!!bookmark.saved} onClick={bookmark.toggle}>
    <Ribbon size={17} fill={bookmark.saved ? "currentColor" : "none"} />
  </button></span>;
}

export function RowBookmark({ rowId, albumKey }: { rowId: number; albumKey?: string }) {
  const { saved } = useBookmarkActions({ rowId, key: albumKey });
  return saved ? <span className="r-row-bookmark" title={saved.name} aria-label="已有书签">
    <Ribbon size={16} fill="currentColor" strokeWidth={1.5} />
  </span> : null;
}

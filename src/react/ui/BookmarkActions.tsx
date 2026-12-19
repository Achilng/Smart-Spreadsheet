import { Bookmark as Ribbon } from "lucide-react";
import { useBookmarkActions } from "./use-bookmark-actions";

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

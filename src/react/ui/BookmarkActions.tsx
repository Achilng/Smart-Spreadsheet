import { Bookmark as Ribbon } from "lucide-react";
import { useBookmarkToggle, useSavedBookmark } from "./use-bookmark-actions";

export function GalleryBookmark({ rowId, albumKey, index }: { rowId: number; albumKey?: string; index: number }) {
  const bookmark = useBookmarkToggle({ rowId, key: albumKey, index });
  return <BookmarkButton bookmark={bookmark} rowId={rowId} />;
}

export function BookmarkButton({ bookmark, rowId }: { bookmark: ReturnType<typeof useBookmarkToggle>; rowId?: number }) {
  const text = bookmark.saved ? "移除书签「" + bookmark.saved.name + "」" : "添加书签，下次从这里继续";
  return <span className="r-bookmark-button"><button type="button"
    aria-label={rowId === undefined ? text : `图片 #${rowId}，${text}`} data-tooltip={text}
    aria-pressed={!!bookmark.saved} onClick={bookmark.toggle}>
    <Ribbon size={16} fill={bookmark.saved ? "currentColor" : "none"} />
  </button></span>;
}

export function RowBookmark({ rowId, albumKey }: { rowId: number; albumKey?: string }) {
  const saved = useSavedBookmark({ rowId, key: albumKey });
  return saved ? <span className="r-row-bookmark" role="img" data-tooltip={saved.name} aria-label={"书签 " + saved.name}>
    <Ribbon size={12} fill="currentColor" strokeWidth={1.5} />
  </span> : null;
}

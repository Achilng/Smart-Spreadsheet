import { useEffect, useRef, useState } from "react";
import type { AlbumCover, RowPage } from "../../lib/api";
import { useDisplayPressure, usePressure } from "../../lib/images/memory-pressure";
import { errorText } from "../../lib/utils/format";
import { BookmarkButton } from "./BookmarkActions";
import { useBookmarkActions } from "./use-bookmark-actions";
import { AlbumStack } from "./AlbumStack";
import { Thumbnail } from "./Thumbnail";
import { Button, RightClickMenu, type MenuItem } from "./controls";

type LoadCovers = (keys: string[]) => Promise<AlbumCover[][]>;
type Preview = { covers: AlbumCover[]; totalCount: number };
interface CoverRequest {
  key: string;
  fetch: LoadCovers;
  ready: (covers: AlbumCover[]) => void;
  fail: (error: unknown) => void;
}
const waiting = new Set<CoverRequest>();
let scheduled = false;
function schedule() {
  if (scheduled || !waiting.size) return;
  scheduled = true;
  setTimeout(async () => {
    const first = waiting.values().next().value;
    if (!first) { scheduled = false; return; }
    const batch = [...waiting].filter(item => item.fetch === first.fetch).slice(0, 48);
    try {
      const covers = await first.fetch(batch.map(item => item.key));
      batch.forEach((item, index) => { if (waiting.has(item)) item.ready(covers[index] ?? []); });
    } catch (error) {
      for (const item of batch) if (waiting.has(item)) item.fail(error);
    } finally {
      for (const item of batch) waiting.delete(item);
      scheduled = false;
      schedule();
    }
  }, 0);
}
// Keep the bookshelf ready while visiting an album. Source version is part of
// the key, so filters, edits and library switches never reuse stale covers.
const previews = new Map<string, Preview>();
function rememberPreview(key: string, page: Preview) {
  previews.delete(key);
  previews.set(key, page);
  while (previews.size > 96) previews.delete(previews.keys().next().value!);
}

/** Refresh covers in place; changing the query must not remount the album frame. */
export function RowAlbumCard({ albumKey, previewKey, label, count, actionLabel, loadCovers, initialPreview, onOpen, menu }: {
  albumKey: string; previewKey: string; label: string; count: number; actionLabel: string; loadCovers: LoadCovers; initialPreview?: Pick<RowPage, "rows" | "totalCount">; onOpen: () => void; menu?: MenuItem[];
}) {
  const ref = useRef<HTMLDivElement>(null);
  const bookmark = useBookmarkActions({ key: albumKey });
  const level = usePressure();
  const coverCount = useDisplayPressure(value => value === "critical" ? 1 : 3);
  const [preview, setPreview] = useState<{ key: string; page: Preview | null }>(() => ({
    key: previewKey, page: initialPreview ? {
      covers: initialPreview.rows.slice(0, 3).map(row => [row.id, Boolean(row.imagePath?.trim() || row.storedImagePath?.trim())]),
      totalCount: initialPreview.totalCount,
    } : previews.get(previewKey) ?? null,
  }));
  const page = preview.page;
  const [visible, setVisible] = useState(level === "normal" && Boolean(page));
  const [error, setError] = useState(""), [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!ref.current) return;
    const observer = new IntersectionObserver(entries => setVisible(entries[0].isIntersecting), {
      root: ref.current.closest(".r-section-list"), rootMargin: level === "normal" ? "160px" : "0px",
    });
    observer.observe(ref.current); return () => observer.disconnect();
  }, [level]);
  useEffect(() => {
    if (!visible) return;
    if (preview.key === previewKey && page?.totalCount === count) { rememberPreview(previewKey, page); return; }
    setError("");
    const request: CoverRequest = {
      key: albumKey, fetch: loadCovers,
      ready: covers => {
        const result = { covers, totalCount: count };
        rememberPreview(previewKey, result);
        setPreview({ key: previewKey, page: result });
      },
      fail: cause => setError(errorText(cause)),
    };
    if (!count) { request.ready([]); return; }
    waiting.add(request);
    schedule();
    return () => { waiting.delete(request); };
  }, [visible, count, albumKey, loadCovers, attempt, previewKey, preview.key, page]);
  return <div ref={ref} role="listitem" className="r-group-album" data-album-key={albumKey}>
    <AlbumStack frontAction={<BookmarkButton bookmark={bookmark} />}
      images={visible ? (page?.covers ?? []).slice(0, coverCount).map(([id, hasImage]) =>
        <Thumbnail key={id} rowId={id} hasImage={hasImage} alt={label} />) : []}
      empty={error ? "封面加载失败" : count === 0 ? "空相册" : !page ? "正在加载…" : "暂无图片"}>
      <RightClickMenu items={[...bookmark.actions, ...(menu ?? [])]}>
        <button className="r-album-trigger" type="button" aria-label={actionLabel} onClick={onOpen}>
          <span className="r-album-title" data-tooltip={label}>{label}</span>
          <span className="r-album-meta">{count.toLocaleString()} 张图片</span>
        </button>
      </RightClickMenu>
    </AlbumStack>
    {error && <div className="r-group-cover-error"><span role="alert">{error}</span><Button size="sm" onClick={() => setAttempt(value => value + 1)}>重试封面</Button></div>}
  </div>;
}

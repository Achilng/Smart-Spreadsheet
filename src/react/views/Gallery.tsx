import { useEffect, useLayoutEffect, useMemo, type CSSProperties } from "react";
import { motion } from "motion/react";
import { GalleryLayoutItem, GalleryMotion } from "../ui/GalleryMotion";
import { GalleryCard } from "../ui/GalleryCard";
import { galleryCellPosition, galleryLayout, galleryVisibleIndices } from "../../lib/images/gallery-layout";
import { usePressure } from "../../lib/images/memory-pressure";
import { clearFilters, ensureVisibleRowPages, PAGE_SIZE, reloadRows, useRows } from "../state/library";
import { useGalleryPick } from "../state/gallery-pick";
import { useWorkspace } from "../state/workspace";
import { Button } from "../ui/controls";
import { thumbnails } from "../ui/use-image";
import { useViewport } from "../ui/use-viewport";
import { useReducedMotionPreference } from "../ui/use-reduced-motion";
import { rememberVisibleRange } from "../../lib/stores/view-state";
import { sectionOrder, type SectionMembers } from "../state/section-members";
import type { SectionSelection } from "../state/selection";
import type { RowRecord } from "../../lib/api";
import { useNavigation } from "../state/navigation";
import { vibeStatuses } from "../../lib/images/vibe-statuses";

export function Gallery() {
  const pickingImage = useGalleryPick(state => !!state.pick);
  const pages = useRows(state => state.pages);
  const total = useRows(state => state.total);
  const loading = useRows(state => state.loading);
  const refreshing = useRows(state => state.refreshing);
  const error = useRows(state => state.error);
  return <GalleryGrid positionKey="gallery" pages={pages} total={total} loading={loading} refreshing={refreshing}
    pickingImage={pickingImage} error={error} retry={() => void reloadRows()} />;
}

export function AlbumGallery({ positionKey, data, scope, onLoad, albumKey }: {
  albumKey: string;
  positionKey: string; data?: SectionMembers; scope: SectionSelection["scope"]; onLoad: (page: number) => void;
}) {
  const restoring = useNavigation(state => state.restoring);
  const { selection } = useMemo(() => sectionOrder(scope, [{ key: positionKey, expanded: true, data }]), [scope, positionKey, data]);
  return <GalleryGrid albumKey={albumKey} positionKey={positionKey} pages={data?.pages} total={data?.totalCount ?? 0}
    loading={!data || (data.loading && !data.pages.size)} refreshing={Boolean(restoring || data?.loading)}
    section={selection} onLoad={onLoad} pageErrors={data?.errors} retry={() => onLoad(0)} />;
}

function GalleryGrid({ albumKey, positionKey, pages, total, loading, refreshing, error: gridError, retry, pickingImage, section, onLoad, pageErrors }: {
  albumKey?: string; positionKey: string; pages?: ReadonlyMap<number, RowRecord[]>; total: number; loading: boolean; refreshing: boolean;
  error?: string | null; pageErrors?: ReadonlyMap<number, string>; retry: () => void; pickingImage?: boolean; section?: SectionSelection; onLoad?: (page: number) => void;
}) {
  const reducedMotion = useReducedMotionPreference();
  const cardSize = useWorkspace(state => state.galleryCardSize);
  const { viewport, size, onScroll } = useViewport(positionKey, { cardSize, total, pending: loading || refreshing });
  const layout = useMemo(() => galleryLayout(size.width, cardSize, total), [size.width, cardSize, total]);
  const overscan = usePressure(level => level === "critical" ? 0 : level === "saving" ? 1 : 2);
  const indices = galleryVisibleIndices(layout, size.top, size.height, total, overscan);
  const pageKey = [...new Set(indices.map(index => Math.floor(index / PAGE_SIZE)))].join(",");
  const failedPage = pageErrors?.has(0) ? 0 : pageErrors?.size
    ? indices.map(index => Math.floor(index / PAGE_SIZE)).find(page => pageErrors.has(page))
    : undefined;
  const error = failedPage !== undefined ? pageErrors?.get(failedPage) : gridError;
  const retryPage = failedPage !== undefined && onLoad ? () => onLoad(failedPage) : retry;
  const first = indices[0] ?? 0;
  const last = indices[indices.length - 1] ?? -1;
  useLayoutEffect(() => { if (!loading && !refreshing && last >= first) rememberVisibleRange(positionKey, first, last); }, [positionKey, first, last, loading, refreshing]);
  useEffect(() => {
    if (!pageKey || refreshing || loading) return;
    const visible = pageKey.split(",").map(Number);
    if (onLoad) {
      if (pageErrors?.has(0)) return;
      for (const page of visible) {
        if (!pages?.has(page) && !pageErrors?.has(page)) onLoad(page);
      }
    } else ensureVisibleRowPages(visible);
  }, [pageKey, refreshing, loading, onLoad, pages, pageErrors]);
  const visibleIds = indices.map(index => pages?.get(Math.floor(index / PAGE_SIZE))?.[index % PAGE_SIZE]?.id).filter((id): id is number => id !== undefined).join(",");
  useEffect(() => {
    const ids = new Set(visibleIds ? visibleIds.split(",").map(Number) : []);
    thumbnails.retain(ids);
    vibeStatuses.retain(ids);
  }, [visibleIds]);
  // Motion caches its own OS preference at mount. Supply a live duration instead,
  // including when the user changes the setting while the gallery is open.
  // Deliberately measure layout in viewport coordinates (without layoutScroll):
  // useViewport already compensates scroll to anchor the current picture. Adding
  // scroll offsets back would animate a huge, invisible content-coordinate jump.
  // Card layoutDependency excludes scrolling, so normal scrolling stays direct.
  return <GalleryMotion><motion.div className="r-gallery" ref={viewport} role="list" tabIndex={0} aria-label={section ? "组内图片" : "图片画廊"} aria-busy={loading || refreshing} onScroll={onScroll}>
    {loading ? <div className="r-state-message" role="status">正在加载图片…</div> : error && total === 0 ? <div className="r-state-message"><p>{error}</p><Button onClick={retryPage}>重试</Button></div>
      : total === 0 ? <div className="r-state-message"><p>没有符合条件的图片</p><Button variant="ghost" onClick={clearFilters}>清除筛选</Button></div>
      : <div className="r-gallery-spacer" style={{ height: layout.spacerHeight }}>{indices.map(index => {
        const row = pages?.get(Math.floor(index / PAGE_SIZE))?.[index % PAGE_SIZE];
        const position = galleryCellPosition(index, layout);
        const style = { left: position.x, top: position.y, width: layout.cardWidth, "--image-height": `${layout.imageHeight}px` } as CSSProperties;
        if (!row) return <div key={`placeholder-${index}`} className="r-card-skeleton" style={style}><div className="r-thumb r-image-placeholder" /></div>;
        const layoutKey = [layout.columns, index, reducedMotion].join(":");
        return <GalleryLayoutItem key={row.id} layoutDependency={layoutKey} style={{ position: "absolute", ...style }}>
          <GalleryCard albumKey={albumKey} row={row} index={index} width={layout.cardWidth} section={section} pickingImage={pickingImage} layoutKey={layoutKey} />
        </GalleryLayoutItem>;
      })}</div>}
    {error && total > 0 && <div className="r-inline-error" role="alert"><span>{error}</span><Button size="sm" onClick={retryPage}>重试</Button></div>}
  </motion.div></GalleryMotion>;
}

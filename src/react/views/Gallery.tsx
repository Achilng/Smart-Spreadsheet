import { useEffect, useLayoutEffect, useMemo, useRef, type CSSProperties, type KeyboardEvent } from "react";
import { GalleryCell } from "../ui/GalleryMotion";
import { GalleryCard } from "../ui/GalleryCard";
import { usePressure } from "../../lib/images/memory-pressure";
import { ensureVisibleRowPages, PAGE_SIZE, reloadRows, useRows } from "../state/library";
import { EmptyRowResults } from "../ui/ImageNumber";
import { useGalleryPick } from "../state/gallery-pick";
import { useWorkspace } from "../state/workspace";
import { Button } from "../ui/controls";
import { thumbnails } from "../ui/use-image";
import { useViewport } from "../ui/use-viewport";
import { useReducedMotionPreference } from "../ui/use-reduced-motion";
import { sectionOrder, type SectionMembers } from "../state/section-members";
import type { SectionSelection } from "../state/selection";
import type { RowRecord } from "../../lib/api";
import { registerGalleryScroller } from "../state/bookmark-jump";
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

type ShowAlbumPages = (pages: readonly number[]) => () => void;

export function AlbumGallery({ positionKey, data, scope, onLoad, onVisiblePages, albumKey }: {
  albumKey: string;
  positionKey: string; data?: SectionMembers; scope: SectionSelection["scope"]; onLoad: (page: number) => void; onVisiblePages: ShowAlbumPages;
}) {
  const restoring = useNavigation(state => state.restoring);
  const { selection } = useMemo(() => sectionOrder(scope, [{ key: positionKey, expanded: true, data }]), [scope, positionKey, data]);
  return <GalleryGrid albumKey={albumKey} positionKey={positionKey} pages={data?.pages} total={data?.totalCount ?? 0}
    loading={!data || (data.loading && !data.pages.size)} refreshing={Boolean(restoring || data?.loading)}
    section={selection} onLoad={onLoad} onVisiblePages={onVisiblePages} pageErrors={data?.errors} retry={() => onLoad(0)} />;
}

function useIndices(first: number, last: number) {
  return useMemo(() => Array.from({ length: last - first + 1 }, (_, i) => first + i), [first, last]);
}

function GalleryGrid({ albumKey, positionKey, pages, total, loading, refreshing, error: gridError, retry, pickingImage, section, onLoad, onVisiblePages, pageErrors }: {
  albumKey?: string; positionKey: string; pages?: ReadonlyMap<number, RowRecord[]>; total: number; loading: boolean; refreshing: boolean;
  error?: string | null; pageErrors?: ReadonlyMap<number, string>; retry: () => void; pickingImage?: boolean; section?: SectionSelection;
  onLoad?: (page: number) => void; onVisiblePages?: ShowAlbumPages;
}) {
  const reducedMotion = useReducedMotionPreference();
  const cardSize = useWorkspace(state => state.galleryCardSize);
  const { viewport, layout, size, syncScroll, rememberRange } = useViewport(positionKey, { cardSize, total, pages, pending: loading || refreshing });
  useLayoutEffect(() => {
    if (loading || refreshing || !layout) return;
    return registerGalleryScroller(index => {
      const node = viewport.current;
      if (!node || index < 0 || index >= total) return false;
      node.scrollTop = Math.max(0, layout.cell(index).y - 16);
      return true;
    });
  }, [layout, loading, refreshing, total, viewport]);
  const overscan = usePressure(level => level === "critical" ? 0 : level === "saving" ? 1 : 2);
  const { first, last } = layout?.visibleRange(size.top, size.height, overscan) ?? { first: 0, last: -1 };
  const indices = useIndices(first, last);
  const visiblePages = useIndices(Math.floor(first / PAGE_SIZE), Math.floor(last / PAGE_SIZE));
  const failedPage = pageErrors?.has(0) ? 0 : visiblePages.find(page => pageErrors?.has(page));
  const error = failedPage !== undefined ? pageErrors?.get(failedPage) : gridError;
  const retryPage = failedPage !== undefined && onLoad ? () => onLoad(failedPage) : retry;
  const pendingStep = useRef<{ from: HTMLButtonElement; index: number; resetToken: number } | null>(null);
  useLayoutEffect(() => { if (!loading && !refreshing && last >= first) rememberRange(first, last); }, [positionKey, first, last, loading, refreshing, size.top, layout]);
  useEffect(() => {
    if (!visiblePages.length || refreshing || loading) return;
    if (onVisiblePages) return onVisiblePages(visiblePages);
    // A keyboard step can need an adjacent page outside the rendered range.
    const step = pendingStep.current;
    ensureVisibleRowPages(step ? [...visiblePages, Math.floor(step.index / PAGE_SIZE)] : visiblePages);
  }, [visiblePages, refreshing, loading, onVisiblePages, pages, pageErrors]);
  const visibleIds = useMemo(() => indices.map(index => pages?.get(Math.floor(index / PAGE_SIZE))?.[index % PAGE_SIZE]?.id)
    .filter((id): id is number => id !== undefined).join(","), [indices, pages]);
  useEffect(() => {
    const ids = new Set(visibleIds ? visibleIds.split(",").map(Number) : []);
    thumbnails.retain(ids);
    vibeStatuses.retain(ids);
  }, [visibleIds]);

  const cancelStep = () => { pendingStep.current = null; };
  const finishStep = (event?: KeyboardEvent<HTMLDivElement>) => {
    const step = pendingStep.current;
    if (!step) return;
    const grid = viewport.current;
    const { from, index, resetToken } = step;
    if (!grid || !layout || loading || refreshing || pickingImage || index < 0 || index >= total
      || from !== document.activeElement || resetToken !== useRows.getState().resetToken || useNavigation.getState().restoring
      || document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]')) return cancelStep();
    event?.preventDefault();
    const targetPage = Math.floor(index / PAGE_SIZE);
    const page = pages?.get(targetPage);
    if (!page) {
      if (error) return cancelStep();
      ensureVisibleRowPages([...visiblePages, targetPage]);
      return;
    }
    if (index < first || index > last) {
      const cell = layout.cell(index);
      const rowBoundary = index < first ? cell.y + cell.height : cell.y;
      grid.scrollTop = rowBoundary - size.height / 2;
      syncScroll();
      return;
    }
    cancelStep();
    const row = page[index % PAGE_SIZE];
    const next = grid.querySelector<HTMLButtonElement>(`[data-bookmark-index="${index}"] button.r-thumb`);
    if (!row || !next) return;
    next.focus({ preventScroll: true });
    next.scrollIntoView({ block: "nearest", inline: "nearest" });
    useRows.setState({ activeRow: row });
  };
  useLayoutEffect(() => finishStep());
  const browse = (event: KeyboardEvent<HTMLDivElement>) => {
    const from = event.target;
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229
      || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
      || (event.key !== "ArrowLeft" && event.key !== "ArrowRight") || !(from instanceof HTMLButtonElement)
      || from.isContentEditable || !from.matches(".r-thumb") || !event.currentTarget.contains(from)) return;
    const current = Number(from.closest<HTMLElement>("[data-bookmark-index]")?.dataset.bookmarkIndex);
    if (!Number.isInteger(current)) return;
    pendingStep.current = { from, index: current + (event.key === "ArrowLeft" ? -1 : 1), resetToken: useRows.getState().resetToken };
    finishStep(event);
  };

  const lastTop = useRef(size.top);
  useLayoutEffect(() => { lastTop.current = size.top; }, [size.top]);
  // Only a change in geometry needs both scroll positions for the cell transitions.
  const scroll = useMemo(() => ({ from: lastTop.current, to: size.top }), [layout]);
  const cells = useMemo(() => layout && !loading && indices.map(index => {
    const row = pages?.get(Math.floor(index / PAGE_SIZE))?.[index % PAGE_SIZE];
    const position = layout.cell(index);
    if (!row) {
      const style = { left: position.x, top: position.y, width: position.width, "--image-height": `${position.height}px` } as CSSProperties;
      return <div key={`placeholder-${index}`} className="r-card-skeleton" style={style}><div className="r-thumb r-image-placeholder" /></div>;
    }
    return <GalleryCell key={row.id} box={position} index={index} scroll={scroll} height={size.height} reducedMotion={reducedMotion}>
      <GalleryCard albumKey={albumKey} row={row} index={index} section={section} pickingImage={pickingImage} />
    </GalleryCell>;
  }), [layout, loading, indices, pages, scroll, size.height, reducedMotion, albumKey, section, pickingImage]);

  return <div className="r-gallery" ref={viewport} role="list" tabIndex={0} aria-label={section ? "组内图片" : "图库"} aria-busy={loading || refreshing} onScroll={syncScroll}
    aria-description={section || pickingImage ? undefined : "缩略图获得焦点时，按左右方向键查看相邻图片"}
    onKeyDown={section || pickingImage ? undefined : browse} onBlur={cancelStep} onPointerDown={cancelStep} onWheel={cancelStep}>
    {loading ? <div className="r-state-message" role="status">正在加载图片…</div> : error && total === 0 ? <div className="r-state-message"><p>{error}</p><Button onClick={retryPage}>重试</Button></div>
      : total === 0 ? <EmptyRowResults />
      : layout && <div className="r-gallery-spacer" style={{ height: layout.spacerHeight }}>{cells}</div>}
    {error && total > 0 && <div className="r-inline-error" role="alert"><span>{error}</span><Button size="sm" onClick={retryPage}>重试</Button></div>}
  </div>;
}

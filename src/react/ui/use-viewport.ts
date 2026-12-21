import { useLayoutEffect, useMemo, useRef, useState, type UIEvent } from "react";
import { rememberVisibleRange, savedGalleryAnchor, savedScrollPosition, saveScrollPosition, type GalleryAnchor as SavedAnchor } from "../../lib/stores/view-state";
import { PAGE_SIZE, useRows } from "../state/library";
import { justifiedLayout } from "../../lib/images/justified-layout";
import type { RowRecord } from "../../lib/api";

interface GalleryAnchor extends SavedAnchor {
  key: string;
  top: number;
  atEnd: boolean;
  resetToken: number;
}

// Slide-out panels resize the flex canvas every frame. Lay out the gallery
// once against their destination widths and let the panels expose the cells.
function galleryWidth(contentWidth: number, panels: HTMLElement[]) {
  let width = contentWidth;
  for (const panel of panels) {
    const transition = panel.getAnimations().find(a => a instanceof CSSTransition && a.transitionProperty === "width");
    if (!(transition?.effect instanceof KeyframeEffect)) continue;
    const end = transition.effect.getKeyframes().at(-1)?.width;
    if (typeof end === "string" && end.endsWith("px")) {
      width += parseFloat(getComputedStyle(panel).width) - parseFloat(end);
    }
  }
  // Rounding the gallery and panel separately makes their sum oscillate by
  // one pixel mid-transition. That can move an image into a different row.
  return Math.max(1, Math.round(width));
}

/** A fixed virtual spacer is committed before position is restored in layout effect. */
export function useViewport(key: string, gallery?: { cardSize: number; total: number; pages?: ReadonlyMap<number, RowRecord[]>; pending?: boolean }) {
  const viewport = useRef<HTMLDivElement>(null);
  const resetToken = useRows(state => state.resetToken);
  const [size, setSize] = useState(() => ({ width: 0, height: 0, top: savedScrollPosition(key), resetToken }));
  const refreshing = useRows(state => state.loading || state.refreshing);
  const loading = refreshing || gallery?.pending;
  const restoring = useRef(false);
  const anchor = useRef<GalleryAnchor | null>(null);
  const ready = size.height > 0;
  const { cardSize, total = 0, pages } = gallery ?? {};
  const layout = useMemo(() => cardSize && size.width > 0
    ? justifiedLayout(size.width, cardSize, total, pages, PAGE_SIZE) : null,
    [size.width, cardSize, total, pages]);
  // Preserve the exact image across resize frames and page eviction, even
  // when it is no longer the first column in the new layout.
  const current = anchor.current?.resetToken === resetToken && anchor.current.key === key ? anchor.current : null;
  const previous = current ?? savedGalleryAnchor(key);
  const target = layout && total && previous ? layout.cell(Math.min(previous.index, total - 1)) : null;
  const top = !loading && target && previous && layout
    ? Math.max(0, current?.atEnd ? layout.spacerHeight - size.height
      : Math.min(layout.spacerHeight - size.height, target.y + (previous.center
        ? (target.height - size.height) / 2 : Math.min(previous.offset, target.height - 1))))
    : !loading && (size.resetToken !== resetToken || (gallery && !current)) ? savedScrollPosition(key) : size.top;
  const captureAnchor = (position: number) => {
    if (!layout || !total || loading) { anchor.current = null; return; }
    const index = layout.firstAt(Math.min(position, layout.spacerHeight - 1));
    const atEnd = position > 0 && position + size.height >= layout.spacerHeight - 1;
    anchor.current = { key, index, atEnd, offset: position - layout.cell(index).y, top: position, resetToken };
  };
  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node) return;
    const panels = Array.from(node.closest(".r-workspace-body")?.querySelectorAll<HTMLElement>(":scope > .r-library-filter-panel, :scope > .r-detail") ?? []);
    const measure = (contentWidth: number) => {
      // Table columns resize in CSS; width changes do not affect its virtual rows.
      const width = key !== "table" ? galleryWidth(contentWidth, panels) : 0, height = node.clientHeight;
      setSize(previous => previous.width === width && previous.height === height ? previous : { ...previous, width, height });
    };
    const observer = new ResizeObserver(([entry]) => measure(entry.contentRect.width));
    observer.observe(node); measure(node.clientWidth);
    return () => observer.disconnect();
  }, [key]);
  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node || loading || !ready || layout) return;
    restoring.current = true;
    const top = savedScrollPosition(key);
    node.scrollTop = top;
    setSize(previous => previous.top === node.scrollTop && previous.resetToken === resetToken ? previous : { ...previous, top: node.scrollTop, resetToken });
    restoring.current = false;
  }, [key, resetToken, loading, ready, layout]);
  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node || !layout || !ready || loading) return;
    // A resize often leaves the anchor in place. Avoid forcing layout by
    // writing and immediately reading scrollTop on every such frame.
    if (current && total && !current.atEnd && current.top === top) return;
    node.scrollTop = top;
    const applied = node.scrollTop;
    if (!current && previous?.center && total) {
      // Re-center as neighbouring pages supply their actual aspect ratios, until the user scrolls.
      anchor.current = { ...previous, key, top: applied, atEnd: false, resetToken };
    } else if (!current || current.atEnd || !total) captureAnchor(applied);
    else current.top = applied;
    setSize(previous => previous.top === applied && previous.resetToken === resetToken ? previous : { ...previous, top: applied, resetToken });
    saveScrollPosition(key, applied);
  }, [key, top, layout, ready, size.height, resetToken, loading]);
  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    const top = event.currentTarget.scrollTop;
    // Ignore our own scroll events; only a new browsing position changes the
    // anchor. User scrolling during a resize immediately takes precedence.
    if (!restoring.current && !loading && (!anchor.current || Math.abs(anchor.current.top - top) > 1)) captureAnchor(top);
    setSize(previous => previous.top === top ? previous : { ...previous, top });
    if (!restoring.current && !loading) saveScrollPosition(key, top);
  };
  const rememberRange = (first: number, last: number) => {
    const saved = anchor.current;
    if (!loading) rememberVisibleRange(key, first, last, saved ? { index: saved.index, offset: saved.offset, center: saved.center } : undefined);
  };
  return { viewport, layout, size: { ...size, top }, onScroll, rememberRange };
}

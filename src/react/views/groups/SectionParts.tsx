import { useLayoutEffect, useMemo, useRef, type CSSProperties, type ReactNode } from "react";
import type { Virtualizer } from "@tanstack/react-virtual";
import { motion } from "motion/react";
import { GalleryMotion } from "../../ui/GalleryMotion";
import { useGridColumns } from "../../ui/use-grid-columns";
import { ChevronRight, MoreHorizontal } from "lucide-react";
import { registerSectionScroller } from "../../state/bookmark-jump";
import { BookmarkButton } from "../../ui/BookmarkActions";
import { useBookmarkActions } from "../../ui/use-bookmark-actions";
import { GalleryCard } from "../../ui/GalleryCard";
import { GALLERY_GAP } from "../../../lib/images/gallery-layout";
import { restoreScrollPosition, saveScrollPosition } from "../../../lib/stores/view-state";
import { PAGE_SIZE, setQuery, useRows } from "../../state/library";
import { useWorkspace } from "../../state/workspace";
import { sectionOrder, type SectionMembers } from "../../state/section-members";
import { Button, Menu, RightClickMenu, type MenuItem } from "../../ui/controls";
import { useNavigation } from "../../state/navigation";
import { VirtualRows } from "../../ui/VirtualRows";
import { ImageSortMenu } from "../../ui/ImageSortMenu";
import { CanvasSizeControl, GalleryLabelToggle } from "../CanvasHeader";

export function SectionToolbar() {
  const sort = useRows(state => state.query.sort);
  return <div className="r-page-toolbar">
    <span>组内图片排序</span><ImageSortMenu value={sort} onChange={sort => setQuery({ sort })} />
    <span className="r-toolbar-spacer" /><GalleryLabelToggle /><CanvasSizeControl />
  </div>;
}

export function SectionHeader({ albumKey, label, count, expanded, onToggle, items, suffix }: { albumKey: string; label: string; count?: number; expanded: boolean; onToggle: () => void; items?: MenuItem[]; suffix?: string }) {
  const bookmark = useBookmarkActions({ key: albumKey });
  const actions = [...bookmark.actions, ...(items ?? [])];
  const content = <div className="r-section-header" data-album-key={albumKey}><button type="button" aria-expanded={expanded} onClick={onToggle}><ChevronRight size={14} className={expanded ? "is-expanded" : ""} /><span data-tooltip={label}>{label}</span>{suffix && <small data-tooltip={suffix}>{suffix}</small>}{count !== undefined && <em>{count.toLocaleString()} 张</em>}</button><BookmarkButton bookmark={bookmark} />{items && <Menu label={<><MoreHorizontal size={15} /><span className="sr-only">{label}操作</span></>} items={actions} />}</div>;
  return <RightClickMenu items={actions}>{content}</RightClickMenu>;
}
export function SectionList({ positionKey, loading, version, children }: { positionKey: string; loading: boolean; version: number; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null), restoring = useRef(true);
  const reset = useRows(state => state.resetToken);
  const navigationRestoring = useNavigation(state => state.restoring);
  useLayoutEffect(() => {
    restoring.current = true;
    if (loading || navigationRestoring || !ref.current) return;
    return restoreScrollPosition(ref.current, positionKey, 60, undefined, () => { restoring.current = false; });
  }, [positionKey, reset, loading, version, navigationRestoring]);
  return <GalleryMotion><motion.div layoutScroll className="r-section-list" ref={ref} tabIndex={0} aria-busy={loading} onScroll={event => { if (!restoring.current && !navigationRestoring && !loading) saveScrollPosition(positionKey, event.currentTarget.scrollTop); }}>{children}</motion.div></GalleryMotion>;
}
function MembersFooter({ data, onLoad }: Pick<BrowseSection, "data" | "onLoad">) {
  const error = data?.errors.get(0);
  return <div className="r-section-footer">
    {(!data || (data.loading && !data.pages.size)) && <p className="r-group-status" role="status">正在加载…</p>}
    {error && <div className="r-group-status" role="alert"><p className="r-group-error">加载失败：{error}</p><Button onClick={() => onLoad(0)}>重试</Button></div>}
    {data && !data.loading && !error && !data.totalCount && <p className="r-group-status">没有符合条件的图片。</p>}
  </div>;
}

function PendingCard({ section, page }: { section: BrowseSection; page: number }) {
  const failedPage = section.data?.errors.has(0) ? 0 : page;
  const error = section.data?.errors.get(failedPage);
  return error ? <Button data-tooltip={error} onClick={() => section.onLoad(failedPage)}>重试加载</Button>
    : <div className="r-image-placeholder" aria-label="正在加载图片" />;
}

export interface BrowseSection {
  key: string; label?: string; count?: number; suffix?: string; expanded: boolean;
  data?: SectionMembers; items?: MenuItem[]; onToggle?: () => void; onLoad: (page: number) => void;
}
type BrowseBlock = { section: BrowseSection; kind: "header" | "images" | "footer"; start: number };

function useSectionAnchor(blocks: BrowseBlock[], columns: number, rowHeight: number) {
  const virtualRef = useRef<Virtualizer<HTMLElement, Element>>(null);
  const anchor = useRef<{ key: string; kind: BrowseBlock["kind"]; start: number; offset: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const virtual = virtualRef.current, viewport = virtual?.scrollElement;
    if (!virtual || !viewport) return;
    const capture = () => {
      const top = viewport.scrollTop;
      if (anchor.current && Math.abs(anchor.current.top - top) <= 1) return;
      const item = virtual.getVirtualItemForOffset(top);
      const block = item && blocks[item.index];
      anchor.current = item && block ? { key: block.section.key, kind: block.kind, start: block.start, offset: top - item.start, top } : null;
    };
    viewport.addEventListener("scroll", capture);
    return () => viewport.removeEventListener("scroll", capture);
  }, [blocks]);
  useLayoutEffect(() => {
    const virtual = virtualRef.current, viewport = virtual?.scrollElement, saved = anchor.current;
    if (!virtual || !viewport || !saved) return;
    const start = saved.start - saved.start % columns;
    const index = blocks.findIndex(block => block.section.key === saved.key && block.kind === saved.kind && block.start === start);
    if (index < 0) { anchor.current = null; return; }
    const item = virtual.measurementsCache[index];
    if (!item) return;
    virtual.scrollToOffset(item.start + Math.min(saved.offset, item.size - 1));
    saved.top = viewport.scrollTop;
  }, [columns, rowHeight]);
  return virtualRef;
}

/** Flatten sections before windowing so an expanded album never mounts all its images. */
export function SectionBrowseList({ sections, scope, showPages }: {
  sections: BrowseSection[]; scope: "groups" | "duplicates"; showPages: (key: string, pages: readonly number[]) => () => void;
}) {
  const { selection, offsets } = useMemo(() => sectionOrder(scope, sections), [scope, sections]);
  const cardSize = useWorkspace(state => state.galleryCardSize);
  const { ref, columns, cardWidth } = useGridColumns(cardSize, GALLERY_GAP);
  const rowHeight = cardWidth + GALLERY_GAP;
  const blocks = useMemo(() => {
    const result: BrowseBlock[] = [];
    for (const section of sections) {
      if (section.label !== undefined) result.push({ section, kind: "header", start: 0 });
      if (!section.expanded) continue;
      for (let start = 0; start < (section.data?.totalCount ?? 0); start += columns) result.push({ section, kind: "images", start });
      result.push({ section, kind: "footer", start: 0 });
    }
    return result;
  }, [sections, columns]);
  const stickyRows = useMemo(() => blocks.flatMap((block, index) => block.kind === "header" ? [index] : []), [blocks]);
  const virtualRef = useSectionAnchor(blocks, columns, rowHeight);
  function showRows(indices: readonly number[]) {
    const visible = new Map<string, number[]>();
    for (const index of indices) {
      const { kind, section, start } = blocks[index];
      if (kind !== "images" || !section.data || section.data.stale) continue;
      const pages = visible.get(section.key) ?? [];
      const end = Math.min(start + columns, section.data.totalCount);
      for (let page = Math.floor(start / PAGE_SIZE); page * PAGE_SIZE < end; page++) {
        if (pages.at(-1) !== page) pages.push(page);
      }
      visible.set(section.key, pages);
    }
    const release = Array.from(visible, ([key, pages]) => showPages(key, pages));
    return () => { for (const stop of release) stop(); };
  }
  useLayoutEffect(() => registerSectionScroller((key, index) => {
    const virtual = virtualRef.current;
    if (!virtual?.scrollElement || !columns) return false;
    const block = blocks.findIndex(b => b.section.key === key && (index === undefined
      ? b.kind === "header" : b.kind === "images" && b.start === index - index % columns));
    if (block < 0) return false;
    const offset = virtual.measurementsCache[block]?.start;
    if (offset === undefined) return false;
    virtual.scrollToOffset(Math.max(0, offset - (index === undefined ? 0 : 56)));
    return true;
  }), [blocks, columns, virtualRef]);
  return <div ref={ref} className="r-virtual-sections" role="list" aria-label="组内图片" style={{ "--image-height": cardWidth + "px" } as CSSProperties}>
    <VirtualRows virtualRef={virtualRef} count={blocks.length} layoutKey={`${columns}:${cardWidth}`} stickyRows={stickyRows} onVisibleRows={showRows} itemKey={index => {
      const block = blocks[index]; return `${block.section.key}:${block.kind}:${block.start}`;
    }} estimateSize={index => {
      const { kind, section } = blocks[index];
      if (kind === "images") return rowHeight;
      if (kind === "header") return 48;
      return section.data?.totalCount ? 20 : 60;
    }} render={index => {
      const { section, kind } = blocks[index];
      if (kind === "header") return <SectionHeader albumKey={section.key} label={section.label!} count={section.count} suffix={section.suffix} expanded={section.expanded} onToggle={section.onToggle!} items={section.items} />;
      if (kind === "footer") return <MembersFooter data={section.data} onLoad={section.onLoad} />;
      return null;
    }} renderCells={index => {
      const { section, kind, start } = blocks[index];
      if (kind !== "images") return undefined;
      const data = section.data!;
      const offset = offsets.get(section.key) ?? 0;
      return Array.from({ length: Math.min(columns, data.totalCount - start) }, (_, column) => {
        const index = start + column;
        const page = Math.floor(index / PAGE_SIZE);
        const row = data.pages.get(page)?.[index % PAGE_SIZE];
        return {
          key: section.key + ":" + (row?.id ?? "pending-" + index),
          style: { left: column * (cardWidth + GALLERY_GAP), width: cardWidth, paddingTop: 8 },
          content: row
            ? <GalleryCard row={row} albumKey={section.key} localIndex={index} index={offset + index} section={selection} />
            : <PendingCard section={section} page={page} />,
        };
      });
    }} />
  </div>;
}

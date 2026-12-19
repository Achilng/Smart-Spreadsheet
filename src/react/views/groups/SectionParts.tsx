import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Virtualizer } from "@tanstack/react-virtual";
import { OriginalMissingBadge } from "../../ui/OriginalMissingBadge";
import { motion } from "motion/react";
import { GalleryMotion } from "../../ui/GalleryMotion";
import { useGridColumns } from "../../ui/use-grid-columns";
import { ChevronRight, ImageOff, MoreHorizontal } from "lucide-react";
import type { RowRecord } from "../../../lib/api";
import { GALLERY_FOOTER_HEIGHT, GALLERY_GAP } from "../../../lib/images/gallery-layout";
import { modelVersionBadge } from "../../../lib/utils/model-version";
import { rowFileName, rowResolution } from "../../../lib/utils/row-display";
import { vibeStatuses } from "../../../lib/images/vibe-statuses";
import { restoreScrollPosition, saveScrollPosition } from "../../../lib/stores/view-state";
import { setQuery, useRows } from "../../state/library";
import { useWorkspace } from "../../state/workspace";
import { isSelected, selectedCount, toggleOrderedRow, useSelection } from "../../state/selection";
import type { SectionMembers } from "../../state/groups";
import { beginFileDrag } from "../../state/file-drag";
import { Button, Checkbox, Menu, RightClickMenu, type MenuItem } from "../../ui/controls";
import { Thumbnail } from "../../ui/Thumbnail";
import { RowContextMenu } from "../../ui/RowContextMenu";
import { useNavigation } from "../../state/navigation";
import { VirtualRows } from "../../ui/VirtualRows";
import { ImageSortMenu } from "../../ui/ImageSortMenu";
import { CanvasSizeControl } from "../CanvasHeader";

export function SectionToolbar() {
  const sort = useRows(state => state.query.sort);
  return <div className="r-page-toolbar">
    <span>组内图片排序</span><ImageSortMenu value={sort} onChange={sort => setQuery({ sort })} />
    <span className="r-toolbar-spacer" /><CanvasSizeControl />
  </div>;
}

export function SectionHeader({ label, count, expanded, onToggle, items, suffix }: { label: string; count?: number; expanded: boolean; onToggle: () => void; items?: MenuItem[]; suffix?: string }) {
  const content = <div className="r-section-header"><button type="button" aria-expanded={expanded} onClick={onToggle}><ChevronRight size={14} className={expanded ? "is-expanded" : ""} /><span title={label}>{label}</span>{suffix && <small title={suffix}>{suffix}</small>}{count !== undefined && <em>{count.toLocaleString()} 张</em>}</button>{items && <Menu label={<><MoreHorizontal size={15} /><span className="sr-only">{label}操作</span></>} items={items} />}</div>;
  return <RightClickMenu items={items}>{content}</RightClickMenu>;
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
function MembersFooter({ data, onLoad }: { data?: SectionMembers; onLoad: (more?: boolean) => void }) {
  return <div className="r-section-footer">
    {(!data || (data.loading && !data.rows.length)) && <p className="r-group-status" role="status">正在加载…</p>}
    {data?.error && <div className="r-group-status" role="alert"><p className="r-group-error">加载失败：{data.error}</p><Button onClick={() => onLoad(Boolean(data.rows.length))}>重试</Button></div>}
    {data && !data.loading && !data.error && !data.rows.length && <p className="r-group-status">没有符合条件的图片。</p>}
    {data && !data.error && !data.exhausted && data.rows.length < data.totalCount && <Button className="r-section-load" disabled={data.loading} onClick={() => onLoad(true)}>{data.loading ? "加载中…" : `加载更多（还有 ${(data.totalCount - data.rows.length).toLocaleString()} 张）`}</Button>}
  </div>;
}

export interface BrowseSection {
  key: string; label?: string; count?: number; suffix?: string; expanded: boolean;
  data?: SectionMembers; items?: MenuItem[]; onToggle?: () => void; onLoad: (more?: boolean) => void;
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
export function SectionBrowseList({ sections, scope, order }: { sections: BrowseSection[]; scope: "groups" | "duplicates"; order: number[] }) {
  const cardSize = useWorkspace(state => state.galleryCardSize);
  const { ref, columns, cardWidth } = useGridColumns(cardSize, GALLERY_GAP);
  const rowHeight = cardWidth + GALLERY_FOOTER_HEIGHT + GALLERY_GAP;
  const blocks = useMemo(() => {
    const result: BrowseBlock[] = [];
    for (const section of sections) {
      if (section.label !== undefined) result.push({ section, kind: "header", start: 0 });
      if (!section.expanded) continue;
      for (let start = 0; start < (section.data?.rows.length ?? 0); start += columns) result.push({ section, kind: "images", start });
      result.push({ section, kind: "footer", start: 0 });
    }
    return result;
  }, [sections, columns]);
  const stickyRows = useMemo(() => blocks.flatMap((block, index) => block.kind === "header" ? [index] : []), [blocks]);
  const virtualRef = useSectionAnchor(blocks, columns, rowHeight);
  return <div ref={ref} className="r-virtual-sections" role="list" aria-label="组内图片">
    <VirtualRows virtualRef={virtualRef} count={blocks.length} layoutKey={`${columns}:${cardWidth}`} stickyRows={stickyRows} itemKey={index => {
      const block = blocks[index]; return `${block.section.key}:${block.kind}:${block.start}`;
    }} estimateSize={index => {
      const { kind, section } = blocks[index];
      if (kind === "images") return rowHeight;
      if (kind === "header") return 48;
      return section.data?.rows.length && section.data.rows.length >= section.data.totalCount ? 20 : 60;
    }} render={index => {
      const { section, kind } = blocks[index];
      if (kind === "header") return <SectionHeader label={section.label!} count={section.count} suffix={section.suffix} expanded={section.expanded} onToggle={section.onToggle!} items={section.items} />;
      if (kind === "footer") return <MembersFooter data={section.data} onLoad={section.onLoad} />;
      return null;
    }} renderCells={index => {
      const { section, kind, start } = blocks[index];
      if (kind !== "images") return undefined;
      return section.data!.rows.slice(start, start + columns).map((row, column) => ({
        key: `${section.key}:${row.id}`, style: { left: column * (cardWidth + GALLERY_GAP), width: cardWidth, paddingTop: 8 },
        content: <GroupSectionCard row={row} order={order} scope={scope} />,
      }));
    }} />
  </div>;
}

export function SectionMembersGrid({ data, scope, order, onLoad }: { data?: SectionMembers; scope: "groups" | "duplicates"; order: number[]; onLoad: (more?: boolean) => void }) {
  const sections = useMemo(() => [{ key: "album", expanded: true, data, onLoad }], [data, onLoad]);
  return <SectionBrowseList sections={sections} scope={scope} order={order} />;
}
export const GroupSectionCard = memo(function GroupSectionCard({ row, order, scope }: { row: RowRecord; order: number[]; scope: "groups" | "duplicates" }) {
  const selected = useSelection(state => isSelected(row.id, state)), hasSelection = useSelection(state => selectedCount(state) > 0);
  const active = useRows(state => state.activeRow?.id === row.id), dragged = useRef(false);
  const hasImage = Boolean(row.imagePath?.trim() || row.storedImagePath?.trim());
  const [vibeRefs, setVibeRefs] = useState<number | null>(row.vibeReferenceCount);
  useEffect(() => {
    let disposed = false;
    setVibeRefs(row.vibeReferenceCount);
    if (row.vibeReferenceCount === null && (row.imagePath?.trim() || row.storedImagePath?.trim())) {
      void vibeStatuses.load(row.id).then(count => { if (!disposed) setVibeRefs(count); }, () => {});
    }
    return () => { disposed = true; };
  }, [row.id, row.vibeReferenceCount, row.imagePath, row.storedImagePath]);
  const label = rowFileName(row) ?? row.artists?.split("\n")[0]?.trim() ?? `#${row.sourceOrdinal}`;
  const resolution = rowResolution(row), badge = modelVersionBadge(row.generationModel);
  return <RowContextMenu row={row}><div role="listitem" onContextMenu={() => useRows.setState({ activeRow: row })} className={`r-section-card${active ? " is-active" : ""}${selected ? " is-checked" : ""}${hasSelection ? " has-selection" : ""}`} title={[label, resolution, row.imagePath].filter(Boolean).join("\n")}>
    <Checkbox className="r-section-check" aria-label={`选择第 ${row.sourceOrdinal} 行`} checked={selected} onClick={event => { event.stopPropagation(); toggleOrderedRow(row.id, order, scope, event.shiftKey); }} />
    <button className="r-section-card-main" type="button" aria-label={`查看第 ${row.sourceOrdinal} 行详情`} onMouseDown={event => {
      dragged.current = false;
      if (hasImage && event.target instanceof Element && event.target.closest(".r-section-thumb")) beginFileDrag(event.nativeEvent, row.id, () => { dragged.current = true; });
    }} onClick={event => {
      if (dragged.current) { dragged.current = false; return; }
      if (event.ctrlKey || event.metaKey || event.shiftKey) toggleOrderedRow(row.id, order, scope, event.shiftKey);
      else useRows.setState({ activeRow: row });
    }}>
      <div className="r-section-thumb">{hasImage ? <Thumbnail enhanced rowId={row.id} alt={label} /> : <span className="r-section-no-image"><ImageOff size={22} /><small>无图片</small></span>}{(badge || Boolean(vibeRefs) || row.originalMissing) && <span className="r-section-badges">{row.originalMissing && <OriginalMissingBadge />}{badge && <span className={`version-badge r-section-model ${badge.className}`} title={`作画模型：${row.generationModel}`}>{badge.label}</span>}{Boolean(vibeRefs) && <span className="vibe-badge">VIBE ×{vibeRefs}</span>}</span>}</div>
      <span className="r-section-label">{row.artistRepresentative && <span className="r-representative-label">代表图 · </span>}{label}</span>{resolution && <span className="r-section-resolution">{resolution}</span>}
    </button>
  </div></RowContextMenu>;
});

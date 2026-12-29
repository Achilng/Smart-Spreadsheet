import { compareMultiple } from "../state/comparison-actions";
import { selectedCount, useSelection } from "../state/selection";
import { Ellipsis, Eye, Grid2X2, Lock, SlidersHorizontal, X } from "lucide-react";
import { forwardRef, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { AnimatePresence, motion, useIsPresent } from "motion/react";
import { clearFilters, hasActiveFilters, setQuery, useLibrary, useRows } from "../state/library";
import { useWorkspace } from "../state/workspace";
import { viewLabel } from "../../lib/utils/view-modes";
import { formatCount } from "../../lib/utils/format";
import { Button, Hint, Menu, Slider, type MenuItem } from "../ui/controls";
import { ImageSortMenu } from "../ui/ImageSortMenu";
import { libraryFilterLabel } from "../../lib/utils/library-filters";
import { useGroups } from "../state/groups";
import { ensureNegativePresets, useNegativePresets } from "../state/negative-presets";
import { GalleryMotion, galleryTransition } from "../ui/GalleryMotion";
import { useReducedMotionPreference } from "../ui/use-reduced-motion";
import { useCanvasHeaderMotion } from "../ui/use-canvas-header-motion";

type Chip = { key: string; label: string; remove: () => void };
const FilterChip = forwardRef<HTMLSpanElement, { chip: Chip; reducedMotion: boolean }>(function FilterChip({ chip, reducedMotion }, ref) {
  const present = useIsPresent();
  return <motion.span ref={ref} layout="position" className="r-filter-chip" inert={!present} aria-hidden={!present}
    initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
    transition={{ ...galleryTransition, duration: reducedMotion ? 0 : galleryTransition.duration }}>
    <span data-tooltip={chip.label}>{chip.label}</span><Button variant="ghost" size="icon" aria-label={`移除筛选 ${chip.label}`} onClick={chip.remove}><X size={12} /></Button>
  </motion.span>;
});

/** Move the content as a composited layer; never resize a virtual list per frame. */
export function FilterLayout({ children }: { children: ReactNode }) {
  const query = useRows(state => state.query);
  const groups = useGroups(state => state.list);
  const negatives = useNegativePresets(state => state.list);
  const usesNegatives = query.filters.some(filter => filter.type === "negativePreset");
  useEffect(() => { if (usesNegatives) ensureNegativePresets(); }, [usesNegatives]);
  const reducedMotion = useReducedMotionPreference();
  const content = useRef<HTMLDivElement>(null);
  const viewportContent = useRef<HTMLDivElement>(null);
  const movement = useRef<Animation | null>(null);
  const [reservedHeight, setReservedHeight] = useState(0);
  const targetHeight = useRef<number | null>(null);
  const occurrences = new Map<string, number>();
  const chips: Chip[] = [
    ...(query.search ? [{ key: "search", label: `“${query.search}”`, remove: () => setQuery({ search: "" }) }] : []),
    ...query.tags.map(tag => ({ key: `tag:${tag}`, label: tag, remove: () => setQuery({ tags: query.tags.filter(value => value !== tag) }) })),
    ...(query.dedupe !== "none" ? [{ key: "dedupe", label: query.dedupe === "artists" ? "按画师串去重" : "按正向去重", remove: () => setQuery({ dedupe: "none" }) }] : []),
    ...(query.singleArtistOnly ? [{ key: "singleArtistOnly", label: "单画师", remove: () => setQuery({ singleArtistOnly: false }) }] : []),
    ...(query.artistFilter ? [{ key: "artistFilter", label: `画师串：${query.artistFilter}`, remove: () => setQuery({ artistFilter: "" }) }] : []),
    ...(query.hasVibe ? [{ key: "hasVibe", label: "包含 VIBE", remove: () => setQuery({ hasVibe: false }) }] : []),
    ...(query.untaggedOnly ? [{ key: "untaggedOnly", label: "无 Tag", remove: () => setQuery({ untaggedOnly: false }) }] : []),
    ...(query.hideGrouped ? [{ key: "hideGrouped", label: "隐藏已分组", remove: () => setQuery({ hideGrouped: false }) }] : []),
    ...query.filters.map((filter, index) => {
      const value = filter.type === "selectedImages" ? filter.type : JSON.stringify(filter), occurrence = occurrences.get(value) ?? 0;
      occurrences.set(value, occurrence + 1);
      return { key: `filter:${value}:${occurrence}`, label: libraryFilterLabel(filter, groups, negatives), remove: () => setQuery({ filters: query.filters.filter((_, cursor) => cursor !== index) }) };
    }),
  ];
  const contentKey = JSON.stringify(chips.map(({ key, label }) => [key, label]));
  useLayoutEffect(() => {
    const node = content.current, viewport = viewportContent.current;
    if (!node || !viewport) return;
    const measure = () => {
      const next = node.offsetHeight;
      if (next === targetHeight.current && !reducedMotion) return;
      const transform = `translateY(${next}px)`;
      const from = getComputedStyle(viewport).transform;
      const immediate = targetHeight.current === null || reducedMotion;
      movement.current?.cancel();
      movement.current = null;
      viewport.style.transform = transform;
      targetHeight.current = next;
      // Keep enough viewport height for both ends of the motion. The outer
      // layout clips the excess at the bottom, so no blank strip is exposed.
      if (immediate) {
        setReservedHeight(next);
      } else {
        setReservedHeight(previous => Math.min(previous, next));
        // A native transform animation keeps the large image surface off the JS
        // frame loop. Read its current pose before cancelling an interrupted run.
        const animation = viewport.animate([{ transform: from }, { transform }], {
          duration: galleryTransition.duration * 1000, easing: `cubic-bezier(${galleryTransition.ease.join(",")})`,
        });
        movement.current = animation;
        animation.onfinish = () => {
          if (movement.current !== animation) return;
          movement.current = null;
          setReservedHeight(next);
        };
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node, { box: "border-box" });
    return () => observer.disconnect();
  }, [contentKey, reducedMotion]);
  useEffect(() => () => movement.current?.cancel(), []);
  return <GalleryMotion><div className="r-filter-layout">
    <div className="r-chips-region" inert={!chips.length} aria-hidden={!chips.length}>
      <div ref={content} className="r-chips" data-empty={!chips.length}>
        <AnimatePresence initial={false} mode="popLayout">
          {chips.map(chip => <FilterChip key={chip.key} chip={chip} reducedMotion={reducedMotion} />)}
          {!!chips.length && <motion.button key="clear" layout="position" type="button" className="r-text-action" onClick={clearFilters}
            initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ ...galleryTransition, duration: reducedMotion ? 0 : galleryTransition.duration }}>清除全部</motion.button>}
        </AnimatePresence>
      </div>
    </div>
    <div ref={viewportContent} className="r-filter-content" style={{ bottom: reservedHeight }}>
      {children}
    </div>
  </div></GalleryMotion>;
}

type FilterToggleProps = { filtersOpen: boolean; onFilters: () => void };

export function ImageFilterToggle({ filtersOpen, onFilters }: FilterToggleProps) {
  const filtered = useRows(state => hasActiveFilters(state.query));
  return <Button variant="ghost" className="is-toggle r-image-filter" aria-expanded={filtersOpen} aria-label="图片筛选"
    data-tooltip={filtersOpen ? "收起图片筛选" : "展开图片筛选"}
    data-filtered={filtered} aria-description={filtered ? "已启用筛选" : undefined} onClick={onFilters}>
    <SlidersHorizontal size={16} aria-hidden="true" /><span>图片筛选</span>
  </Button>;
}

export function GalleryLabelToggle() {
  const pinned = useWorkspace(state => state.galleryLabelsPinned);
  const [hovered, setHovered] = useState(false);
  const [held, setHeld] = useState(false);
  useEffect(() => {
    // Give Alt+Arrow navigation time to start without flashing the labels.
    let timer: number | undefined;
    const cancel = () => {
      window.clearTimeout(timer);
      setHeld(false);
    };
    const reset = () => { cancel(); setHovered(false); };
    const down = (event: KeyboardEvent) => {
      if (event.key !== "Alt") { if (event.altKey) cancel(); return; }
      if (event.repeat || event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.target instanceof HTMLElement && (event.target.isContentEditable || event.target.closest("input, textarea, select"))) return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]')) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setHeld(true), 140);
    };
    const up = (event: KeyboardEvent) => { if (event.key === "Alt") cancel(); };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up, true);
    window.addEventListener("blur", reset);
    document.addEventListener("visibilitychange", reset);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up, true);
      window.removeEventListener("blur", reset);
      document.removeEventListener("visibilitychange", reset);
    };
  }, []);
  const label = pinned ? "解锁标签" : held ? "锁定标签" : "图片标签";
  const Icon = held || pinned ? Lock : Eye;
  return <Hint text={pinned ? "点击解锁，恢复悬停预览" : held ? "点击锁定，松开 Alt 后继续显示标签和模型版本" : "悬停或按住 Alt 预览所有图片的标签和模型版本，点击锁定"}>
    <Button variant={held && !pinned ? "primary" : "ghost"} className="r-gallery-label-toggle"
      aria-label={label} aria-pressed={pinned} data-visible={pinned || hovered || held}
      onPointerEnter={event => { if (event.pointerType !== "touch") setHovered(true); }}
      onPointerLeave={() => setHovered(false)} onPointerCancel={() => setHovered(false)}
      onClick={() => {
        setHovered(false);
        useWorkspace.setState({ galleryLabelsPinned: !pinned });
      }}>
      <Icon size={16} aria-hidden="true" /><span>{label}</span>
    </Button>
  </Hint>;
}

export function CanvasSizeControl() {
  const size = useWorkspace(state => state.galleryCardSize);
  const setSize = useWorkspace(state => state.setSize);
  // Keep the thumb responsive while merging intermediate pointer positions.
  // Keyboard adjustments and the final pointer value are always immediate.
  const [draft, setDraft] = useState<number | null>(null);
  const dragging = useRef(false);
  const pending = useRef<number | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const flush = () => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
    if (pending.current !== null) setSize(pending.current);
    pending.current = null;
  };
  useLayoutEffect(() => () => window.clearTimeout(timer.current), []);
  const finish = () => {
    if (!dragging.current) return;
    dragging.current = false;
    flush();
    setDraft(null);
  };
  return <div className="r-size-control"><Grid2X2 size={11} aria-hidden="true" />
    <Slider aria-label="卡片大小" value={[draft ?? size]} min={120} max={400} step={1}
      onPointerDownCapture={event => { dragging.current = event.button === 0; }}
      onValueChange={([value]) => {
        if (!dragging.current) { setSize(value); return; }
        setDraft(value);
        pending.current = value;
        if (timer.current === undefined) timer.current = window.setTimeout(flush, 48);
      }}
      onValueCommit={finish} onLostPointerCapture={finish} onPointerCancel={finish} />
    <Grid2X2 size={15} aria-hidden="true" /></div>;
}

export function ImageActionsMenu() {
  const view = useWorkspace(state => state.viewMode);
  const count = useSelection(selectedCount);
  const inGroup = useGroups(state => state.layout === "shelf" && state.expanded.length > 0);
  const scope = view === "duplicates" ? "主窗口筛选结果，不限于重复图片"
    : view === "group" && inGroup ? "当前分组的筛选结果" : "当前筛选结果";
  const items: MenuItem[] = [
    { label: "多维对比", hint: count ? `使用已选的 ${formatCount(count)} 张图片` : `使用${scope}`, action: compareMultiple },
  ];
  if (view === "gallery") items.push({ label: "查看重复项", action: () => useWorkspace.getState().setView("duplicates") });
  return <Menu trigger={<Button variant="ghost" size="icon" aria-label="更多图片操作" data-tooltip="更多图片操作"><Ellipsis size={18} /></Button>} items={items} />;
}

export function CanvasHeader({ filtersOpen, onFilters }: FilterToggleProps) {
  const view = useWorkspace(state => state.viewMode);
  const query = useRows(state => state.query);
  const matching = useRows(state => state.total);
  const total = useLibrary(state => state.snapshot?.library?.rowCount ?? 0);
  const { frame, header } = useCanvasHeaderMotion(view);
  if (view !== "gallery") return null;
  return <div ref={frame} className="r-canvas-header">
    <header ref={header} key={view} className="r-page-head">
      <h1 className="r-page-title">{viewLabel(view)}
        <span className="r-page-count">{hasActiveFilters(query) && `${formatCount(matching)} / `}{formatCount(total)} 张</span>
      </h1>
      <div className="r-page-actions">
        <GalleryLabelToggle />
        <CanvasSizeControl />
        <ImageSortMenu value={query.sort} onChange={sort => setQuery({ sort })} />
        <ImageFilterToggle filtersOpen={filtersOpen} onFilters={onFilters} />
        <ImageActionsMenu />
      </div>
    </header>
  </div>;
}

/**
 * 各主视图的滚动位置记忆：切走再切回时恢复上次浏览位置。
 * 筛选期间单独保存未筛选时的位置，清除最后一个条件后恢复；
 * 排序或数据集更换时清空，避免恢复到已经失效的位置。
 * 仅视图切换（如 画廊 ↔ 分组）不清空。
 */
const scrollPositions = new Map<string, number>();
export interface GalleryAnchor { index: number; offset: number; center?: boolean }
interface VisibleRange { first: number; last: number; anchor?: GalleryAnchor }
const visibleRanges = new Map<string, VisibleRange>();
let unfilteredRanges: Map<string, VisibleRange> | null = null;
let scrollPositionsVersion = 0;
let unfilteredPositions: Map<string, number> | null = null;
let showingFilteredRows = false;

export interface ScrollSnapshot {
  positions: [string, number][];
  ranges: [string, VisibleRange][];
  unfilteredPositions: [string, number][] | null;
  unfilteredRanges: [string, VisibleRange][] | null;
  filtered: boolean;
}

/** Independent snapshots also retain the original position used by “clear filters”. */
export function captureScrollSnapshot(): ScrollSnapshot {
  return structuredClone({
    positions: [...scrollPositions], ranges: [...visibleRanges],
    unfilteredPositions: unfilteredPositions ? [...unfilteredPositions] : null,
    unfilteredRanges: unfilteredRanges ? [...unfilteredRanges] : null,
    filtered: showingFilteredRows,
  });
}

export function applyScrollSnapshot(snapshot: ScrollSnapshot): void {
  const copy = structuredClone(snapshot);
  scrollPositions.clear();
  visibleRanges.clear();
  for (const [key, top] of copy.positions) scrollPositions.set(key, top);
  for (const [key, range] of copy.ranges) visibleRanges.set(key, range);
  unfilteredPositions = copy.unfilteredPositions ? new Map(copy.unfilteredPositions) : null;
  unfilteredRanges = copy.unfilteredRanges ? new Map(copy.unfilteredRanges) : null;
  showingFilteredRows = copy.filtered;
  scrollPositionsVersion += 1;
}

export function saveScrollPosition(key: string, top: number): void {
  scrollPositions.set(key, top);
}

export function savedScrollPosition(key: string): number {
  return scrollPositions.get(key) ?? 0;
}

/** 仅记录可见区的首尾序号，恢复时直接加载对应页，不保留额外行数据。 */
export function rememberVisibleRange(key: string, first: number, last: number, anchor?: GalleryAnchor): void {
  visibleRanges.set(key, anchor ? { first, last, anchor } : { first, last });
}

export function savedGalleryAnchor(key: string) {
  return visibleRanges.get(key)?.anchor;
}

export function filterReturnRange(key: string): VisibleRange | undefined {
  return unfilteredRanges?.get(key);
}

export function clearScrollPositions(filtered = false): void {
  unfilteredPositions = null;
  unfilteredRanges = null;
  visibleRanges.clear();
  showingFilteredRows = filtered;
  scrollPositions.clear();
  scrollPositionsVersion += 1;
}

/** 请求开始时记录原位置，成功换入结果时才切换位置，失败/过时请求不消费记忆。 */
export function prepareFilterScrollPositions(filtered: boolean): () => void {
  const snapshot = prepareFilterScrollSnapshot(filtered);
  return () => applyScrollSnapshot(snapshot);
}

/** The requested destination is also available while its rows are still loading. */
export function prepareFilterScrollSnapshot(filtered: boolean, preservePosition = false): ScrollSnapshot {
  if (filtered && !showingFilteredRows && unfilteredPositions === null) {
    unfilteredPositions = new Map(scrollPositions);
    unfilteredRanges = new Map(visibleRanges);
  }
  // Deduplication changes the display mode in place, but must still maintain
  // the original unfiltered position for later filters and history navigation.
  const target = preservePosition ? new Map(scrollPositions) : !filtered && unfilteredPositions !== null
    ? new Map(unfilteredPositions)
    : new Map<string, number>();
  return structuredClone({
    positions: [...target],
    ranges: preservePosition ? [...visibleRanges] : !filtered && unfilteredRanges ? [...unfilteredRanges] : [],
    unfilteredPositions: filtered && unfilteredPositions ? [...unfilteredPositions] : null,
    unfilteredRanges: filtered && unfilteredRanges ? [...unfilteredRanges] : null,
    filtered,
  });
}

export function scrollPositionVersion(): number {
  return scrollPositionsVersion;
}

/**
 * 恢复保存的滚动位置。恢复瞬间内容高度可能尚未就绪（成员异步加载、
 * content-visibility 离屏区块只有预估高度），首次赋值会被浏览器钳制；
 * 因此按帧重试直到生效，用户主动滚动或元素卸载时立即放弃。
 * onSettled 在重试结束（成功、放弃或超时）时调用；恢复期间浏览器钳制
 * 产生的 scroll 事件不代表用户位置，调用方应在结束前跳过位置保存。
 * 返回取消函数，供页面切换或组件卸载时停止尚未完成的恢复。
 */
export function restoreScrollPosition(
  el: HTMLElement,
  key: string,
  maxFrames = 60,
  onApplied?: (top: number) => void,
  onSettled?: () => void,
): () => void {
  const target = savedScrollPosition(key);
  const version = scrollPositionsVersion;
  let cancelled = false;
  const cancel = () => { cancelled = true; };
  if (target <= 0) {
    el.scrollTop = 0;
    onApplied?.(0);
    onSettled?.();
    return cancel;
  }
  let applied = -1;
  let frames = 0;
  const attempt = (): void => {
    // 新结果已切换：旧恢复任务不能再把新列表拉回旧坐标。
    if (cancelled || version !== scrollPositionsVersion) return;
    if (!el.isConnected || (applied >= 0 && Math.abs(el.scrollTop - applied) > 1)) {
      onSettled?.();
      return;
    }
    el.scrollTop = target;
    applied = el.scrollTop;
    onApplied?.(applied);
    frames += 1;
    if (Math.abs(applied - target) > 1 && frames < maxFrames) {
      requestAnimationFrame(attempt);
    } else {
      onSettled?.();
    }
  };
  attempt();
  return cancel;
}

/** 提示词文档：记住上次打开的文档，切走再切回时恢复（与筛选无关，不随滚动位置清空）。 */
let lastPromptDocId: string | null = null;

export function rememberPromptDoc(docId: string | null): void {
  lastPromptDocId = docId;
}

export function lastPromptDoc(): string | null {
  return lastPromptDocId;
}

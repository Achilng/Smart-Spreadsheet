import { listGroups, bookmarkPosition, filteredGroupCounts, listDedupeClusters } from "../../lib/api";
import { errorText } from "../../lib/utils/format";
import { type Bookmark, bookmarkQuery, type Point, useBookmarks } from "./bookmarks";
import { useDuplicates, loadClusterMembers } from "./duplicates";
import { useGroups, loadGroupMembers } from "./groups";
import { PAGE_SIZE, useLibrary, useRows } from "./library";
import { navigateBookmark, useNavigation } from "./navigation";
import { notify } from "./notices";
import { useWorkspace } from "./workspace";

// The mounted gallery owns its aspect ratios, measured width and page cache.
type GalleryScroller = (index: number) => boolean;
let scrollGallery: GalleryScroller | undefined;
export function registerGalleryScroller(scroll: GalleryScroller) {
  scrollGallery = scroll;
  return () => { if (scrollGallery === scroll) scrollGallery = undefined; };
}

type Scroller = (key: string, index?: number) => boolean;
let scrollSection: Scroller | undefined;
export function registerSectionScroller(scroll: Scroller) {
  scrollSection = scroll;
  return () => { if (scrollSection === scroll) scrollSection = undefined; };
}

async function matchingSearch(key: string, search: string) {
  const name = key === "ungrouped" ? "未分组" : (await listGroups()).find(g => String(g.id) === key)?.name;
  return name?.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()) ? search : "";
}

async function resolve(mark: Bookmark) {
  const [query, mode] = bookmarkQuery(mark);
  let key: string | undefined;
  if (mark.keys.length) {
    const keys = new Set(mark.route.view === "duplicates"
      ? (await listDedupeClusters(mode, query)).map(c => c.key)
      : (await filteredGroupCounts(query)).map(([id]) => String(id ?? "ungrouped")));
    key = mark.keys.find(candidate => keys.has(candidate));
    if (key === undefined) throw new Error("原相册和附近的相册都已不在列表中，书签仍保留");
    if (key !== mark.keys[0]) return { point: { key }, hint: "原相册已不在列表中，已定位到当时相邻的相册" };
  }
  if (!mark.ids.length) return { point: { key }, hint: "" };
  const match = await bookmarkPosition(query, mode, key ?? null, mark.ids);
  if (!match) {
    if (key !== undefined) return { point: { key }, hint: "原图和附近的图片已不在列表中，已定位到原相册" };
    throw new Error("原图和附近的图片已不在列表中，书签仍保留");
  }
  const [rowId, index] = match;
  return { point: { key, rowId, index }, hint: mark.ids[0] === rowId ? "" : "原图已不在列表中，已定位到当时相邻的图片" };
}

function scrollToPoint(point: Point) {
  const main = document.querySelector(".r-main-area");
  const grid = main?.querySelector<HTMLElement>(".r-gallery, .r-table");
  if (grid && point.index !== undefined && grid.clientWidth > 0) {
    if (grid.matches(".r-gallery")) return scrollGallery?.(point.index);
    grid.scrollTop = Math.max(0, point.index * useWorkspace.getState().tableRowHeight - 16);
    return true;
  }
  return point.key !== undefined && scrollSection?.(point.key, point.index);
}

function highlight(point: Point) {
  const nodes = document.querySelectorAll<HTMLElement>(".r-main-area :is(.r-section-list,.r-table,.r-gallery) :is([data-album-key],[data-bookmark-row])");
  for (const node of nodes) {
    if (point.rowId !== undefined ? node.dataset.bookmarkRow !== String(point.rowId) : node.dataset.albumKey !== point.key) continue;
    const viewport = node.closest(".r-section-list,.r-table,.r-gallery");
    if (!viewport) continue;
    const bounds = viewport.getBoundingClientRect(), rect = node.getBoundingClientRect();
    if (rect.bottom <= bounds.top || rect.top >= bounds.bottom) continue;
    node.classList.add("r-bookmark-arrival");
    setTimeout(() => node.classList.remove("r-bookmark-arrival"), 1700);
    return true;
  }
  return false;
}

const frame = () => new Promise<void>(done => requestAnimationFrame(() => done()));
export async function jumpBookmark(mark: Bookmark) {
  if (useBookmarks.getState().jumping || useNavigation.getState().restoring) return;
  const origin = useNavigation.getState().token;
  const library = useLibrary.getState().snapshot?.dataDirectory;
  const valid = () => library === useLibrary.getState().snapshot?.dataDirectory && useBookmarks.getState().items.includes(mark);
  useBookmarks.setState({ jumping: true });
  const abort = new AbortController();
  const cancel = () => abort.abort();
  const events = ["wheel", "pointerdown", "keydown"] as const;
  for (const event of events) window.addEventListener(event, cancel, { signal: abort.signal, capture: true });
  try {
    const { point, hint }: { point: Point; hint: string } = await resolve(mark);
    if (!valid() || abort.signal.aborted || origin !== useNavigation.getState().token) return;
    const { key, rowId, index } = point;
    const expanded = key !== undefined && (rowId !== undefined || (mark.layout === "list" && mark.expanded && key === mark.keys[0])) ? [key] : [];
    const route = { ...mark.route };
    // A group may have been renamed so that it no longer matches the shelf search.
    const search = route.view === "group" && mark.search && key !== undefined
      ? await matchingSearch(key, mark.search) : mark.search;
    if (!valid() || abort.signal.aborted) return;
    if (route.view !== "duplicates") {
      route.duplicateMode = useDuplicates.getState().mode;
      route.duplicateSort = useDuplicates.getState().sortByCount;
    }
    if (route.view !== "group") route.groupSort = useGroups.getState().sortByCount;
    if (!await navigateBookmark(route, mark.layout, search, expanded, index)) return;
    if (key !== undefined && index !== undefined && index >= PAGE_SIZE) {
      const load = route.view === "duplicates" ? loadClusterMembers : loadGroupMembers;
      await load(key, Math.floor(index / PAGE_SIZE));
    }
    // Allow the virtualizer to measure the destination after the filters and
    // sidebar settle. Never fight an intentional user scroll during loading.
    for (let i = 0; i < 180; i++) {
      await frame();
      if (!valid() || abort.signal.aborted || useNavigation.getState().token !== origin + 1 || useWorkspace.getState().viewMode !== route.view) return;
      const section = route.view === "duplicates" ? useDuplicates.getState() : useGroups.getState();
      if (useRows.getState().error || (key !== undefined && (section.error || section.members[key]?.errors.size))) break;
      if (key !== undefined && (section.loading || section.members[key]?.loading)) continue;
      if (!scrollToPoint(point)) continue;
      await frame();
      if (abort.signal.aborted || !valid()) return;
      if (highlight(point)) {
        useBookmarks.setState({ active: mark.id });
        if (hint) notify(hint);
        return;
      }
    }
    notify("未能定位到书签，请检查加载状态后重试", "error");
  } catch (error) {
    if (valid()) notify(errorText(error), "error");
  } finally {
    cancel();
    if (library === useLibrary.getState().snapshot?.dataDirectory) useBookmarks.setState({ jumping: false });
  }
}

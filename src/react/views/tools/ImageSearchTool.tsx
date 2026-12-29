import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { open } from "@tauri-apps/plugin-dialog";
import { ImageUp } from "lucide-react";
import { getRowsByIds, searchSimilarImages, type SimilarImageMatch } from "../../../lib/api";
import { errorText, formatCount } from "../../../lib/utils/format";
import { trimPageCache } from "../../../lib/utils/page-cache";
import { openRowInMainWindow } from "../../../lib/windows/toolbox";
import { useNativeDrop } from "../../state/tools/use-native-drop";
import { dismissNotice, notify, useNotices } from "../../state/notices";
import { runTask, useTasks } from "../../state/tasks";
import { Thumbnail } from "../../ui/Thumbnail";
import { Button } from "../../ui/controls";
import { ToolCard, ToolError, ToolPage, fileName } from "./shared";

const extensions = ["png", "jpg", "jpeg", "bmp", "gif", "webp", "tif", "tiff"];
const PAGE_SIZE = 64;
type Names = Map<number, string>;
type Results = { matches: SimilarImageMatch[]; initial: Names; id: number };

async function readNames(matches: SimilarImageMatch[], page: number): Promise<Names> {
  const ids = matches.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map(match => match.rowId);
  const rows = await getRowsByIds(ids);
  return new Map(rows.map(row => [row.id, fileName(row.imagePath ?? row.storedImagePath ?? `图片 #${row.id}`)]));
}

function useNames({ matches, initial }: Results, active: boolean, first: number, end: number) {
  const pending = useRef(false);
  const [pages, setPages] = useState(() => new Map<number, Names | string>([[0, initial]]));
  const startPage = Math.floor(first / PAGE_SIZE), endPage = Math.ceil(end / PAGE_SIZE);
  const needed = useMemo(() => Array.from({ length: endPage - startPage }, (_, i) => startPage + i), [startPage, endPage]);
  const failed = needed.find(page => typeof pages.get(page) === "string");
  const error = failed !== undefined ? pages.get(failed) : undefined;

  const receive = useEffectEvent((page: number, names: Names | string) => {
    pending.current = false;
    setPages(previous => trimPageCache(new Map(previous).set(page, names), new Set([0, ...needed]), 4));
  });
  useEffect(() => {
    if (!active || pending.current) return;
    const missing = needed.find(page => !pages.has(page));
    if (missing === undefined) return;
    pending.current = true;
    void readNames(matches, missing).catch(errorText).then(names => receive(missing, names));
  }, [active, matches, needed, pages]);

  useEffect(() => {
    if (!active || failed === undefined || typeof error !== "string") return;
    const actions = [{ label: "重试", run: () => setPages(previous => {
      const next = new Map(previous);
      next.delete(failed);
      return next;
    }) }];
    notify(`无法读取图片名称：${error}`, "error", actions);
    return () => {
      const notice = useNotices.getState().notices.find(item => item.actions === actions);
      if (notice) dismissNotice(notice.id);
    };
  }, [active, failed, error]);
  return pages;
}

// Reserve unscaled rows for the first and last Tab stops and their neighbours.
function scrollShift(top: number, travel: number, excess: number, stride: number) {
  const edge = 6 * stride;
  return excess ? Math.round(excess * Math.max(0, Math.min(1, (top - edge) / (travel - 2 * edge)))) : 0;
}

function useGrid(count: number, active: boolean) {
  const grid = useRef<HTMLDivElement>(null);
  const [range, setRange] = useState({ columns: Math.min(count, PAGE_SIZE), stride: 0, gap: 0, first: 0, end: 1, shift: 0, excess: 0 });
  useLayoutEffect(() => {
    const node = grid.current, panel = node?.closest<HTMLElement>(".rt-panel");
    const card = node?.firstElementChild;
    if (!active || count <= PAGE_SIZE || !panel || !node || !card) return;
    let columns: number, stride = 0, gap: number, excess: number;
    let previous: typeof range | undefined;
    const scroll = (event?: Event) => {
      if (!stride) return;
      const top = panel.scrollTop - node.offsetTop;
      const total = Math.ceil(count / columns);
      const travel = total * stride - excess - gap - panel.clientHeight;
      const shift = scrollShift(top, travel, excess, stride);
      const first = Math.min(total - 1, Math.max(0, Math.floor((top + shift) / stride) - 1));
      const end = Math.max(first + 1, Math.min(total, Math.ceil((top + shift + panel.clientHeight) / stride) + 1));
      if (previous && previous.columns === columns && previous.stride === stride && previous.gap === gap
        && previous.first === first && previous.end === end && previous.shift === shift && previous.excess === excess
      ) return;
      const disjointRange = event && previous && (first >= previous.end || end <= previous.first);
      const next = { columns, stride, gap, first, end, shift, excess };
      previous = next;
      if (disjointRange) flushSync(() => setRange(next));
      else setRange(next);
    };
    const observer = new ResizeObserver(() => {
      if (!node.clientWidth) return;
      const style = getComputedStyle(node);
      columns = style.gridTemplateColumns.split(" ").length;
      gap = parseFloat(style.rowGap);
      // Recover Blink's 1/64 px row height. Fractional rounding accumulates across thousands of rows.
      const zoom = node.currentCSSZoom || 1;
      const units = 64 * zoom;
      stride = Math.round(parseFloat(getComputedStyle(card).height) * units) / units + gap;
      // Blink caps scroll height at 2^25 px. Compress only off-screen gaps in exceptionally tall grids.
      const limit = 32_000_000 / Math.max(1, devicePixelRatio, zoom);
      excess = Math.max(0, Math.ceil(count / columns) * stride - limit);
      scroll();
    });
    observer.observe(panel); observer.observe(node); observer.observe(card);
    if (node.parentElement) observer.observe(node.parentElement);
    panel.addEventListener("scroll", scroll, { passive: true });
    return () => { observer.disconnect(); panel.removeEventListener("scroll", scroll); };
  }, [count, active]);
  return { grid, ...range };
}

function SearchResults({ result, active, opening, locate }: {
  result: Results; active: boolean; opening: number | null; locate: (rowId: number) => Promise<void>;
}) {
  const { matches } = result;
  const [focused, setFocused] = useState<number | null>(null);
  const { grid, columns, stride, gap, first, end, shift, excess } = useGrid(matches.length, active);
  const names = useNames(result, active, first * columns, Math.min(matches.length, end * columns));
  const last = Math.ceil(matches.length / columns) - 1;
  // Native Tab and Shift+Tab must cross both viewport edges, even after scrolling away from focus.
  const rows = new Set([0]);
  if (stride) rows.add(last);
  for (let i = first; i < end; i++) rows.add(i);
  if (focused !== null) {
    const row = Math.floor(focused / columns);
    for (let i = Math.max(0, row - 1); i <= Math.min(last, row + 1); i++) rows.add(i);
  }

  function focus(index: number, button: HTMLButtonElement) {
    setFocused(index);
    if (!excess || !button.matches(":focus-visible")) return;
    const node = grid.current;
    const panel = node?.closest<HTMLElement>(".rt-panel");
    if (!node || !panel) return;
    const travel = (last + 1) * stride - gap - panel.clientHeight;
    const scroll = panel.scrollTop - node.offsetTop;
    const top = scroll + scrollShift(scroll, travel - excess, excess, stride);
    const target = Math.floor(index / columns) * stride;
    if (target >= top && target + stride - gap <= top + panel.clientHeight) return;
    // Native focus scrolls in physical pixels. Invert the compression for the focused result.
    const center = target + (stride - gap - panel.clientHeight) / 2;
    panel.scrollTop = node.offsetTop + center - scrollShift(center, travel, excess, stride);
  }

  const cards: ReactNode[] = [];
  let previous = -1, bottom = 0;
  const ordered = [...rows].sort((a, b) => a - b);
  for (const [index, row] of ordered.entries()) {
    if (row > previous + 1) {
      const remaining = ordered.length - index - 1;
      const top = Math.min(row * stride - shift, (last - remaining) * stride - excess);
      if (top > bottom + gap) {
        cards.push(<div key={`space:${row}`} aria-hidden style={{ gridColumn: "1 / -1", height: top - bottom - gap }} />);
        bottom = top;
      }
    }
    bottom += stride;
    previous = row;
    for (let i = row * columns; i < Math.min(matches.length, (row + 1) * columns); i++) {
      const { rowId, distance } = matches[i];
      const page = names.get(Math.floor(i / PAGE_SIZE));
      const name = (page instanceof Map ? page.get(rowId) : undefined) ?? `图片 #${rowId}`;
      cards.push(<button className="rt-image-result" data-tooltip="在主窗口图库中定位" key={rowId}
        disabled={opening !== null} onFocus={event => focus(i, event.currentTarget)} onClick={() => void locate(rowId)}>
        {matches.length <= PAGE_SIZE || (stride > 0 && row >= first && row < end) || focused === i
          ? <Thumbnail rowId={rowId} alt={name} /> : <div className="r-image" />}
        <strong data-tooltip={name}>{name}</strong>
        <small>{opening === rowId ? "正在主窗口中打开…" : `${distance === 0 ? "完全匹配" : distance <= 3 ? "极高相似" : distance <= 6 ? "高度相似" : "可能相似"} · 距离 ${distance}`}</small>
      </button>);
    }
  }
  return <><h3>搜索结果 · {formatCount(matches.length)} 张</h3>
    <div className="rt-image-grid" data-windowed={matches.length > PAGE_SIZE || undefined} ref={grid} onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget)) setFocused(null);
    }}>{cards}</div>
  </>;
}

export default function ImageSearchTool({ active }: { active: boolean }) {
  const [path, setPath] = useState<string | null>(null), [result, setResult] = useState<Results | null>(null);
  const [searching, setSearching] = useState(false), [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState<number | null>(null);
  const zone = useRef<HTMLDivElement>(null), pending = useRef(false), busy = useTasks(state => state.busy);
  const sequence = useRef(0);
  async function locate(rowId: number) {
    setOpening(rowId);
    try { await openRowInMainWindow(rowId); }
    catch (cause) { notify(`无法在主窗口打开图片：${errorText(cause)}`, "error"); }
    finally { setOpening(null); }
  }
  async function search(value: string) {
    if (pending.current || busy) return;
    pending.current = true; setPath(value); setResult(null); setSearching(true); setError(null);
    try {
      await runTask("搜索相似图片", async () => {
        const matches = await searchSimilarImages(value, 10);
        const initial = matches.length ? await readNames(matches, 0) : new Map<number, string>();
        setResult({ matches, initial, id: ++sequence.current });
      });
    } catch (cause) { setError(errorText(cause)); }
    finally { pending.current = false; setSearching(false); }
  }
  const dragging = useNativeDrop(active, busy || searching, zone, async paths => { if (paths.length !== 1 || !extensions.includes(paths[0].split(".").pop()?.toLowerCase() ?? "")) { setError(paths.length > 1 ? "请一次只拖入一张参考图片。" : "请拖入支持的图片文件（PNG、JPG、BMP、GIF、WebP 或 TIFF）。"); return; } await search(paths[0]); }, setError);
  async function choose() { try { const value = await open({ multiple: false, directory: false, title: "选择用于搜索的图片", filters: [{ name: "图片", extensions }] }); if (typeof value === "string") await search(value); } catch (cause) { setError(errorText(cause)); } }
  return <ToolPage><div ref={zone} className={dragging ? "rt-drop is-dragging" : "rt-drop"}><ToolCard className="rt-row"><ImageUp size={26} /><div><h3>{dragging ? "松开即可开始搜索" : "选择或拖入一张参考图片"}</h3><p>工具会计算参考图的感知哈希，并返回距离不超过 10 的库内图片。</p><small>支持 PNG、JPG、BMP、GIF、WebP 和 TIFF</small></div><Button variant="primary" disabled={busy || searching} onClick={() => void choose()}>{searching ? "搜索中…" : path ? "换一张图片" : "选择图片…"}</Button></ToolCard></div>{path && <p data-tooltip={path}>参考图片　{fileName(path)}</p>}<ToolError error={error} />{searching ? <div className="rt-empty" role="status">正在搜索相似图片…</div> : result && !result.matches.length ? <div className="rt-empty"><strong>没有找到相似图片</strong><p>可以先到“设置 → 资料库维护”刷新感知哈希后再试。</p></div>
    : result && <SearchResults key={result.id} result={result} active={active} opening={opening} locate={locate} />}</ToolPage>;
}

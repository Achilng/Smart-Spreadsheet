import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { ArrowLeft, ChevronDown, ChevronUp, ZoomIn } from "lucide-react";
import { Button } from "../../ui/controls";
import { useImage, thumbnails } from "../../ui/use-image";
import { cellKey, dimensions, keys, type Axis, type Dataset, type GridProps } from "./model";
import "./grid.css";

type Point = { row: number; col: number };
type Area = { facet: number; first: Point; last: Point };
type Focus = { area: Area; size: number; rows: Axis; cols: Axis };
type Scroll = { top: number; left: number };
type GridState = GridProps & {
  overrides: Set<string>;
  toggle: (key: string) => void;
  area: Area | null;
  select: (area: Area) => void;
};
const headerHeight = 34;
const spacing = (size: number) => size < 80 ? { inset: 2, stackBar: 20 } : { inset: 6, stackBar: 30 };
const maxLength = 12_000_000;
const origin = { top: 0, left: 0 };
const clamp = (value: number, lower: number, upper: number) => Math.max(lower, Math.min(value, upper));

function logicalOffset(scroll: number, length: number, view: number) {
  if (length <= maxLength) return scroll;
  return Math.round(scroll * (length - view) / (maxLength - view));
}

function useViewport(initial: Scroll, remember?: (scroll: Scroll) => void) {
  const ref = useRef<HTMLDivElement>(null);
  const [bounds, setBounds] = useState({ width: 0, height: 0, ...initial });
  useLayoutEffect(() => {
    const node = ref.current!;
    const measure = () => {
      const width = node.clientWidth, height = node.clientHeight;
      setBounds(previous => previous.width === width && previous.height === height ? previous : { ...previous, width, height });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    measure();
    node.scrollTo(initial.left, initial.top);
    const scroll = () => {
      const position = { top: node.scrollTop, left: node.scrollLeft };
      setBounds(previous => ({ ...previous, ...position }));
      remember?.(position);
    };
    node.addEventListener("scroll", scroll);
    return () => {
      observer.disconnect();
      node.removeEventListener("scroll", scroll);
    };
  }, []);
  return { ...bounds, ref };
}

function indexAt(offsets: Float64Array, position: number) {
  let low = 0, high = offsets.length - 1;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (offsets[middle] <= position) low = middle;
    else high = middle;
  }
  return low;
}

function matches(axis: Axis, previous: Axis, start: number, end: number) {
  if (axis === previous) return true;
  if (end >= axis.items.length || axis.dims.join() !== previous.dims.join()) return false;
  for (let index = start; index <= end; index++) {
    if (previous.items[index].some((value, level) => value !== axis.items[index][level])) return false;
  }
  return true;
}

function metrics(state: GridState, area: Area | null) {
  const { matrix, size, expanded, limited, overrides } = state;
  const { inset, stackBar } = spacing(size);
  const first = area?.first ?? { row: 0, col: 0 };
  const last = area?.last ?? { row: matrix.rows.items.length - 1, col: matrix.cols.items.length - 1 };
  const rowCount = last.row - first.row + 1, colCount = last.col - first.col + 1;
  const rows = new Float64Array(rowCount + 1);
  const cols = new Float64Array(colCount + 1);
  const pitch = size + inset;
  const maxLines = limited ? 2 : Infinity;
  if (expanded || overrides.size) {
    function include(key: string, ids?: number[]) {
      if (!ids || ids.length < 2 || expanded === overrides.has(key)) return;
      const [facet, row, col] = key.split(":").map(Number);
      if (area && (facet !== area.facet || row < first.row || row > last.row || col < first.col || col > last.col)) return;
      const line = row - first.row + 1;
      rows[line] = Math.max(rows[line], stackBar + Math.min(maxLines, Math.ceil(ids.length / 2)) * pitch);
      cols[col - first.col + 1] = 2 * pitch + 10;
    }
    if (expanded) matrix.cells.forEach((ids, key) => include(key, ids));
    else overrides.forEach(key => include(key, matrix.cells.get(key)));
  }
  for (let index = 1; index <= rowCount; index++) rows[index] = rows[index - 1] + inset + Math.max(pitch, rows[index]);
  for (let index = 1; index <= colCount; index++) cols[index] = cols[index - 1] + inset + Math.max(pitch, cols[index]);
  return { rows, cols, first, width: cols[colCount], height: rows[rowCount] };
}

function Photo({ id, data, show }: { id: number; data: Dataset; show: () => void }) {
  const image = useImage(thumbnails, id);
  const index = data.index.get(id)!;
  const description = keys.map(dim => `${dimensions[dim]}：${data.choices[dim][data.values[dim][index]]?.label ?? "未知"}`).join("\n");
  return <button type="button" className="mdg-photo" title={description} aria-label={`查看大图 #${id}，${description}`} onClick={show}>
    {image.url ? <img src={image.url} decoding="async" draggable={false} alt="" /> : image.error ? "读取失败" : null}
  </button>;
}

function Stack({ state, ids, name, top, bottom }: { state: GridState; ids: number[]; name: string; top: number; bottom: number }) {
  const { data, size, open, limited } = state;
  const { inset, stackBar } = spacing(size);
  const [scroll, setScroll] = useState(0);
  const pitch = size + inset;
  const total = Math.ceil(ids.length / 2) * pitch;
  const height = limited ? Math.min(total, 2 * pitch) : total;
  const offset = logicalOffset(Math.min(scroll, total - height), total, height);
  const visibleTop = limited ? offset : Math.max(0, top - inset - stackBar);
  const visibleBottom = limited ? offset + height : Math.min(total, bottom - inset - stackBar);
  const start = Math.max(0, Math.floor(visibleTop / pitch)) * 2;
  const end = Math.min(ids.length, Math.ceil(visibleBottom / pitch) * 2);
  const photos: ReactNode[] = [];
  for (let index = start; index < end; index++) {
    const position = Math.floor(index / 2) * pitch;
    photos.push(<div key={ids[index]} className="mdg-tile" style={{ width: size, height: size, left: (index % 2) * pitch, top: position - (limited ? offset : visibleTop) }}>
      <Photo id={ids[index]} data={data} show={() => open(ids, index)} />
    </div>);
  }
  return <>
    <button type="button" className="mdg-collapse" title={`${ids.length.toLocaleString()} 张 · 收起这一叠`} onClick={() => state.toggle(name)}>
      {size < 80 ? "收起" : `${ids.length.toLocaleString()} 张 · 收起`} <ChevronUp size={14} />
    </button>
    {limited
      ? <div className="mdg-inside" style={{ height }} onScroll={event => setScroll(event.currentTarget.scrollTop)}>
        <div style={{ height: Math.min(total, maxLength) }}><div className="mdg-plane" style={{ height }}>{photos}</div></div>
      </div>
      : <div className="mdg-tiles" style={{ top: Math.max(0, inset + stackBar - top) }}>{photos}</div>}
  </>;
}

function headers(axis: Axis, offsets: Float64Array, shift: number, levelSize: number, view: number, base: number, vertical: boolean, state: GridState) {
  const nodes: ReactNode[] = [];
  const first = indexAt(offsets, shift), last = Math.min(indexAt(offsets, shift + view - 1) + 1, offsets.length - 1);
  for (let level = 0; level < axis.dims.length; level++) {
    const dim = axis.dims[level];
    let start = first;
    while (start < last) {
      const item = axis.items[start + base], value = item[level];
      let end = start + 1;
      while (end < last && item.every((entry, depth) => depth > level || entry === axis.items[end + base][depth])) end++;
      const from = Math.max(0, offsets[start] - shift);
      const length = Math.min(view, offsets[end] - shift) - from;
      const style = vertical
        ? { top: from, height: length, width: levelSize, left: levelSize * level }
        : { left: from, width: length, height: levelSize, top: levelSize * level };
      const choice = state.data.choices[dim][value];
      const label = state.label(dim, value);
      nodes.push(<div key={`${level}:${start}`} className="mdg-header" style={style} title={`${dimensions[dim]}：${choice.text || choice.label}`}>
        {vertical && levelSize >= 78 && length >= 60 && <small>{dimensions[dim]}</small>}
        <span className={label !== choice.label ? "mdg-diff" : undefined}>{label}</span>
      </div>);
      start = end;
    }
  }
  return nodes;
}

type SheetProps = {
  state: GridState;
  layout: ReturnType<typeof metrics>;
  facet: number;
  positions: Map<number, Scroll>;
};

function Sheet({ state, layout, facet, positions }: SheetProps) {
  const { matrix, size, area, selecting, select } = state;
  const { inset } = spacing(size);
  const { rows, cols, first } = layout;
  const viewport = useViewport(positions.get(facet) ?? origin, scroll => positions.set(facet, scroll));
  const { width, height } = viewport;
  const rowLevels = matrix.rows.dims.length, colLevels = matrix.cols.dims.length;
  const levelSize = clamp(Math.floor(width * .4 / (rowLevels || 1)), 48, 124);
  const side = rowLevels * levelSize, head = colLevels * headerHeight;
  const tableHeight = head + layout.height, tableWidth = side + layout.width;
  const top = logicalOffset(viewport.top, tableHeight, height), left = logicalOffset(viewport.left, tableWidth, width);
  const viewHeight = height - head, viewWidth = width - side;
  const anchor = useRef<Point | null>(null);
  function point(event: PointerEvent<HTMLDivElement>) {
    const box = event.currentTarget.getBoundingClientRect();
    return {
      row: first.row + indexAt(rows, top + event.clientY - box.top),
      col: first.col + indexAt(cols, left + event.clientX - box.left),
    };
  }
  function drag(event: PointerEvent<HTMLDivElement>) {
    const start = anchor.current;
    if (!start || !selecting) return;
    const end = point(event);
    select({
      facet,
      first: { row: Math.min(start.row, end.row), col: Math.min(start.col, end.col) },
      last: { row: Math.max(start.row, end.row), col: Math.max(start.col, end.col) },
    });
  }
  const cells: ReactNode[] = [];
  for (let row = indexAt(rows, top); row + 1 < rows.length && rows[row] < top + viewHeight; row++) {
    for (let col = indexAt(cols, left); col + 1 < cols.length && cols[col] < left + viewWidth; col++) {
      const name = cellKey(facet, row + first.row, col + first.col);
      const ids = matrix.cells.get(name);
      const unfolded = ids && ids.length > 1 && state.expanded !== state.overrides.has(name);
      const cellTop = rows[row] - top;
      const clipped = unfolded && !state.limited ? Math.max(-cellTop, 0) : 0;
      const style = { left: cols[col] - left, top: cellTop + clipped, width: cols[col + 1] - cols[col], height: Math.min(rows[row + 1] - rows[row] - clipped, maxLength) };
      cells.push(<div key={name} className="mdg-cell" style={style}>
        {ids && (unfolded
          ? <Stack key={`${ids[0]}:${state.limited}`} state={state} ids={ids} name={name} top={clipped} bottom={viewHeight - cellTop} />
          : cellTop + size + inset > 0 && <div className="mdg-cover" style={{ width: size, height: size }}>
            <Photo id={ids[0]} data={state.data} show={() => state.open(ids, 0)} />
            {ids.length > 1 && <button type="button" title={`展开这一叠 · ${ids.length.toLocaleString()} 张`} className="mdg-expand" onClick={() => state.toggle(name)}>
              {size < 80 && ids.length.toLocaleString().length * 7 + 10 > size ? <ChevronDown size={12} /> : `×${ids.length.toLocaleString()}`}
              {size >= 80 && <ChevronDown size={14} />}
            </button>}
          </div>)}
      </div>);
    }
  }
  return <div className="mdg-sheet" ref={viewport.ref} tabIndex={0} aria-label="图片对比表">
    <div style={{ width: Math.min(maxLength, tableWidth), height: Math.min(maxLength, tableHeight) }}>
      <div className="mdg-plane" style={{ width, height }}>
        <div className="mdg-corner" style={{ width: side, height: head }}>
          {matrix.cols.dims.map(dim => <div key={dim} title={dimensions[dim]}>{dimensions[dim]} →</div>)}
        </div>
        <div className="mdg-axis" style={{ left: side, top: 0, right: 0, height: head }}>
          {headers(matrix.cols, cols, left, headerHeight, viewWidth, first.col, false, state)}
        </div>
        <div className="mdg-axis mdg-vertical" style={{ left: 0, top: head, bottom: 0, width: side }}>
          {headers(matrix.rows, rows, top, levelSize, viewHeight, first.row, true, state)}
        </div>
        <div className="mdg-cells" data-selecting={selecting} style={{ top: head, left: side }}
          onPointerDown={event => {
            if (!selecting || event.button !== 0) return;
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            anchor.current = point(event);
            drag(event);
          }} onPointerMove={drag} onLostPointerCapture={() => { anchor.current = null; }}>
          {cells}
          {area?.facet === facet && <div className="mdg-selected" style={{
            top: rows[area.first.row - first.row] - top, left: cols[area.first.col - first.col] - left,
            height: rows[area.last.row - first.row + 1] - rows[area.first.row - first.row],
            width: cols[area.last.col - first.col + 1] - cols[area.first.col - first.col],
          }} />}
        </div>
      </div>
    </div>
  </div>;
}

function FacetTitle({ state, facet }: { state: GridState; facet: number }) {
  const { dims, items } = state.matrix.facets;
  const title = dims.map((dim, level) => `${dimensions[dim]}：${state.data.choices[dim][items[facet][level]].text}`).join("\n");
  return <div className="mdg-title" title={title}>{dims.map((dim, level) => {
    const value = items[facet][level], label = state.label(dim, value);
    return <span key={dim}>{dimensions[dim]} <strong className={label !== state.data.choices[dim][value].label ? "mdg-diff" : undefined}>{label}</strong></span>;
  })}</div>;
}

function Facets({ state, layout, positions }: Omit<SheetProps, "facet">) {
  const { ref, width, height, top } = useViewport(positions.get(-1) ?? origin, scroll => positions.set(-1, scroll));
  const count = state.matrix.facets.items.length;
  const columns = Math.max(1, Math.min(count, Math.floor(width / (state.size < 80 ? 280 : 412))));
  const pitch = Math.max(state.size < 80 ? 160 : 290, Math.min(height, layout.height + headerHeight * state.matrix.cols.dims.length + 78));
  const length = Math.ceil(count / columns) * pitch;
  const offset = logicalOffset(top, length, height);
  const first = Math.floor(offset / pitch) * columns, end = Math.min(count, Math.ceil((offset + height) / pitch) * columns);
  const panels: ReactNode[] = [];
  for (let facet = first; facet < end; facet++) {
    panels.push(<section className="mdg-panel" key={facet} style={{ top: Math.floor(facet / columns) * pitch - offset, left: facet % columns * width / columns, width: width / columns, height: pitch }}>
      <FacetTitle state={state} facet={facet} />
      <Sheet state={state} layout={layout} facet={facet} positions={positions} />
    </section>);
  }
  return <div className="mdg-facets" ref={ref}><div style={{ height: Math.min(maxLength, length) }}>
    <div className="mdg-plane" style={{ height }}>{panels}</div>
  </div></div>;
}

export function Grid(props: GridProps) {
  const { matrix, selecting, onSelectEnd, size, expanded, limited, setSize } = props;
  const { stackRevision } = props;
  const [exceptions, setExceptions] = useState({ stackRevision, keys: new Set<string>() });
  if (exceptions.stackRevision !== stackRevision) setExceptions({ stackRevision, keys: new Set() });
  const overrides = exceptions.keys;
  function toggle(key: string) {
    const next = new Set(overrides);
    if (!next.delete(key)) next.add(key);
    setExceptions({ stackRevision, keys: next });
  }
  const [area, select] = useState<Area | null>(null);
  const [zoom, setZoom] = useState<Focus | null>(null);
  const container = useRef<HTMLDivElement>(null);
  const positions = useRef(new Map<number, Scroll>());
  const selection = selecting && area && area.last.row < matrix.rows.items.length && area.last.col < matrix.cols.items.length ? area : null;
  const state: GridState = { ...props, overrides, toggle, area: selection, select };
  const focus = useMemo(() => {
    if (!zoom) return null;
    const { first, last, facet } = zoom.area;
    return facet < matrix.facets.items.length && matches(matrix.rows, zoom.rows, first.row, last.row) && matches(matrix.cols, zoom.cols, first.col, last.col) ? zoom.area : null;
  }, [zoom, matrix]);
  useLayoutEffect(() => {
    if (zoom && !focus) {
      setSize(zoom.size);
      setZoom(null);
    }
  }, [focus, zoom, setSize]);
  const layout = useMemo(() => metrics(state, focus), [matrix, focus, size, expanded, limited, overrides]);
  const faceted = !!matrix.facets.dims.length;
  const [localPositions] = useState(() => new Map<number, Scroll>());
  useEffect(() => { if (!selecting) select(null); }, [selecting]);
  useEffect(() => {
    if (!selecting) return;
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") onSelectEnd(); };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [selecting, onSelectEnd]);
  function enlarge() {
    if (!selection) return;
    const width = container.current!.clientWidth - matrix.rows.dims.length * 110;
    const height = container.current!.clientHeight - matrix.cols.dims.length * headerHeight - 54;
    const fit = Math.min(width / (selection.last.col - selection.first.col + 1), height / (selection.last.row - selection.first.row + 1));
    localPositions.clear();
    setZoom({ area: selection, size: zoom?.size ?? size, rows: matrix.rows, cols: matrix.cols });
    setSize(Math.min(360, Math.max(size + 32, Math.floor(fit) - 14)));
    onSelectEnd();
  }
  return <div className="mdg-root" data-small={size < 80} data-tiny={size < 48} ref={container}>
    {selecting ? <div className="mdg-tools">
      <span>{selection ? `已框选 ${selection.last.row - selection.first.row + 1} 行 × ${selection.last.col - selection.first.col + 1} 列` : "在表格里按住鼠标左键，拖出想放大的区域"}</span>
      <Button size="sm" variant="primary" disabled={!selection} onClick={enlarge}><ZoomIn size={14} />放大对比</Button>
      <Button size="sm" variant="ghost" onClick={onSelectEnd}>取消</Button>
    </div> : zoom && <div className="mdg-tools">
      <Button size="sm" onClick={() => { setSize(zoom.size); setZoom(null); }}><ArrowLeft size={14} />返回完整表格</Button>
      <span>局部放大 · {layout.rows.length - 1} 行 × {layout.cols.length - 1} 列</span>
    </div>}
    {!matrix.rows.items.length || !matrix.cols.items.length ? <div className="mdg-empty">没有可显示的行或列，试试恢复全部取值。</div>
      : !zoom && faceted && matrix.facets.items.length > 1 ? <Facets state={state} layout={layout} positions={positions.current} />
      : <>
        {faceted && <FacetTitle state={state} facet={focus?.facet ?? 0} />}
        <Sheet key={zoom ? `local:${focus?.facet}:${focus?.first.row}:${focus?.first.col}` : "all"} state={state} facet={focus?.facet ?? 0} layout={layout} positions={zoom ? localPositions : positions.current} />
      </>}
  </div>;
}

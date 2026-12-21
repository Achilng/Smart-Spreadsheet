import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Columns2, Expand, Grid2X2, Images, LayoutGrid, Orbit, PanelLeft, RefreshCw, RotateCcw, Table2, ZoomIn } from "lucide-react";
import { getMultiSource, locateMulti } from "../../../lib/windows/multi";
import { errorText, formatCount } from "../../../lib/utils/format";
import { Button, Segmented, Slider } from "../../ui/controls";
import { useRevealWindow } from "../../ui/reveal-window";
import { WindowControls } from "../../ui/WindowControls";
import { Notices } from "../../ui/Notices";
import { notify } from "../../state/notices";
import { Arrangement, compact, Help, initialSettings, remember, spread, summary, Switches } from "./Controls";
import { diffLabel } from "./engine";
import { useComparison } from "./use-comparison";
import { Grid } from "./Grid";
import { Base, Pair, Panel, Star } from "./Viewer";
import { dimensions, type Dataset, type Dim, type Layout, type Matrix, type PairProps, type Settings, type Snapshot, type View, type ViewerActions } from "./model";
import "./multi.css";

interface Batch extends Snapshot {
  presets: { name: string; text: string }[];
  source: string;
  requestId: string;
}
interface Progress { requestId: string; done: number; total: number }
const overviewSize = 24;
const defaultSize = 204;
const modes = [
  { value: "table", label: "表格", icon: <Table2 size={16} /> },
  { value: "facets", label: "分面小图", icon: <LayoutGrid size={16} /> },
  { value: "star", label: "星形对比", icon: <Orbit size={16} /> },
  { value: "pair", label: "叠图对比", icon: <Columns2 size={16} /> },
] as const;

function useBatch() {
  const [batch, setBatch] = useState<Batch>();
  const [stale, setStale] = useState(false);
  const [message, setMessage] = useState("");
  const [progress, setProgress] = useState<Progress>();
  const current = useRef<string | null>(null);
  const version = useRef(0);
  const cancel = useCallback(() => {
    const requestId = current.current;
    current.current = null;
    if (requestId) void invoke("multi_cancel", { requestId }).catch(() => {});
  }, []);
  const load = useCallback(async () => {
    cancel();
    const requestId = crypto.randomUUID();
    const started = version.current;
    current.current = requestId;
    setMessage("");
    setProgress({ requestId, done: 0, total: 0 });
    try {
      const { selection, selected, label } = await getMultiSource();
      if (requestId !== current.current) return;
      const snapshot = await invoke<Batch>("multi_snapshot", { requestId, selection });
      if (requestId !== current.current) return;
      setBatch({ ...snapshot, requestId, source: label ?? (selected ? "主窗口勾选" : "主窗口筛选结果") });
      setStale(version.current !== started);
    } catch (error) {
      if (requestId === current.current) setMessage(`读取失败：${errorText(error)}`);
    } finally {
      if (requestId === current.current) {
        current.current = null;
        setProgress(undefined);
      }
    }
  }, [cancel]);
  useEffect(() => {
    let active = true;
    const stops: (() => void)[] = [];
    const retain = (result: Promise<() => void>) => result.then(stop => active ? stops.push(stop) : stop());
    void Promise.all([
      retain(listen("multi://changed", () => { version.current++; setStale(true); })),
      retain(listen<Progress>("multi://progress", ({ payload }) => { if (current.current === payload.requestId) setProgress(payload); })),
      retain(listen("main://library-reset", () => {
        cancel();
        setBatch(undefined);
        void getCurrentWindow().destroy().catch(() => setMessage("图库已更换，请重新打开窗口。"));
      })),
    ]).then(() => { if (active) void load(); }, error => { if (active) setMessage(errorText(error)); });
    return () => { active = false; cancel(); stops.forEach(stop => stop()); };
  }, [cancel, load]);
  return { batch, stale, progress, message, load, stop: () => {
    cancel();
    setProgress(undefined);
    setMessage(batch ? "已取消刷新，仍显示原来的图片。" : "已取消读取。");
  } };
}

export function MultiWindow() {
  useRevealWindow(true);
  const { batch, stale, progress, message, load, stop } = useBatch();
  return <main className="md-window">
    <header className="md-title">
      <div data-tauri-drag-region><Grid2X2 size={18} /><strong>多维对比</strong>
        {batch && <span>{batch.source} · {formatCount(batch.rows.length)} 张</span>}
      </div>
      {!progress && (stale || message) && <span className="md-warning" data-tooltip={message}>{message || "主窗口的选择变了"}</span>}
      <Button size="sm" variant={stale ? "primary" : "ghost"} disabled={!!progress} onClick={load}><RefreshCw size={14} />{stale ? "改用主窗口现在的选择" : "刷新"}</Button>
      <Help />
      <WindowControls />
    </header>
    {batch?.rows.length ? <Workspace key={batch.requestId} batch={batch} /> : !progress && <div className="md-empty">
      <Images size={34} />
      <h3>{message || (batch ? "这次没有符合条件的图片" : "正在连接主窗口…")}</h3>
      {(batch || message) && <Button variant="primary" onClick={load}>重新读取主窗口的图片</Button>}
    </div>}
    {progress && <div className="md-loading" role="status">
      <strong>{progress.total ? `正在整理图片 · ${formatCount(progress.done)} / ${formatCount(progress.total)}` : "正在读取图片…"}</strong>
      <progress max={progress.total || 1} value={progress.total && progress.done !== progress.total ? progress.done : undefined} />
      <Button onClick={stop}>取消</Button>
    </div>}
    <Notices />
  </main>;
}

function Workspace({ batch }: { batch: Batch }) {
  const [settings, setSettings] = useState(initialSettings);
  const [cancelled, setCancelled] = useState(false);
  if (cancelled) return <div className="md-empty">已取消整理。<Button onClick={() => setCancelled(false)}>重新整理</Button></div>;
  return <Comparison batch={batch} settings={settings} cancel={() => setCancelled(true)}
    change={patch => setSettings(previous => ({ ...previous, ...patch }))} />;
}

type SettingsProps = { settings: Settings; change: (patch: Partial<Settings>) => void };

function Comparison({ batch, settings, change, cancel }: SettingsProps & { batch: Batch; cancel: () => void }) {
  const { current, busy } = useComparison(batch, settings);
  if (!current) return <div className="md-empty" role="status">正在整理 {formatCount(batch.rows.length)} 张图片…
    <Button onClick={cancel}>取消</Button>
  </div>;
  return <Results settings={settings} calculated={current.settings} change={change} matrix={current.matrix} data={current.data} busy={busy} />;
}

function Results({ settings, calculated, change: update, matrix, data, busy }: SettingsProps & { calculated: Settings; data: Dataset; matrix: Matrix; busy: boolean }) {
  const { layout, view, artists, diff } = settings;
  const [lastTable, setLastTable] = useState<View>(view === "facets" ? "facets" : "table");
  const [size, setSize] = useState(defaultSize);
  const previousSize = useRef(defaultSize);
  const toggleOverview = () => {
    if (size === overviewSize) setSize(previousSize.current);
    else {
      previousSize.current = size;
      setSize(overviewSize);
    }
  };
  const [expanded, setExpanded] = useState(false);
  const [stackRevision, resetStacks] = useState(0);
  const [limited, setLimited] = useState(true);
  const [selecting, setSelecting] = useState(false);
  const [panel, setPanel] = useState<{ ids: number[]; index: number }>();
  const [base, pin] = useState<number | null>(null);
  const [center, setCenter] = useState<number | null>(null);
  const [pair, setPair] = useState<PairProps["pair"]>([null, null]);
  const [showPinnedPanel, setShowPinnedPanel] = useState(false);
  const comparingBase = view === "pair" && base !== null && pair.includes(base) && !pair.includes(null);
  const [replacing, setReplacing] = useState<0 | 1 | null>(null);
  const table = view === "table" || view === "facets";
  const gridVersion = useMemo(() => crypto.randomUUID(), [calculated.layout, calculated.allowed, calculated.hideEmpty, calculated.artists]);
  const label = useCallback((dim: Dim, index: number) => diff ? diffLabel(data, dim, index) : data.choices[dim][index].label, [data, diff]);
  const open = useCallback((ids: number[], index: number) => setPanel({ ids, index }), []);
  const end = useCallback(() => setSelecting(false), []);
  const display = { data, label, open };
  const hidden = summary(data, calculated);
  const missing = data.choices.sampler.at(-1);
  const slot = replacing ?? (pair[0] === null || pair[1] !== null ? 0 : 1);
  const waiting = replacing !== null || (pair[0] !== null && pair[1] === null);
  useEffect(() => { remember({ layout, view }); }, [layout, view]);
  const change = (patch: Partial<Settings>) => {
    if (patch.layout || patch.allowed || patch.hideEmpty !== undefined || patch.artists !== undefined) {
      end();
    }
    update(patch);
  };
  const show = (next: View) => {
    if (next === "table" || next === "facets") setLastTable(next);
    end();
    change({ view: next });
  };
  const back = () => show(lastTable);
  const preset = (next: Layout) => change({ layout: next, switches: {}, allowed: {}, hideEmpty: false });
  const restore = () => change(Object.values(settings.allowed).some(Boolean) || settings.hideEmpty
    ? { switches: {}, allowed: {}, hideEmpty: false } : { switches: {} });
  const actions: ViewerActions = {
    base, pin,
    locate: id => void locateMulti(id).catch(error => notify(errorText(error), "error")),
    center: id => { setCenter(id); show("star"); },
    pickLabel: `${replacing !== null ? "替换叠图" : "选它做叠图对比"} · ${slot ? "B" : "A"}`,
    pickDisabled: !!panel && waiting && panel.ids[panel.index] === pair[1 - slot],
    pick: id => {
      if (!waiting) {
        setPair([id, null]);
        if (view === "pair") back();
      } else {
        setPair(slot === 0 ? [id, pair[1]] : [pair[0], id]);
        setReplacing(null);
        show("pair");
      }
    },
    compare: (first, second) => { setPair([first, second]); setReplacing(null); show("pair"); },
  };
  const control = { data, label, settings, change, matrix };
  const active = JSON.stringify(layout);
  const facet = layout.switches[0] ?? layout.rows[0] ?? layout.cols[0];
  return <>
    <nav className="md-nav">
      <Segmented<View> value={view} onChange={show} options={modes} label="看法" />
      {table && <div className="md-line md-right">
        <Button size="sm" variant="ghost" aria-pressed={active === JSON.stringify(compact)} onClick={() => preset(compact)} data-tooltip="按采样器和提示词强度排列">切换着看</Button>
        <Button size="sm" variant="ghost" aria-pressed={active === JSON.stringify(spread)} onClick={() => preset(spread)} data-tooltip="把所有参数放到表头">全部铺开</Button>
        <Arrangement {...control} />
      </div>}
      {view === "star" && center !== null && <Size {...{ size, setSize, toggleOverview }} />}
      {comparingBase && <Button className="md-right" size="sm" aria-expanded={showPinnedPanel} onClick={() => setShowPinnedPanel(!showPinnedPanel)}>
        <PanelLeft size={15} />{showPinnedPanel ? "收起基准图" : "展开基准图"}
      </Button>}
    </nav>
    {waiting && view !== "pair" && <div className="md-alert">
      {replacing === null ? `已选 A · #${pair[0]}，还缺一张 B` : `正在替换 ${slot ? "B" : "A"}`}
      <Button size="sm" onClick={() => { if (replacing === null) setPair([null, null]); setReplacing(null); }}>取消选图</Button>
    </div>}
    {table && <>
      {artists === calculated.artists && <Switches {...control} />}
      {view === "facets" && !layout.facets.length && <div className="md-alert">还没有分面，当前显示一张表
        <Button size="sm" onClick={() => {
          preset({ rows: layout.rows.filter(key => key !== facet), cols: layout.cols.filter(key => key !== facet), switches: layout.switches.filter(key => key !== facet), facets: [facet] });
        }}>按{dimensions[facet]}分表</Button>
      </div>}
      <div className="md-tools">
        <Segmented label="格子里的图片" value={expanded ? "open" : "stack"} onChange={next => {
          setExpanded(next === "open");
          resetStacks(previous => previous + 1);
        }} options={[{ value: "stack", label: "叠放" }, { value: "open", label: "展开图片" }]} />
        <label data-tooltip="取消勾选后，整行会和图片最多的格子一样高"><input type="checkbox" checked={limited} onChange={() => setLimited(!limited)} />限制格子高度</label>
        <Button size="sm" variant="ghost" aria-pressed={selecting} onClick={() => setSelecting(!selecting)}><Expand size={15} />{selecting ? "取消框选" : "框选放大"}</Button>
        <span className="md-count" aria-busy={busy}>{busy && "正在更新… "}{formatCount(matrix.visible)} 张 · {formatCount(matrix.rows.items.length)} 行 × {formatCount(matrix.cols.items.length)} 列{matrix.facets.dims.length ? ` × ${formatCount(matrix.facets.items.length)} 表` : ""}</span>
        <Size {...{ size, setSize, toggleOverview }} />
      </div>
    </>}
    <div className="md-stage" data-fold-base={comparingBase && !showPinnedPanel}>
      {base !== null && <Base {...display} {...actions} id={base} />}
      {table && <Grid key={`${view}:${gridVersion}`} {...display} {...{ matrix, size, setSize, expanded, limited, selecting, stackRevision }} onSelectEnd={end} />}
      {view === "star" && <Star {...display} id={center} center={actions.center} back={back} size={size} />}
      {view === "pair" && <Pair {...display} pair={pair} replace={index => { setReplacing(index); back(); }} back={back} />}
    </div>
    {table && <div className="md-status" data-filtered={!!hidden} role="status">
      {artists && <span>正向按画师串分组</span>}{diff && <span>只显示不同的部分</span>}
      {hidden ? <>
        {!matrix.visible && <strong>没有符合条件的图片</strong>}
        <span data-tooltip={hidden}>{hidden}</span><Button size="sm" onClick={restore}><RotateCcw size={14} />显示全部</Button>
      </> : <span>{selecting ? "按住鼠标左键拖过想看的格子，再点「放大对比」。" : expanded
        ? limited ? "在格子里滚动看更多图片，点「叠放」收起全部。" : "已解除高度限制，勾选「限制格子高度」可恢复。"
        : size < 48 ? "蓝点表示这里有多张图。鼠标移上去，点右下角展开。"
        : "点图片看大图、固定基准图或挑两张对比。点右下角展开这一叠。"}</span>}
    </div>}
    {missing?.unknown && <div className="md-foot">有 {formatCount(missing.count)} 张图没有采样器信息，可以先在主窗口运行「导入 → 更新现有图片」补齐。</div>}
    {panel && <Panel {...display} {...actions} {...panel} close={() => setPanel(undefined)} />}
  </>;
}

function Size({ size, setSize, toggleOverview }: { size: number; setSize: (value: number) => void; toggleOverview: () => void }) {
  const [preview, setPreview] = useState<number>();
  const dragging = useRef(false);
  const value = preview ?? size;
  const finish = () => {
    dragging.current = false;
    setPreview(undefined);
    setSize(value);
  };
  return <div className="md-line md-right">
    <Button size="sm" variant="ghost" aria-pressed={size === overviewSize} onClick={toggleOverview}>
      {size === overviewSize ? "恢复大小" : "看全貌"}
    </Button>
    <div className="md-size"><ZoomIn size={15} />图片大小
      <Slider aria-label="图片大小" min={overviewSize} max={360} value={[value]}
        onPointerDownCapture={() => { dragging.current = true; }} onLostPointerCapture={finish} onPointerCancel={finish}
        onValueChange={([next]) => {
        if (!dragging.current) return setSize(next);
        setPreview(next);
        startTransition(() => setSize(Math.round(next / 8) * 8));
      }} />
      <span>{value} px</span>
    </div>
  </div>;
}

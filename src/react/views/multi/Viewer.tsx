import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowLeft, ChevronLeft, ChevronRight, Columns2, Crosshair, GalleryHorizontalEnd, GripVertical, Layers, Maximize2, Orbit, Pause, Pin, PinOff, Play, RefreshCw, SplitSquareHorizontal } from "lucide-react";
import { getRowsByIds, type RowRecord } from "../../../lib/api";
import { rowResolution } from "../../../lib/utils/row-display";
import { Button, Modal, Segmented } from "../../ui/controls";
import { ImageLightbox } from "../../ui/ImageLightbox";
import { useProgressiveImage } from "../../ui/use-image";
import { buildStar } from "./engine";
import { dimensions, keys, type BaseProps, type Dataset, type Dim, type PairProps, type PanelProps, type StarProps } from "./model";
import "./viewer.css";

function useRow(id: number) {
  const [result, setResult] = useState<{ id: number; row?: RowRecord }>();
  useEffect(() => {
    let active = true;
    void getRowsByIds([id]).then(rows => {
      if (active) setResult({ id, row: rows[0] });
    }, () => { if (active) setResult({ id }); });
    return () => { active = false; };
  }, [id]);
  return result?.id === id ? result.row ?? null : undefined;
}

function Photo({ id, small = false }: { id: number; small?: boolean }) {
  const image = useProgressiveImage(id, small ? "thumbnail" : "detail");
  return image.url
    ? <img className="mdv-photo" src={image.url} draggable={false} decoding="async" alt={`图片 #${id}`} />
    : <span className="mdv-status">{image.error ? "图片读取失败" : "加载中…"}</span>;
}

function parameters(data: Dataset, id: number, row: RowRecord | null | undefined) {
  const index = data.index.get(id);
  const values = keys.map(dim => {
    const value = index === undefined ? undefined : data.choices[dim][data.values[dim][index]];
    return { name: dimensions[dim], value: value?.label ?? "未知", detail: value?.text };
  });
  const extra = (name: string, field?: string | number | null) => ({ name, value: String(field ?? (row === undefined ? "读取中…" : "未记录")), detail: undefined });
  return [
    ...values,
    extra("种子", row?.generationSeed),
    extra("步数", row?.generationSteps),
    extra("模型", row?.generationModel),
    extra("尺寸", row && rowResolution(row)),
    extra("噪声调度", row?.generationNoiseSchedule),
  ];
}

function summary(data: Dataset, id: number) {
  const index = data.index.get(id);
  if (index === undefined) return `图片 #${id}`;
  return keys.map(dim => `${dimensions[dim]}：${data.choices[dim][data.values[dim][index]].label}`).join("\n");
}

function Details({ id, data, row }: { id: number; data: Dataset; row?: RowRecord | null }) {
  return <div className="mdv-info">
    <dl className="mdv-params">
      {parameters(data, id, row).map(item => <div key={item.name} data-tooltip={item.detail}>
        <dt>{item.name}</dt>
        <dd>{item.value}</dd>
      </div>)}
    </dl>
    {row === null && <p className="mdv-note">读不到更多信息，图片可能已移出图库。</p>}
    {row && [["正向提示词", row.positivePrompt], ["角色提示词", row.characterPrompt], ["负面提示词", row.negativePrompt]].map(([name, text]) => text &&
      <details key={name}><summary>{name}</summary><p>{text}</p></details>)}
  </div>;
}

export function Panel({ ids, index, close, data, open, locate, center, base, pin, compare, pick, pickLabel, pickDisabled }: PanelProps) {
  const id = ids[index];
  const row = useRow(id);
  const [original, setOriginal] = useState(false);
  const multiple = ids.length > 1;
  const pinned = base === id;
  useEffect(() => {
    if (original || !multiple) return;
    function move(event: KeyboardEvent) {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || window.getSelection()?.toString()) return;
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      const next = index + (event.key === "ArrowLeft" ? -1 : 1);
      if (next >= 0 && next < ids.length) open(ids, next);
    }
    window.addEventListener("keydown", move);
    return () => window.removeEventListener("keydown", move);
  }, [open, ids, index, multiple, original]);
  return <Modal open onClose={close} title={`图片 #${id}`} className="mdv-panel" width={1320}>
    <section className="mdv-preview">
      <button className="mdv-original" disabled={!row} aria-label="查看原图" data-tooltip="查看原图，可滚轮放大" onClick={() => setOriginal(true)}>
        <Photo id={id} />
        {row && <span className="mdv-tag"><Maximize2 size={14} />查看原图</span>}
      </button>
      {multiple && <div className="mdv-flip">
        <Button disabled={index === 0} data-tooltip="上一张（←）" onClick={() => open(ids, index - 1)}><ChevronLeft size={17} />上一张</Button>
        <span role="status">第 {index + 1} / {ids.length} 张</span>
        <Button disabled={index + 1 === ids.length} data-tooltip="下一张（→）" onClick={() => open(ids, index + 1)}>下一张<ChevronRight size={17} /></Button>
      </div>}
    </section>
    <aside className="mdv-side">
      <div className="mdv-actions">
        {base !== null && !pinned && <Button variant="primary" onClick={() => { close(); compare(base, id); }}><Columns2 size={16} />与基准图 #{base} 对比</Button>}
        <Button onClick={() => { close(); pin(pinned ? null : id); }}>
          {pinned ? <PinOff size={16} /> : <Pin size={16} />}{pinned ? "取消基准图" : base === null ? "设为基准图" : "换成这张基准图"}
        </Button>
        <Button onClick={() => { close(); center(id); }}><Orbit size={16} />以它为中心看星形对比</Button>
        <Button disabled={pickDisabled} onClick={() => { close(); pick(id); }}><Layers size={16} />{pickLabel || "选它做叠图对比"}</Button>
        <Button variant="ghost" onClick={() => locate(id)}><Crosshair size={16} />在主窗口中定位</Button>
      </div>
      <Details key={id} id={id} data={data} row={row} />
    </aside>
    {original && row && <ImageLightbox row={row} onClose={() => setOriginal(false)} />}
  </Modal>;
}

export function Base({ id, data, pin, open }: BaseProps) {
  const row = useRow(id);
  const panel = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(320);
  const [maximum, setMaximum] = useState(600);
  useLayoutEffect(() => {
    const parent = panel.current?.parentElement;
    if (!parent) return;
    const observe = new ResizeObserver(() => setMaximum(Math.max(180, Math.floor(parent.clientWidth * 0.52))));
    observe.observe(parent);
    return () => observe.disconnect();
  }, []);
  const actual = Math.min(width, maximum);
  const resize = (next: number) => setWidth(Math.max(180, Math.min(maximum, Math.round(next))));
  return <>
    <aside ref={panel} className="mdv-base" aria-label="基准图" style={{ width: actual }}>
      <header><strong><Pin size={15} />基准图 #{id}</strong>
        <Button variant="ghost" size="icon" aria-label="取消基准图" data-tooltip="取消基准图" onClick={() => pin(null)}><PinOff size={16} /></Button>
      </header>
      <button className="mdv-original" aria-label="打开基准图" data-tooltip="打开基准图" onClick={() => open([id], 0)}><Photo id={id} /></button>
      <p className="mdv-note">选另一张图对比或替换基准图。</p>
      <Details key={id} id={id} data={data} row={row} />
    </aside>
    <div className="mdv-grip" role="separator" aria-label="调整基准图宽度" aria-orientation="vertical" aria-valuemin={180} aria-valuemax={maximum} aria-valuenow={actual} tabIndex={0} data-tooltip="左右拖动，调整宽度"
      onPointerDown={event => { if (event.button === 0) event.currentTarget.setPointerCapture(event.pointerId); }}
      onPointerMove={event => {
        if (panel.current && event.currentTarget.hasPointerCapture(event.pointerId)) resize(event.clientX - panel.current.getBoundingClientRect().left);
      }}
      onKeyDown={event => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        event.stopPropagation();
        resize(actual + (event.key === "ArrowLeft" ? -24 : 24));
      }}><GripVertical size={14} /></div>
  </>;
}

function Empty({ title, guide, back }: { title: string; guide: string; back: () => void }) {
  return <div className="mdv-empty"><GalleryHorizontalEnd size={35} /><h3>{title}</h3><p>{guide}</p>
    <Button variant="primary" onClick={back}><ArrowLeft size={15} />去表格选图</Button></div>;
}

function StarLine({ data, id, center, dim, size, stacks, label, open }: StarProps & { id: number; dim: Dim; stacks: Map<number, number[]> }) {
  const strip = useRef<HTMLDivElement>(null);
  const [onScreen, setOnScreen] = useState(false);
  useEffect(() => {
    const element = strip.current;
    if (!element) return;
    const observer = new IntersectionObserver(([entry]) => setOnScreen(entry.isIntersecting));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const choices = data.choices[dim];
  const selected = data.values[dim][data.index.get(id)!];
  const small = size < 108;
  const gap = small ? 4 : 10;
  const width = size + gap;
  const visible = useVirtualizer({
    horizontal: true, count: choices.length, getScrollElement: () => strip.current,
    estimateSize: () => width, overscan: 1,
  });
  const ordered = useMemo(() => [...stacks.keys()].sort((left, right) => left - right), [stacks]);
  useLayoutEffect(() => {
    visible.measure();
    visible.scrollToIndex(selected, { align: "center" });
  }, [selected, width, visible]);
  function jump(direction: number) {
    const element = strip.current;
    if (!element) return;
    const middle = (element.scrollLeft + element.clientWidth / 2) / width - 0.5;
    let start = 0, end = ordered.length;
    while (start < end) {
      const pivot = Math.floor((start + end) / 2);
      if (ordered[pivot] < middle + direction * 0.5) start = pivot + 1;
      else end = pivot;
    }
    const target = ordered[direction === 1 ? start : start - 1];
    visible.scrollToIndex(target ?? selected, { align: "center" });
  }
  return <section className="mdv-star-line" data-small={small} aria-label={dimensions[dim]}>
    <div className="mdv-star-nav">
      <strong>{dimensions[dim]}</strong>
      <span>{ordered.length} / {choices.length} 种有图</span>
      <div>
        <Button size="icon" data-tooltip="上一种有图的取值" aria-label="上一种有图的取值" onClick={() => jump(-1)}><ChevronLeft size={16} /></Button>
        <Button size="icon" data-tooltip="下一种有图的取值" aria-label="下一种有图的取值" onClick={() => jump(1)}><ChevronRight size={16} /></Button>
      </div>
    </div>
    <div className="mdv-star-strip" ref={strip} tabIndex={0}>
      <div style={{ width: visible.getTotalSize(), height: width + (small ? 38 : 25), position: "relative" }}>
        {visible.getVirtualItems().map(item => {
          const value = item.index;
          const stack = stacks.get(value);
          const current = value === selected;
          const image = current ? id : stack?.[0];
          return <div className="mdv-star-card" data-current={current} key={value} style={{ left: item.start, width: size }}>
            <span data-tooltip={choices[value].text}>{label(dim, value)}</span>
            {image !== undefined && stack && <>
              <button className="mdv-star-photo" aria-label={current ? "点开中心图" : `改用图片 #${image} 做中心`} data-tooltip={`${current ? "点开中心图" : `改用图片 #${image} 做中心`}\n${summary(data, image)}`} onClick={() => current ? open(stack, stack.indexOf(id)) : center(image)}>
                {onScreen && <Photo id={image} small />}
              </button>
              <button className="mdv-tag" aria-label={`打开大图，逐张查看 · ${stack.length} 张`} data-tooltip={`打开大图，逐张查看 · ${stack.length} 张`} onClick={() => open(stack, current ? stack.indexOf(id) : 0)}>
                <Maximize2 size={12} />{!small && (stack.length > 1 ? `×${stack.length}` : "大图")}
              </button>
            </>}
          </div>;
        })}
      </div>
    </div>
  </section>;
}

export function Star(props: StarProps) {
  const { id, data, back, open } = props;
  const stacks = useMemo(() => id !== null && data.index.has(id) ? buildStar(data, id) : null, [data, id]);
  if (id === null || !stacks) return <Empty title="先选一张中心图" guide="在表格里点开一张图，再选「以它为中心看星形对比」。" back={back} />;
  const group = stacks[keys[0]].get(data.values[keys[0]][data.index.get(id)!]) ?? [id];
  return <section className="mdv-star">
    <header className="mdv-star-head">
      <button className="mdv-star-center" onClick={() => open(group, group.indexOf(id))} data-tooltip={`查看中心图\n${summary(data, id)}`}><Photo id={id} /><strong>中心图 #{id}</strong></button>
      <p>每行仅变一个参数。点击图片切换中心。</p>
      <Button onClick={back}><ArrowLeft size={15} />返回表格</Button>
    </header>
    <div className="mdv-star-list">{keys.map(dim => <StarLine {...props} key={dim} id={id} dim={dim} stacks={stacks[dim]} />)}</div>
  </section>;
}

function Differences({ data, first, second }: { data: Dataset; first: number; second: number }) {
  const left = useRow(first);
  const right = useRow(second);
  const leftValues = parameters(data, first, left);
  const rightValues = parameters(data, second, right);
  const changed = leftValues.map((item, index) => (index < keys.length || Boolean(left && right)) && (item.value !== rightValues[index].value || item.detail !== rightValues[index].detail));
  const [onlyChanges, setOnlyChanges] = useState(false);
  const total = changed.filter(Boolean).length;
  return <aside className="mdv-diff">
    <header><strong>{left === undefined || right === undefined ? "读取图片参数…" : total ? `${total} 项不同` : "可比较的参数相同"}</strong>
      <label><input type="checkbox" checked={onlyChanges} onChange={event => setOnlyChanges(event.target.checked)} />只看不同</label>
    </header>
    <div className="mdv-diff-table">
      <table>
        <thead><tr><th>参数</th><th>A · #{first}</th><th>B · #{second}</th></tr></thead>
        <tbody>{leftValues.map((item, index) => (!onlyChanges || changed[index]) &&
          <tr key={item.name} data-different={changed[index]}>
            <th scope="row">{item.name}</th>
            {[item, rightValues[index]].map((field, side) => <td key={side}>
              {field.detail && field.detail !== field.value ? <details><summary data-tooltip={field.detail}>{field.value}</summary>{field.detail}</details> : field.value}
            </td>)}
          </tr>)}</tbody>
      </table>
    </div>
    {(!left || !right) && (left === null || right === null) && <p className="mdv-note">部分信息读取失败，请在主窗口确认图片是否还在。</p>}
  </aside>;
}

type Mode = "side" | "split" | "blink";

function Blink({ first, second }: { first: number; second: number }) {
  const [auto, setAuto] = useState(false);
  const [held, setHeld] = useState(false);
  const [alternate, setAlternate] = useState(false);
  useEffect(() => {
    if (!auto) return;
    const timer = window.setInterval(() => setAlternate(current => !current), 900);
    return () => window.clearInterval(timer);
  }, [auto]);
  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      if (event.code !== "KeyB" || event.ctrlKey || event.metaKey || event.altKey || event.target instanceof HTMLInputElement || document.querySelector("[role='dialog']")) return;
      setHeld(true);
    };
    const up = (event: KeyboardEvent) => { if (event.code === "KeyB") setHeld(false); };
    const blur = () => { setHeld(false); setAuto(false); };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", blur);
    };
  }, []);
  const showSecond = held || (auto && alternate);
  return <>
    <div className="mdv-overlap">
      <div hidden={showSecond}><Photo id={first} /></div>
      <div hidden={!showSecond}><Photo id={second} /></div>
      <span className="mdv-tag">{showSecond ? `B · #${second}` : `A · #${first}`}</span>
    </div>
    <div className="mdv-flip">
      <Button aria-pressed={held} onPointerDown={event => { event.currentTarget.setPointerCapture(event.pointerId); setHeld(true); }}
        onLostPointerCapture={() => setHeld(false)}
        onKeyDown={event => { if ([" ", "Enter"].includes(event.key)) setHeld(true); }}
        onKeyUp={() => setHeld(false)} onBlur={() => setHeld(false)}>按住这里或 B 键看 B</Button>
      <Button onClick={() => setAuto(!auto)}>{auto ? <Pause size={15} /> : <Play size={15} />}{auto ? "停止切换" : "自动切换"}</Button>
    </div>
  </>;
}

function Split({ first, second }: { first: number; second: number }) {
  const [position, setPosition] = useState(50);
  return <div className="mdv-overlap">
    <div><Photo id={second} /></div>
    <div style={{ clipPath: `inset(0 ${100 - position}% 0 0)` }}><Photo id={first} /></div>
    <span className="mdv-split" style={{ left: `${position}%` }}><GripVertical size={23} /></span>
    <input type="range" min={0} max={100} step={0.1} value={position} aria-label="拖动分割线，左侧是 A，右侧是 B" onChange={event => setPosition(event.currentTarget.valueAsNumber)} />
  </div>;
}

export function Pair({ data, pair, replace, open, back }: PairProps) {
  const [mode, setMode] = useState<Mode>("side");
  const [first, second] = pair;
  if (first === null || second === null) {
    const current = first ?? second;
    const guide = current === null ? "在表格里点开大图，依次对两张图片点「选它做叠图对比」。" : `已选图片 #${current}。去表格再点开一张，选它做叠图对比。`;
    return <Empty title={current === null ? "先选两张图" : "还差一张图"} guide={guide} back={() => current === null ? back() : replace(first === null ? 0 : 1)} />;
  }
  return <section className="mdv-pair">
    <header className="mdv-pair-head">
      <Button onClick={back}><ArrowLeft size={15} />返回表格</Button>
      <Segmented<Mode> label="两张图怎么比" value={mode} onChange={setMode} options={[
        { value: "side", label: "并排", icon: <Columns2 size={15} /> },
        { value: "split", label: "滑块", icon: <SplitSquareHorizontal size={15} /> },
        { value: "blink", label: "闪烁", icon: <Layers size={15} /> },
      ]} />
      <span>{mode === "split" ? "拖动分割线，左看 A，右看 B" : mode === "side" ? "点击图片查看大图" : "在同一位置轮流看两张图"}</span>
    </header>
    <div className="mdv-pair-main">
      <section className="mdv-pair-stage">
        <nav aria-label="更换对比图片">
          {([0, 1] as const).map(slot => <div key={slot}>
            <strong>{slot ? "B" : "A"} · #{pair[slot]}</strong>
            <Button size="sm" onClick={() => replace(slot)}><RefreshCw size={13} />换 {slot ? "B" : "A"}</Button>
          </div>)}
        </nav>
        {mode === "side" ? <div className="mdv-side-by-side">
          {[first, second].map(id => <button key={id} className="mdv-original" onClick={() => open([id], 0)}><Photo id={id} /></button>)}
        </div> : mode === "split" ? <Split first={first} second={second} /> : <Blink first={first} second={second} />}
      </section>
      <Differences data={data} first={first} second={second} />
    </div>
  </section>;
}

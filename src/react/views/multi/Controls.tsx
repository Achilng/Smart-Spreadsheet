import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Popover } from "radix-ui";
import { ArrowDown, ArrowUp, Check, ChevronDown, ChevronLeft, ChevronRight, CircleHelp, Settings2, X } from "lucide-react";
import { formatCount } from "../../../lib/utils/format";
import { Button, SearchField, Select } from "../../ui/controls";
import { dimensions, keys, places, type Dataset, type Dim, type Display, type Layout, type Matrix, type Place, type Settings } from "./model";

export const compact: Layout = { rows: ["sampler"], cols: ["scale"], switches: ["positive", "negative", "rescale"], facets: [] };
export const spread: Layout = { rows: ["positive", "negative"], cols: ["sampler", "scale", "rescale"], switches: [], facets: [] };
const positions = Object.keys(places) as Place[];
const descriptions = { rows: "竖着排", cols: "横着排", switches: "点按钮换图", facets: "每种各做一张表" };
const options = positions.map(place => [place, places[place], descriptions[place]] as const);
const storageKey = "multi-compare:layout-v1";

export function initialSettings(): Settings {
  const defaults: Settings = { layout: compact, view: "table", artists: false, switches: {}, allowed: {}, hideEmpty: false, diff: false };
  try {
    const { layout, view } = JSON.parse(localStorage.getItem(storageKey) ?? "{}");
    if (!positions.every(place => Array.isArray(layout?.[place]))) return defaults;
    const all = positions.flatMap(place => layout[place]);
    if (all.length === keys.length && keys.every(dim => all.includes(dim))) defaults.layout = layout;
    if (["table", "facets", "star", "pair"].includes(view)) defaults.view = view;
  } catch { return defaults; }
  return defaults;
}

export function remember({ layout, view }: Pick<Settings, "layout" | "view">) {
  try { localStorage.setItem(storageKey, JSON.stringify({ layout, view })); } catch { return; }
}

interface ControlsProps extends Pick<Display, "data" | "label"> {
  settings: Settings;
  change: (patch: Partial<Settings>) => void;
  matrix: Matrix;
}

function ChoiceList({ data, dim, label, counts, current, choose, allowed, apply }: Pick<ControlsProps, "data" | "label"> & {
  dim: Dim;
  counts?: number[];
  current?: number;
  choose?: (value?: number) => void;
  allowed?: Set<number>;
  apply?: (values?: Set<number>) => void;
}) {
  const [query, setQuery] = useState("");
  const [top, setTop] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const choices = data.choices[dim];
  const [checked, setChecked] = useState(() => new Set(allowed ?? choices.keys()));
  const order = useMemo(() => {
    const result = [...choices.keys()];
    if (counts) result.sort((left, right) => counts[right] - counts[left]);
    return result;
  }, [choices, counts]);
  const matches = useMemo(() => {
    const search = query.trim().toLowerCase();
    return search ? order.filter(index => {
      const item = choices[index];
      return item.label.toLowerCase().includes(search) || item.text.toLowerCase().includes(search);
    }) : order;
  }, [choices, order, query]);
  const search = (value: string) => {
    setQuery(value);
    setTop(0);
    list.current?.scrollTo(0, 0);
  };
  function check(values: number[], include: boolean) {
    const next = new Set(checked);
    for (const index of values) {
      if (include) next.add(index);
      else next.delete(index);
    }
    setChecked(next);
  }
  const start = Math.max(0, Math.floor(top / 46) - 2);
  return <div className="md-choice-list">
    <SearchField value={query} placeholder={`搜索${dimensions[dim]}，也能搜提示词原文`} onChange={event => search(event.target.value)} onClear={() => search("")} />
    {apply ? <div className="md-line">
      <Button size="sm" variant="ghost" onClick={() => check(matches, true)}>全选{query && "匹配项"}</Button>
      <Button size="sm" variant="ghost" onClick={() => check(matches, false)}>全不选{query && "匹配项"}</Button>
      <span className="md-right">已选 {formatCount(checked.size)} / {formatCount(choices.length)}</span>
    </div> : <Button size="sm" variant="ghost" aria-pressed={current === undefined} onClick={() => choose?.()}>不区分（{formatCount(counts!.reduce((sum, count) => sum + count, 0))} 张）</Button>}
    <div ref={list} className="md-options" onScroll={event => setTop(event.currentTarget.scrollTop)}>
      {!matches.length && <p>无匹配结果</p>}
      <div style={{ height: matches.length * 46 }}>
        {matches.slice(start, start + 12).map((index, offset) => {
          const item = choices[index];
          const count = counts?.[index] ?? item.count;
          const text = label(dim, index);
          const active = apply ? checked.has(index) : current === index;
          return <button key={index} data-tooltip={item.text} style={{ top: (start + offset) * 46 }} aria-pressed={active}
            onClick={() => apply ? check([index], !active) : choose?.(index)} className={count ? "" : "md-zero"}>
            {apply ? <input type="checkbox" tabIndex={-1} readOnly checked={active} /> : active && <Check size={15} />}
            <span><b className={text !== item.label ? "md-diff" : ""}>{text}</b>{item.text !== text && <small>{item.text}</small>}</span>
            {formatCount(count)} 张
          </button>;
        })}
      </div>
    </div>
    {apply && <Button variant="primary" onClick={() => apply(checked.size === choices.length ? undefined : checked)}>只看选中的 {formatCount(checked.size)} 种</Button>}
  </div>;
}

function Filter({ data, settings, change, label, dim }: ControlsProps & { dim: Dim }) {
  const [open, setOpen] = useState(false);
  const allowed = settings.allowed[dim];
  return <Popover.Root open={open} onOpenChange={setOpen}>
    <Popover.Trigger asChild><Button size="sm" aria-pressed={!!allowed}>选范围 · {formatCount(allowed?.size ?? data.choices[dim].length)} 种</Button></Popover.Trigger>
    <Popover.Portal><Popover.Content side="left" sideOffset={12} collisionPadding={12} className="md-popup">
      <h3>想看哪些{dimensions[dim]}？</h3>
      <ChoiceList {...{ data, dim, label, allowed }} apply={values => {
        change({ allowed: { ...settings.allowed, [dim]: values } });
        setOpen(false);
      }} />
    </Popover.Content></Popover.Portal>
  </Popover.Root>;
}

export function Arrangement(props: ControlsProps) {
  const { settings, change } = props;
  const { layout, artists, diff, hideEmpty } = settings;
  const move = (dim: Dim, from: Place, to: Place, at = layout[to].length) => {
    const next = { ...layout, [from]: layout[from].filter(item => item !== dim) };
    next[to] = [...next[to]];
    next[to].splice(at, 0, dim);
    const { switches, allowed } = settings;
    change(from === to ? { layout: next } : { layout: next, switches: { ...switches, [dim]: undefined }, allowed: { ...allowed, [dim]: undefined } });
  };
  return <Popover.Root>
    <Popover.Trigger asChild><Button size="sm" className="is-toggle"><Settings2 size={15} />调整行列</Button></Popover.Trigger>
    <Popover.Portal><Popover.Content align="end" sideOffset={10} collisionPadding={10} className="md-popup md-arrange">
      <div className="md-line"><h3>维度摆放</h3><Popover.Close asChild><Button className="md-right" size="icon" variant="ghost" aria-label="关闭"><X size={16} /></Button></Popover.Close></div>
      <p>同行或同列时，首项在最外层。</p>
      {positions.map(place => <section key={place}>
        <strong>{places[place]} · {descriptions[place]}</strong>
        {!layout[place].length && <span>未放入</span>}
        {layout[place].map((dim, index) => <div key={dim} className="md-line">
          {dimensions[dim]}
          <div className="md-right md-line">
            {(place === "rows" || place === "cols") && <Filter {...props} dim={dim} />}
            {layout[place].length > 1 && <>
              <Button variant="ghost" size="icon" aria-label={`上移${dimensions[dim]}`} disabled={!index} onClick={() => move(dim, place, place, index - 1)}><ArrowUp size={14} /></Button>
              <Button variant="ghost" size="icon" aria-label={`下移${dimensions[dim]}`} disabled={index === layout[place].length - 1} onClick={() => move(dim, place, place, index + 1)}><ArrowDown size={14} /></Button>
            </>}
            <Select label={`${dimensions[dim]}放在哪`} value={place} options={options} onChange={to => move(dim, place, to)} />
          </div>
        </div>)}
      </section>)}
      <section>
        <label><input type="checkbox" checked={artists} onChange={() => change({ artists: !artists, switches: { ...settings.switches, positive: undefined }, allowed: { ...settings.allowed, positive: undefined } })} />正向只看画师串（默认比较完整正向和角色词）</label>
        <label><input type="checkbox" checked={diff} onChange={() => change({ diff: !diff })} />正向和负面只显示不同的部分</label>
        <label><input type="checkbox" checked={hideEmpty} onChange={() => change({ hideEmpty: !hideEmpty })} />隐藏整行或整列都没有图的部分</label>
      </section>
      <Popover.Close asChild><Button variant="primary">完成</Button></Popover.Close>
    </Popover.Content></Popover.Portal>
  </Popover.Root>;
}

function Switch({ data, label, settings, matrix, change, dim }: ControlsProps & { dim: Dim }) {
  const [open, setOpen] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(entries => setWidth(entries[0].contentRect.width));
    observer.observe(container.current!);
    return () => observer.disconnect();
  }, []);
  const choices = data.choices[dim];
  const counts = useMemo(() => matrix.counts[dim] ?? choices.map(item => item.count), [matrix, dim, choices]);
  const current = settings.switches[dim];
  const selected = current === undefined ? undefined : choices[current];
  const total = useMemo(() => counts.reduce((sum, count) => sum + count, 0), [counts]);
  const choose = (value?: number) => {
    setOpen(false);
    change({ switches: { ...settings.switches, [dim]: value } });
  };
  const step = (by: number) => {
    const next = ((current ?? -1) + by + 1 + choices.length + 1) % (choices.length + 1) - 1;
    choose(next < 0 ? undefined : next);
  };
  const arrow = (event: KeyboardEvent) => {
    if (open || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
    event.preventDefault();
    step(event.key === "ArrowLeft" ? -1 : 1);
  };
  const name = dim === "positive" && settings.artists ? "画师串" : dimensions[dim];
  const inline = choices.length <= 6 && width >= name.length * 14 + 110 + choices.length * 96 &&
    choices.every((_, index) => label(dim, index).length <= 9);
  const text = (index?: number) => {
    const title = index === undefined ? "不区分" : label(dim, index);
    const count = index === undefined ? total : counts[index];
    return <><span className={index !== undefined && title !== choices[index].label ? "md-diff" : ""}>{title}</span><small>{formatCount(count)} 张</small></>;
  };
  return <div ref={container} className="md-switch" onKeyDown={arrow} role="group" aria-label={name}>
    <strong>{name}</strong>
    {inline ? <>
      <button aria-pressed={!selected} onClick={() => choose()}>{text()}</button>
      {choices.map((item, index) => <button key={index} data-tooltip={item.text} className={counts[index] ? "" : "md-zero"} aria-pressed={current === index} onClick={() => choose(index)}>{text(index)}</button>)}
    </> : <>
      <button aria-label={`上一种${name}`} onClick={() => step(-1)}><ChevronLeft size={15} /></button>
      <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger asChild><button className="md-trigger" aria-pressed={!!selected} data-tooltip={selected?.text ?? `搜索 ${formatCount(choices.length)} 种${name}`}>{text(current)}<ChevronDown size={14} /></button></Popover.Trigger>
        <Popover.Portal><Popover.Content className="md-popup" sideOffset={8} collisionPadding={12}>
          <h3>{name} · {formatCount(choices.length)} 种</h3>
          <ChoiceList {...{ data, dim, label, counts, choose, current }} />
        </Popover.Content></Popover.Portal>
      </Popover.Root>
      <button aria-label={`下一种${name}`} onClick={() => step(1)}><ChevronRight size={15} /></button>
    </>}
  </div>;
}

export function Switches(props: ControlsProps) {
  const { settings } = props;
  const { layout } = settings;
  const filters = settings.view === "facets" ? layout.switches : [...layout.switches, ...layout.facets];
  if (!filters.length) return null;
  return <div className="md-switches">
    {filters.map(dim => <Switch key={dim} {...props} dim={dim} />)}
  </div>;
}

export function summary(data: Dataset, settings: Settings) {
  const { layout, view, switches, allowed, hideEmpty } = settings;
  const filters = view === "facets" ? layout.switches : [...layout.switches, ...layout.facets];
  const items: string[] = [];
  for (const dim of filters) {
    const value = switches[dim];
    if (value !== undefined) items.push(`${dimensions[dim]}只看 ${data.choices[dim][value].label}`);
  }
  for (const dim of [...layout.rows, ...layout.cols]) {
    if (allowed[dim]) items.push(`${dimensions[dim]}已隐藏 ${formatCount(data.choices[dim].length - allowed[dim].size)} 个取值`);
  }
  if (hideEmpty) items.push("已隐藏空行空列");
  return items.join(" · ");
}

export function Help() {
  return <Popover.Root>
    <Popover.Trigger asChild><Button size="sm" variant="ghost"><CircleHelp size={16} />怎么用</Button></Popover.Trigger>
    <Popover.Portal><Popover.Content className="md-popup md-help" align="end" sideOffset={8}>
      <h3>从一张喜欢的图开始</h3>
      <p><b>先看全貌。</b> 默认所有图都在。同格的图叠在一起，点图片看大图、翻下一张，或把它固定在左边。</p>
      <p><b>只换一个条件。</b> 点正向、负面等选项，或用左右键切换。选「不区分」就又能看到所有取值。</p>
      <p><b>想同时看。</b> 点「全部铺开」把参数排成多层表头。「展开图片」则是把每叠里的图片摊开。</p>
      <p><b>想分组看。</b> 在「调整行列」里把某项放到「分面」，再点「分面小图」，每种取值就有一张表。</p>
      <p><b>找相似图或对细节。</b> 点开大图，选它做星形对比的中心，或先后挑两张做叠图对比。</p>
    </Popover.Content></Popover.Portal>
  </Popover.Root>;
}

import { useState } from "react";
import type { ComboSourceRow } from "../../../lib/api";
import { noises, numeric, originalFields, samplers, type Fields, type ParamsMode } from "../../../lib/features/style-test";
import { Button, Input, Select, Segmented } from "../../ui/controls";
import { Thumbnail } from "../../ui/Thumbnail";

function Editor({ value, change }: { value: Fields; change: (fields: Fields) => void }) {
  const patch = (key: keyof Fields, v: string) => change({ ...value, [key]: v });
  return <div className="ce-fields">
    <label>采样器<Select label="采样器" options={[["inherit", "沿用酒馆"], ...samplers]} value={value.sampler || "inherit"} onChange={v => patch("sampler", v === "inherit" ? "" : v)} /></label>
    <label>噪声表<Select label="噪声表" options={[["inherit", "沿用酒馆"], ...noises.map(n => [n, n] as const)]} value={value.noise || "inherit"} onChange={v => patch("noise", v === "inherit" ? "" : v)} /></label>
    {numeric.map(([key, label, min, max, step]) => <label key={key}>{key === "seed" ? "种子（0 随机）" : label}
      <Input aria-label={label} type="number" min={min} max={max} step={step} value={value[key] ?? ""} onChange={e => patch(key, e.target.value)} placeholder="沿用酒馆" /></label>)}
  </div>;
}

export function StyleParameters({ rows, mode, setMode, common, setCommon, edits, setEdits, repeat, setRepeat }: {
  rows: ComboSourceRow[]; mode: ParamsMode; setMode: (v: ParamsMode) => void; common: Fields; setCommon: (f: Fields) => void;
  edits: Record<number, Fields>; setEdits: (v: Record<number, Fields>) => void; repeat: number; setRepeat: (n: number) => void;
}) {
  const [id, select] = useState<number>();
  const row = rows.find(r => r.id === id) ?? rows[0];
  const count = rows.filter(r => edits[r.id]).length;
  const base = mode === "original" && row ? originalFields(row) : mode === "custom" ? common : {};
  return <>
    <div className="rt-row"><h3>出图参数</h3>
      <Segmented<ParamsMode> label="参数来源" value={mode} onChange={setMode}
        options={[{ value: "current", label: "沿用酒馆" }, { value: "original", label: "跟随原图" }, { value: "custom", label: "统一设置" }]} />
    </div>
    {mode === "custom" && <Editor value={common} change={setCommon} />}
    <p className="ce-note">空白或缺失的参数沿用测试开始时的酒馆设置。模型和尺寸由柏宝绘决定。</p>
    {row && <details className="ce-specific">
      <summary>给不同画风单独设置{count ? `（已设 ${count} 个，优先使用）` : ""}</summary>
      <div className="ce-choose">{rows.map(r => <button key={r.id} type="button" aria-pressed={row.id === r.id} title={r.artists} onClick={() => select(r.id)}>
        <span className="ce-thumb"><Thumbnail rowId={r.id} alt="" /></span>#{r.id}{edits[r.id] && " ✓"}
      </button>)}</div>
      <p className="ce-note">#{row.id} · {row.artists.slice(0, 120)}</p>
      <Editor key={row.id} value={edits[row.id] ?? base} change={v => setEdits({ ...edits, [row.id]: v })} />
      <div className="rt-actions ce-left">
        <Button size="sm" onClick={() => setEdits({ ...edits, [row.id]: originalFields(row) })}>填入原图参数</Button>
        <Button size="sm" disabled={!edits[row.id]} onClick={() => { const next = { ...edits }; delete next[row.id]; setEdits(next); }}>取消这张的单独设置</Button>
      </div>
    </details>}
    <label className="ce-mode">每组出图<Input type="number" min={1} max={50} value={repeat || ""} style={{ width: 80 }} onChange={e => setRepeat(Number(e.target.value))} />张</label>
  </>;
}

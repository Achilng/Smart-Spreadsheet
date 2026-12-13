import { useEffect, useRef, useState, type FormEvent } from "react";
import { Check, Copy, Filter, Pencil, Plus, Trash2 } from "lucide-react";
import type { NegativePreset } from "../../lib/api";
import { errorText, formatCount } from "../../lib/utils/format";
import { editNegative, ensureNegativePresets, loadNegativePresets, registerNegative, removeNegative, useNegativePresets } from "../state/negative-presets";
import { setQuery, useRows } from "../state/library";
import { notify } from "../state/notices";
import { Button, Hint, Input, Modal, Textarea } from "../ui/controls";
import "./negative-presets.css";

/** 只看负面就是这段登记的图（替换掉已有的登记负面条件，其它过滤保留）。 */
export function showNegativePresetRows(preset: NegativePreset): void {
  const filters = useRows.getState().query.filters.filter(filter => filter.type !== "negativePreset");
  setQuery({ filters: [...filters, { type: "negativePreset", operator: "is", presetId: preset.id }] });
}

export function useCopy(): [string | null, (key: string, text: string, label: string) => Promise<void>] {
  const [copied, setCopied] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async (key: string, text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key); clearTimeout(timer.current); timer.current = setTimeout(() => setCopied(null), 1200);
      notify(`已复制${label}`);
    } catch (error) { notify(`复制失败：${errorText(error)}`, "error"); }
  };
  return [copied, copy];
}

function PresetForm({ initial, submitLabel, onSubmit, onCancel }: { initial?: { name: string; text: string }; submitLabel: string; onSubmit: (name: string, text: string) => Promise<void>; onCancel: () => void }) {
  const [name, setName] = useState(initial?.name ?? "");
  const [text, setText] = useState(initial?.text ?? "");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true); setError(null);
    try { await onSubmit(name, text); } catch (failure) { setError(errorText(failure)); } finally { setSaving(false); }
  };
  return <form className="rn-form" onSubmit={event => void submit(event)}>
    <label><span>名字</span><Input value={name} maxLength={41} placeholder="例如：低质量A" aria-label="负面名字" onChange={event => setName(event.target.value)} /></label>
    <label><span>负面内容</span><Textarea value={text} rows={4} placeholder="粘贴整段负面提示词" aria-label="负面内容" onChange={event => setText(event.target.value)} /></label>
    {error && <p className="r-field-error" role="alert">{error}</p>}
    <div className="rn-form-actions"><Button type="button" size="sm" disabled={saving} onClick={onCancel}>取消</Button><Button type="submit" size="sm" variant="primary" disabled={saving || !name.trim() || !text.trim()}>{saving ? "保存中…" : submitLabel}</Button></div>
  </form>;
}

function PresetItem({ preset, onShow }: { preset: NegativePreset; onShow?: () => void }) {
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copied, copy] = useCopy();
  const remove = async () => {
    setBusy(true);
    try { await removeNegative(preset); notify(`已删除登记的负面 @${preset.name}（图片的负面没有改动，关掉此窗口后可按 Ctrl+Z 撤销）`); }
    catch (error) { notify(`删除失败：${errorText(error)}`, "error"); setBusy(false); }
  };
  if (editing) return <li className="rn-item"><PresetForm initial={preset} submitLabel="保存" onCancel={() => setEditing(false)} onSubmit={async (name, text) => {
    await editNegative(preset, { name: name.trim().replace(/^[@＠]/, "") === preset.name ? undefined : name, text: text.trim() === preset.text ? undefined : text });
    setEditing(false);
  }} /></li>;
  return <li className="rn-item">
    <div className="rn-item-head">
      <span className="rn-chip">@{preset.name}</span>
      <small>{preset.rowCount ? `${formatCount(preset.rowCount)} 张图` : "暂无图片"}</small>
      <div className="rn-item-actions">
        <Hint text="复制这段负面"><Button size="icon" variant="ghost" aria-label={`复制 @${preset.name}`} onClick={() => void copy("text", preset.text, ` @${preset.name}`)}>{copied ? <Check size={13} /> : <Copy size={13} />}</Button></Hint>
        {onShow && <Hint text="只看用这段负面的图"><Button size="icon" variant="ghost" aria-label={`只看 @${preset.name} 的图`} disabled={!preset.rowCount} onClick={onShow}><Filter size={13} /></Button></Hint>}
        <Hint text="改名字或内容"><Button size="icon" variant="ghost" aria-label={`编辑 @${preset.name}`} onClick={() => setEditing(true)}><Pencil size={13} /></Button></Hint>
        <Hint text="删除这个登记"><Button size="icon" variant="ghost" aria-label={`删除 @${preset.name}`} onClick={() => setConfirming(true)}><Trash2 size={13} /></Button></Hint>
      </div>
    </div>
    <p className="rn-text" data-expanded={expanded}>{preset.text}</p>
    {preset.text.length > 120 && <button type="button" className="rn-link" onClick={() => setExpanded(!expanded)}>{expanded ? "收起" : "展开全文"}</button>}
    {confirming && <div className="rn-confirm" role="alert"><span>删除登记「@{preset.name}」？图片自己的负面不会改动。</span><Button size="sm" disabled={busy} onClick={() => setConfirming(false)}>取消</Button><Button size="sm" variant="danger" disabled={busy} onClick={() => void remove()}>删除</Button></div>}
  </li>;
}

/** canFilter=false：在工具箱里打开时没有主窗口的图片列表，不显示「只看这些图」。 */
export function NegativePresetsDialog({ onClose, initialText, canFilter = true }: { onClose: () => void; initialText?: string; canFilter?: boolean }) {
  const list = useNegativePresets(state => state.list);
  const error = useNegativePresets(state => state.error);
  const [creating, setCreating] = useState(Boolean(initialText));
  useEffect(() => { ensureNegativePresets(); void loadNegativePresets(); }, []);
  return <Modal open onClose={onClose} width={560} className="rn-dialog" title="登记的负面" description="给常用的一整段负面起个短名字。图片的负面和它一字不差时，详情栏会显示成 @名字，过滤里也能按它筛图。">
    {creating
      ? <PresetForm initial={{ name: "", text: initialText ?? "" }} submitLabel="登记" onCancel={() => setCreating(false)} onSubmit={async (name, text) => { const preset = await registerNegative(name, text); notify(`已登记负面 @${preset.name}`); setCreating(false); }} />
      : <Button size="sm" onClick={() => setCreating(true)}><Plus size={14} />登记一段新的负面</Button>}
    {error && <p className="r-field-error" role="alert">{error}</p>}
    {list.length === 0
      ? <p className="r-muted rn-empty">还没有登记过负面。也可以在详情栏「负向提示词」里点「登记这段负面」，直接把当前图片的负面登记下来。</p>
      : <ul className="rn-list">{list.map(preset => <PresetItem key={preset.id} preset={preset} onShow={canFilter ? () => { showNegativePresetRows(preset); onClose(); } : undefined} />)}</ul>}
  </Modal>;
}

import { useEffect, useState, type FormEvent } from "react";
import { BookmarkPlus, Check, Copy, Filter, ListChecks } from "lucide-react";
import { negativeKey, type RowRecord } from "../../lib/api";
import { errorText } from "../../lib/utils/format";
import { ensureNegativePresets, presetForNegative, registerNegative, useNegativePresets } from "../state/negative-presets";
import { notify } from "../state/notices";
import { Button, Hint, Input } from "../ui/controls";
import { FieldEditor } from "../ui/FieldEditor";
import { DetailFold } from "./DetailOrganization";
import { NegativePresetsDialog, showNegativePresetRows, useCopy } from "./NegativePresetsDialog";
import "./negative-presets.css";

/** 详情栏的负向提示词：和登记的负面一字不差时折叠成 @名字，展开才是原文。 */
export function DetailNegative({ row }: { row: RowRecord }) {
  useEffect(() => { ensureNegativePresets(); }, []);
  const byText = useNegativePresets(state => state.byText);
  const preset = presetForNegative(row.negativePrompt, byText);
  const hasText = Boolean(negativeKey(row.negativePrompt));
  const [registering, setRegistering] = useState(false);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [manager, setManager] = useState(false);
  const [copied, copy] = useCopy();
  useEffect(() => { setRegistering(false); setName(""); setError(null); }, [row.id]);
  const register = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true); setError(null);
    try { const created = await registerNegative(name, row.negativePrompt ?? ""); notify(`已登记负面 @${created.name}，可按 Ctrl+Z 撤销`); setRegistering(false); setName(""); }
    catch (failure) { setError(errorText(failure)); }
    finally { setSaving(false); }
  };
  return <DetailFold name="negativePrompt" label="负向提示词" summary={preset ? `@${preset.name}` : row.negativePrompt || "未填写"}>
    <div className="rn-bar">
      {preset
        ? <><span className="rn-chip" data-tooltip="这张图的负面和这段登记的负面一字不差">@{preset.name}</span>
          <Hint text={`复制 @${preset.name} 的全文`}><Button size="icon" variant="ghost" aria-label={`复制 @${preset.name}`} onClick={() => void copy("preset", preset.text, ` @${preset.name}`)}>{copied ? <Check size={13} /> : <Copy size={13} />}</Button></Hint>
          <Hint text="只看负面和这段一样的图"><Button size="icon" variant="ghost" aria-label={`只看 @${preset.name} 的图`} onClick={() => showNegativePresetRows(preset)}><Filter size={13} /></Button></Hint></>
        : hasText && !registering && <Button size="sm" variant="ghost" onClick={() => setRegistering(true)}><BookmarkPlus size={13} />登记这段负面</Button>}
      <Button size="sm" variant="ghost" className="rn-manage" onClick={() => setManager(true)}><ListChecks size={13} />登记的负面</Button>
    </div>
    {registering && <form className="rn-register" onSubmit={event => void register(event)}>
      <Input autoFocus value={name} maxLength={41} placeholder="给这段负面起个名字，例如 低质量A" aria-label="负面名字" onChange={event => setName(event.target.value)} onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); setRegistering(false); } }} />
      <Button type="button" size="sm" disabled={saving} onClick={() => { setRegistering(false); setError(null); }}>取消</Button>
      <Button type="submit" size="sm" variant="primary" disabled={saving || !name.trim()}>{saving ? "登记中…" : "登记"}</Button>
    </form>}
    {error && <p className="r-field-error" role="alert">{error}</p>}
    <FieldEditor row={row} label="负向提示词" field="negativePrompt" />
    {manager && <NegativePresetsDialog onClose={() => setManager(false)} />}
  </DetailFold>;
}

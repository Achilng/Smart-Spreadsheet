import { useEffect, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { listGroups, listTags, setComboExportBindings, type ComboBinding, type GroupSummary, type NegativePreset, type TagSummary } from "../../../lib/api";
import { errorText, formatCount } from "../../../lib/utils/format";
import { Button, Modal, Segmented, Select, type SelectOption } from "../../ui/controls";

interface Draft { key: number; kind: "group" | "tag"; target: string; presetIds: number[] }
let nextKey = 1;
const toDraft = (binding: ComboBinding): Draft => ({ key: nextKey++, kind: binding.kind, target: binding.kind === "group" ? (binding.groupId != null ? String(binding.groupId) : "") : (binding.tag ?? ""), presetIds: [...binding.presetIds] });

/** 设置「在这个分组里 / 带这个 TAG 的图 → 配哪些负面」，保存后下次还在。 */
export function ComboBindingsDialog({ bindings, presets, onClose, onSaved }: {
  bindings: ComboBinding[];
  presets: NegativePreset[];
  onClose: () => void;
  onSaved: (bindings: ComboBinding[], apply: boolean) => void;
}) {
  const [drafts, setDrafts] = useState<Draft[]>(() => bindings.length ? bindings.map(toDraft) : [toDraft({ kind: "group", presetIds: [] })]);
  const [groups, setGroups] = useState<GroupSummary[]>([]);
  const [tags, setTags] = useState<TagSummary[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    void Promise.all([listGroups(), listTags()]).then(([groupList, tagList]) => { setGroups(groupList); setTags(tagList); })
      .catch(cause => setError(`读取分组和 TAG 失败：${errorText(cause)}`));
  }, []);

  const change = (key: number, patch: Partial<Draft>) => setDrafts(list => list.map(draft => draft.key === key ? { ...draft, ...patch } : draft));
  const presetIds = new Set(presets.map(preset => preset.id));

  function optionsFor(draft: Draft): SelectOption<string>[] {
    const options: SelectOption<string>[] = draft.kind === "group"
      ? groups.map(group => [String(group.id), group.name, `${formatCount(group.memberCount)} 张`] as const)
      : tags.map(tag => [tag.name, tag.name, `${formatCount(tag.rowCount)} 张`] as const);
    if (draft.target && !options.some(([value]) => value === draft.target)) options.unshift([draft.target, draft.kind === "group" ? "（这个分组已被删除）" : `${draft.target}（已没有图片带这个 TAG）`]);
    return options;
  }

  async function submit(apply: boolean) {
    for (const [index, draft] of drafts.entries()) {
      if (!draft.target) { setError(`第 ${index + 1} 条还没选${draft.kind === "group" ? "分组" : " TAG"}。不需要的话可以点右边的垃圾桶删掉。`); return; }
      if (!draft.presetIds.some(id => presetIds.has(id))) { setError(`第 ${index + 1} 条还没选要配的负面。`); return; }
    }
    const list: ComboBinding[] = drafts.map(draft => draft.kind === "group"
      ? { kind: "group", groupId: Number(draft.target), presetIds: draft.presetIds.filter(id => presetIds.has(id)) }
      : { kind: "tag", tag: draft.target, presetIds: draft.presetIds.filter(id => presetIds.has(id)) });
    setSaving(true); setError(null);
    try { onSaved(await setComboExportBindings(list), apply); }
    catch (cause) { setError(`保存失败：${errorText(cause)}`); }
    finally { setSaving(false); }
  }

  return <Modal open width={640} busy={saving} className="ce-bindings-dialog" onClose={onClose} title="按分组 / TAG 绑定负面"
    description="提前设好：在某个分组里、或者带某个 TAG 的图，自动配上哪些负面。回到面板点「按绑定打勾」就会照着勾。设置会一直保存，下次打开还在。"
    footer={<><Button disabled={saving} onClick={onClose}>取消</Button><Button disabled={saving} onClick={() => void submit(false)}>只保存</Button><Button variant="primary" disabled={saving} onClick={() => void submit(true)}>保存并按绑定打勾</Button></>}>
    {!presets.length && <p className="rt-warning">还没有登记过负面，先在面板第 2 步「登记 / 管理负面」里登记几个，再来设置绑定。</p>}
    <ol className="ce-bindings">
      {drafts.map((draft, index) => <li key={draft.key} className="ce-binding">
        <div className="ce-binding-head">
          <span className="ce-binding-index">{index + 1}</span>
          <Segmented label="按什么绑定" value={draft.kind} onChange={kind => change(draft.key, { kind, target: "" })} options={[{ value: "group", label: "分组" }, { value: "tag", label: "TAG" }]} />
          <Select label={draft.kind === "group" ? "选择分组" : "选择 TAG"} className="ce-binding-target" value={draft.target} placeholder={draft.kind === "group" ? (groups.length ? "选择一个分组" : "还没有分组") : (tags.length ? "选择一个 TAG" : "还没有 TAG")}
            disabled={draft.kind === "group" ? !groups.length : !tags.length} options={optionsFor(draft)} onChange={target => change(draft.key, { target })} />
          <Button variant="ghost" size="icon" aria-label={`删除第 ${index + 1} 条绑定`} title="删除这条绑定" onClick={() => setDrafts(list => list.filter(item => item.key !== draft.key))}><Trash2 size={14} /></Button>
        </div>
        <div className="ce-binding-presets"><span>配这些负面：</span>
          {presets.map(preset => {
            const on = draft.presetIds.includes(preset.id);
            return <button key={preset.id} type="button" className="ce-chip" aria-pressed={on} title={preset.text}
              onClick={() => change(draft.key, { presetIds: on ? draft.presetIds.filter(id => id !== preset.id) : [...draft.presetIds, preset.id] })}>@{preset.name}</button>;
          })}
        </div>
      </li>)}
    </ol>
    <Button size="sm" onClick={() => setDrafts(list => [...list, toDraft({ kind: "group", presetIds: [] })])}><Plus size={14} />添加一条绑定</Button>
    {error && <p className="r-field-error" role="alert">{error}</p>}
  </Modal>;
}

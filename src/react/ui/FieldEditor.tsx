import { useEffect, useImperativeHandle, useRef, useState, type ReactNode, type Ref } from "react";
import { Check, Copy, CornerDownLeft, Pencil } from "lucide-react";
import { mutableRowState, updateCharacterPrompt, updateNegativePrompt, updateNote, updatePositivePrompt, type RowRecord } from "../../lib/api";
import { patchRowFields, useLibrary } from "../state/library";
import { recordRowStateChange } from "../state/history";
import { runTask, useTasks } from "../state/tasks";
import { notify } from "../state/notices";
import { errorText } from "../../lib/utils/format";
import { Button, Hint, Modal, Textarea } from "./controls";
import { afterLibraryMutation } from "../state/library-changes";

type Field = "positivePrompt" | "characterPrompt" | "negativePrompt" | "note";
const drafts = new Map<string, string>();
export function hasFieldDrafts(): boolean { return drafts.size > 0; }
export function clearFieldDrafts(): void { drafts.clear(); }

function revealEditor(node: HTMLDivElement | null) {
  node?.scrollIntoView({ block: "nearest" });
}

export function FieldEditor({ row, field, label, heading, alternate, className, display, ref }: {
  row: RowRecord; field: Field; label: string; heading?: ReactNode; className?: string;
  ref?: Ref<{ begin: () => void }>;
  /** Keep the editor and its unsaved draft alive while another view is shown. */
  alternate?: { label: string; value: string | null; action: ReactNode; content: ReactNode };
  /** Custom read view; editing and copying still use the saved field verbatim. */
  display?: ReactNode;
}) {
  const directory = useLibrary(state => state.snapshot?.dataDirectory);
  const key = `${directory}\u0000${row.id}\u0000${field}`;
  const busy = useTasks(state => state.busy);
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const [base, setBase] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [discard, setDiscard] = useState(false);
  const [restored, setRestored] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(copyTimer.current), []);
  const begin = () => {
    if (editing) {
      requestAnimationFrame(() => textarea.current?.focus());
      return;
    }
    const current = row[field] ?? "";
    const draft = drafts.get(key);
    setBase(current); setValue(draft ?? current); setRestored(draft !== undefined && draft !== current); setError(null); setEditing(true);
  };
  useImperativeHandle(ref, () => ({ begin }));
  const cancel = () => { if (value !== base) setDiscard(true); else { drafts.delete(key); setEditing(false); } };
  const save = async () => {
    if (saving || busy) return;
    setSaving(true); setError(null);
    const before = mutableRowState(row);
    const saved = value;
    try {
      await runTask(`保存${label}`, async () => {
        if (field === "positivePrompt" || field === "characterPrompt") {
          const result = await (field === "positivePrompt" ? updatePositivePrompt : updateCharacterPrompt)(row.id, saved);
          patchRowFields(row.id, { [field]: saved, artists: result.newArtists, artistLlm: result.artistLlm ?? null }, { reload: false });
        } else {
          await (field === "negativePrompt" ? updateNegativePrompt : updateNote)(row.id, saved);
          patchRowFields(row.id, { [field]: field === "note" ? saved.trim() || null : saved }, { reload: false });
        }
        drafts.delete(key); setEditing(false); setRestored(false);
        await afterLibraryMutation({ history: () => recordRowStateChange(`编辑${label}`, [before]), impact: { kind: "text", rowIds: [row.id] } });
      });
    } catch (failure) { setError(errorText(failure)); }
    finally { setSaving(false); }
  };
  const copyLabel = alternate?.label ?? label;
  const copyValue = alternate ? alternate.value : row[field];
  const copy = async () => {
    if (!copyValue) return;
    try {
      await navigator.clipboard.writeText(copyValue);
      setCopied(copyLabel);
      clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(null), 1200);
      if (!heading) notify(`已复制${copyLabel}`);
    } catch (failure) { notify(`复制失败：${errorText(failure)}`, "error"); }
  };
  return <section className={className}>
    <div className="r-section-heading">
      {heading ?? <h4>{label}</h4>}
      <div className="r-field-actions">
        {alternate ? alternate.action : !editing && (heading
          ? <Hint text={`编辑${label}`}><Button variant="ghost" size="icon" aria-label={`编辑${label}`} onClick={begin} disabled={busy}><Pencil size={15} /></Button></Hint>
          : <Button variant="ghost" size="sm" onClick={begin} disabled={busy}><Pencil size={13} />编辑</Button>)}
        <Hint text={editing && !alternate ? `复制已保存的${copyLabel}` : `复制${copyLabel}`}>
          <Button variant="ghost" size={heading ? "sm" : "icon"} className="r-field-copy" disabled={!copyValue}
            aria-label={`复制${copyLabel}`} data-copied={copied === copyLabel} onClick={() => void copy()}>
            {copied === copyLabel ? <Check size={14} /> : <Copy size={14} />}
            {heading && <span aria-live="polite">{copied === copyLabel ? "已复制" : "复制"}</span>}
          </Button>
        </Hint>
      </div>
    </div>
    <div key={alternate ? "alternate" : "field"}>{alternate ? alternate.content : editing ? <div ref={revealEditor} className="r-inline-editor">
      {restored && <p className="r-muted">已恢复此图片未保存的草稿</p>}
      <Textarea ref={textarea} autoFocus aria-label={`编辑${label}`} value={value} disabled={saving} rows={field === "note" ? 3 : 6} onChange={event => {
        const next = event.target.value; setValue(next); if (next === base) drafts.delete(key); else drafts.set(key, next);
      }} onKeyDown={event => {
        if (event.nativeEvent.isComposing || saving) return;
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); cancel(); }
        if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); event.stopPropagation(); void save(); }
      }} />
      {error && <p className="r-field-error" role="alert">保存失败：{error}</p>}
      <div className="r-inline-editor-footer">
        <span>Shift+Enter 换行</span>
        <Button variant="ghost" size="sm" disabled={saving} onClick={cancel}>取消</Button>
        <Button variant="primary" size="sm" data-tooltip="Enter 保存" disabled={busy || saving} onClick={() => void save()}>
          {saving ? "保存中…" : <>保存<CornerDownLeft size={13} /></>}
        </Button>
      </div>
    </div> : display ?? <p className={row[field] ? "r-prompt" : "r-muted"}>{row[field] || "暂无内容"}</p>}</div>
    <Modal open={discard} onClose={() => setDiscard(false)} title={`放弃${label}修改？`} footer={<><Button onClick={() => setDiscard(false)}>继续编辑</Button><Button variant="danger" onClick={() => { drafts.delete(key); setEditing(false); setDiscard(false); }}>放弃修改</Button></>}>
      <p>尚未保存的内容将被丢弃。</p>
    </Modal>
  </section>;
}

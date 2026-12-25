import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { createPortal } from "react-dom";
import { BookOpen, Check, Pencil, Plus, Sparkles, Trash2 } from "lucide-react";
import { reviewAgentMemory, saveAgentMemory, type AgentMemoryBook, type AgentMemoryProposal } from "../../../lib/api/agent";
import { errorText } from "../../../lib/utils/format";
import { Button, Checkbox, Modal } from "../../ui/controls";
import { notify } from "../../state/notices";
import "./memory.css";

export type MemoryHandle = { suggest(library: string, conversation: string, text: string): void; forgetSuggestions(id: string): void };
type Suggestion = AgentMemoryProposal & { revision: number; conversation: string | null; batch: number };
type Edit = { index: number; text: string; revision: number };
const MAX_RULES = 32;
const MAX_LENGTH = 160;

function action(s: AgentMemoryProposal) {
  return !s.after ? "删除" : s.before.length > 1 ? "合并" : s.before.length ? "更新" : "新增";
}
function fingerprint(s: AgentMemoryProposal) {
  return JSON.stringify([s.before, s.after]);
}

export function AgentMemory({ ref, libraryId, current, book, onSaved, slot }: {
  ref: Ref<MemoryHandle>; slot: HTMLElement | null; libraryId: string; current: string | null; book: AgentMemoryBook;
  onSaved(book: AgentMemoryBook): void;
}) {
  const [open, setOpen] = useState(false);
  const [queue, setQueue] = useState<Suggestion[]>([]);
  const [editing, setEditing] = useState<Edit | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [tidying, setTidying] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const removed = useRef(new Set<string>());
  const dismissed = useRef(new Set<string>());
  const batch = useRef(0);
  const alive = useRef(false);
  const locked = useRef(false);
  const revision = useRef(book.revision);
  revision.current = book.revision;
  const suggestions = queue.filter(s => s.revision === book.revision);
  const first = suggestions.find(s => s.conversation === current);
  const busy = saving || !!editing || deleting !== null;

  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const show = () => { setOpen(true); setNotice(""); setError(""); };
  const cancelEdit = () => { setEditing(null); setDeleting(null); setError(""); };
  const close = () => { cancelEdit(); setOpen(false); };

  async function review(message: string | null, conversation: string | null) {
    const tidy = message === null;
    const token = ++batch.current;
    const version = book.revision;
    if (tidy) { setTidying(true); setNotice(""); setError(""); }
    try {
      const proposed = await reviewAgentMemory(libraryId, version, message);
      if (!alive.current || revision.current !== version || (conversation && removed.current.has(conversation))) return;
      const candidates = proposed.filter(p => tidy || !dismissed.current.has(fingerprint(p)));
      if (!tidy && !candidates.length) return;
      setQueue(previous => {
        const keep = previous.filter(s => s.revision === version);
        const keys = new Set(keep.map(fingerprint));
        for (const change of candidates) {
          const key = fingerprint(change);
          if (keys.has(key)) continue;
          keys.add(key);
          keep.push({ ...change, conversation, revision: version, batch: token });
        }
        return keep.slice(-12);
      });
      if (tidy) setNotice(candidates.length ? "请逐条确认整理建议。未确认的内容不会生效。" : "没有发现需要合并或清理的规则。");
    } catch (reason) {
      if (!alive.current) return;
      if (tidy) setError(errorText(reason));
      else notify("这次没能生成记忆建议。可以在记忆本中手动添加，当前对话不受影响。", "error");
    } finally { if (tidy && alive.current) setTidying(false); }
  }
  useImperativeHandle(ref, () => ({
    suggest(library, id, text) {
      if (library === libraryId && book.automatic) void review(text, id);
    },
    forgetSuggestions(id) {
      removed.current.add(id);
      setQueue(list => list.filter(s => s.conversation !== id));
    },
  }));

  async function save(rules: string[], automatic = book.automatic, accepted?: Suggestion) {
    if (locked.current) return;
    if (rules.length > MAX_RULES) { setOpen(true); setError("记忆本已满，请先合并或删除旧规则。"); return; }
    locked.current = true;
    setSaving(true); setError(""); setNotice("");
    try {
      const next = await saveAgentMemory(libraryId, { revision: book.revision, rules, automatic });
      if (!alive.current) return;
      // Only siblings of the accepted patch were checked for disjoint edits.
      // Manual changes invalidate all suggestions based on the old book.
      setQueue(list => accepted ? list.filter(s => s !== accepted && s.batch === accepted.batch
        && s.before.every(rule => next.rules.includes(rule)) && !next.rules.includes(s.after))
        .map(s => ({ ...s, revision: next.revision })) : []);
      revision.current = next.revision;
      onSaved(next);
      if (!open && accepted) notify("已保存到记忆本，下次对话也会沿用。");
      cancelEdit();
      setNotice(automatic !== book.automatic
        ? automatic ? "已开启自动建议。" : "已关闭自动建议。已保存的规则仍会使用。"
        : "记忆本已更新，从下一条消息起生效。");
    } catch (reason) {
      if (alive.current) { setOpen(true); setError(errorText(reason)); }
    } finally { locked.current = false; if (alive.current) setSaving(false); }
  }

  function accept(s: Suggestion) {
    if (s.revision !== book.revision || !s.before.every(rule => book.rules.includes(rule))) {
      setError("原规则已变更，请重新整理。"); return;
    }
    const rules = book.rules.filter(rule => !s.before.includes(rule));
    if (s.after) rules.splice(s.before.length ? book.rules.indexOf(s.before[0]) : rules.length, 0, s.after);
    void save(rules, book.automatic, s);
  }
  function ignore(s: Suggestion) {
    dismissed.current.add(fingerprint(s));
    setQueue(list => list.filter(entry => entry !== s));
    setNotice(""); setError("");
  }
  function edit(index: number) {
    setEditing({ index, text: book.rules[index] ?? "", revision: book.revision });
    setNotice(""); setError("");
  }
  function commitEdit() {
    if (!editing) return;
    if (editing.revision !== book.revision) { setError("记忆本已变更，请重新编辑。"); return; }
    const rules = [...book.rules];
    rules[editing.index] = editing.text.trim();
    void save(rules);
  }

  const quickAdd = first && !first.before.length && first.after.length <= 56;
  const editor = editing && <div className="memory-editor">
    <textarea className="r-input" aria-label="规则内容" rows={2} autoFocus disabled={saving} value={editing.text}
      placeholder="例如，整理提示词时只改主提示词，保留角色提示词。" maxLength={MAX_LENGTH}
      onChange={event => setEditing({ ...editing, text: event.target.value })} />
    <div className="memory-actions"><small>{editing.text.length} / {MAX_LENGTH}</small>
      <Button size="sm" disabled={saving} onClick={cancelEdit}>取消</Button>
      <Button size="sm" variant="primary" disabled={saving || !editing.text.trim()} onClick={commitEdit}>保存规则</Button>
    </div>
  </div>;

  return <>
    <button className="memory-trigger" type="button" onClick={show} aria-label="记忆本" data-tooltip="查看或编辑跨对话使用的规则">
      <BookOpen size={16} />记忆本{suggestions.length > 0 && <span>{suggestions.length}</span>}
    </button>
    {slot && first && !open && createPortal(<div className="memory-question">
      <Sparkles size={16} />
      <div><strong>{quickAdd ? "以后也按这条规则处理吗？" : `要${action(first)}这条记忆吗？`}</strong>
        <p className={quickAdd ? "is-full" : ""}>{first.after || first.before.join("、")}</p></div>
      <Button size="sm" variant="ghost" disabled={saving} onClick={() => ignore(first)}>忽略</Button>
      {quickAdd ? <Button size="sm" disabled={saving} onClick={() => accept(first)}>同意记住</Button>
        : <Button size="sm" onClick={show}>查看并确认</Button>}
    </div>, slot)}
    <Modal open={open} onClose={close} title="记忆本" width={606} busy={saving} className="memory-dialog"
      description="只保存本资料库的长期规则和偏好。新对话会沿用，临时要求只对当次任务生效。"
      footer={<><div className={error ? "memory-error" : "memory-note"} role="status">{error || notice}</div>
        <Button onClick={close} disabled={saving}>关闭</Button></>}>
      <div className="memory-preference">
        <div><strong>自动建议</strong><p>遇到可能的长期偏好时，会额外请求当前模型判断。保存前先问你。</p></div>
        <Checkbox aria-label="自动建议" checked={book.automatic} disabled={busy || tidying}
          onCheckedChange={value => void save(book.rules, value === true)} />
      </div>
      {suggestions.length > 0 && <section>
        <div className="memory-heading"><strong>等你确认 · {suggestions.length}</strong><span>尚未写入</span></div>
        {suggestions.map(s => <article className="memory-suggestion" key={fingerprint(s)}>
          <div className="memory-heading"><strong>建议{action(s)}</strong><span>{s.conversation ? "来自对话" : "来自 AI 整理"}</span></div>
          {s.before.map(rule => <div key={rule} className="memory-before"><span>原规则</span><p>{rule}</p></div>)}
          {s.after && <div className="memory-after"><span>新规则</span><p>{s.after}</p></div>}
          {s.quote && <p className="memory-quote">你的原话「{s.quote}」</p>}
          <div className="memory-actions">
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => ignore(s)}>忽略</Button>
            <Button size="sm" variant={s.after ? "primary" : "danger"} disabled={busy} onClick={() => accept(s)}>
              <Check size={14} />同意{action(s)}
            </Button>
          </div>
        </article>)}
      </section>}
      <section>
        <div className="memory-heading">
          <strong>已保存 · {book.rules.length} / {MAX_RULES}</strong>
          <Button size="sm" variant="ghost" disabled={busy || tidying || !book.rules.length}
            onClick={() => void review(null, null)}><Sparkles size={14} />{tidying ? "正在整理…" : "AI 整理"}</Button>
          <Button size="sm" disabled={busy || book.rules.length >= MAX_RULES} onClick={() => edit(book.rules.length)}><Plus size={14} />添加规则</Button>
        </div>
        {editing?.index === book.rules.length && editor}
        {!book.rules.length && !editing && <div className="memory-empty">
          <BookOpen size={24} /><strong>还没有保存的规则</strong>
          <p>试着告诉助手「以后整理提示词时，不要改角色提示词」。</p>
        </div>}
        {book.rules.map((rule, index) => <div className="memory-entry" key={rule}>
          {editing?.index === index ? editor : <>
            <span>{index + 1}</span><p>{rule}</p>
            {deleting === rule ? <>
              <Button size="sm" disabled={saving} onClick={cancelEdit}>取消</Button>
              <Button size="sm" variant="danger" disabled={saving} onClick={() => void save(book.rules.filter(r => r !== rule))}>确认删除</Button>
            </> : <>
              <Button size="icon" variant="ghost" aria-label={`编辑第 ${index + 1} 条规则`} disabled={busy} onClick={() => edit(index)}><Pencil size={15} /></Button>
              <Button size="icon" variant="ghost" aria-label={`删除第 ${index + 1} 条规则`} disabled={busy} onClick={() => setDeleting(rule)}><Trash2 size={15} /></Button>
            </>}
          </>}
        </div>)}
      </section>
      <p className="memory-note">已保存的规则会随对话发送给所选模型。请勿填写密码、密钥或个人隐私。</p>
    </Modal>
  </>;
}

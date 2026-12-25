import { useState } from "react";
import { BookOpen, Check, ChevronDown, FileText, Sparkles } from "lucide-react";
import { Streamdown } from "streamdown";
import { agentState, saveAgentMemory, type AgentMemoryBook, type AgentMemoryProposal, type MemoryDecision } from "../../../lib/api/agent";
import { errorText } from "../../../lib/utils/format";
import { Button, Checkbox, Modal, Segmented, Select } from "../../ui/controls";
import { notify } from "../../state/notices";
import { DiffPair } from "./agent-format";
import "./memory.css";

type Mode = "ask" | "always" | "off";
const modes = [
  ["ask", "每次询问"], ["always", "以后都同意更改"], ["off", "关闭自动维护"],
] as const;
const tips = {
  ask: "助手会用当前模型整理长期偏好，在对话里等你批准后再写入。",
  always: "本资料库的记忆修改将自动保存，包括删除。表格等其他操作仍需按原设置审批。",
  off: "助手仍会读取已保存的偏好。你可以手动编辑或点击「AI 整理」。",
};
function modeOf(book: AgentMemoryBook): Mode {
  return book.automatic ? book.autoApprove ? "always" : "ask" : "off";
}

export function AgentMemory({ libraryId, book, onSaved, onTidy }: {
  libraryId: string; book: AgentMemoryBook;
  onSaved(book: AgentMemoryBook): void;
  onTidy(): Promise<boolean>;
}) {
  const [base, setBase] = useState<AgentMemoryBook | null>(null);
  const [text, setText] = useState("");
  const [mode, setMode] = useState<Mode>("ask");
  const [view, setView] = useState<"edit" | "preview">("edit");
  const [busy, setBusy] = useState(false);
  const [tidying, setTidying] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const dirty = base && (text !== base.markdown || mode !== modeOf(base));
  const stale = base && base.revision !== book.revision;
  const length = Array.from(text).length;

  async function show() {
    setBusy(true);
    try {
      const current = await agentState();
      if (current.libraryId !== libraryId) return;
      const next = current.memory;
      if (next.revision !== book.revision) onSaved(next);
      setBase(next); setText(next.markdown); setMode(modeOf(next)); setView("edit");
      setDiscard(false); setError(""); setNotice("");
    } catch (reason) { notify(errorText(reason), "error"); }
    finally { setBusy(false); }
  }
  async function save() {
    if (!base || busy) return;
    setBusy(true); setError("");
    try {
      const next = await saveAgentMemory(libraryId, { ...base, markdown: text, automatic: mode !== "off", autoApprove: mode === "always" });
      onSaved(next);
      setBase(null);
      notify("记忆本已保存，从下一条消息起生效。");
    } catch (reason) { setError(errorText(reason)); }
    finally { setBusy(false); }
  }
  async function tidy() {
    setTidying(true); setError(""); setNotice("");
    try {
      if (await onTidy()) setBase(null);
      else setNotice("没有发现需要整理的内容。");
    } catch (reason) { setError(errorText(reason)); }
    finally { setTidying(false); }
  }
  return <>
    <button className="memory-trigger" type="button" disabled={busy} onClick={() => void show()} aria-label="记忆本"
      data-tooltip="查看或编辑跨对话使用的 memory.md">
      <BookOpen size={16} />记忆本
    </button>
    <Modal open={!!base} onClose={() => dirty ? setDiscard(true) : setBase(null)} title="记忆本" width={720}
      description="这份 Markdown 文件由本资料库的所有对话共用，随对话发送给所选模型。请勿写入隐私或密钥。"
      busy={busy || tidying} className="memory-dialog"
      footer={discard ? <><div className="memory-note">要放弃尚未保存的修改吗？</div>
        <Button onClick={() => setDiscard(false)}>继续编辑</Button>
        <Button variant="danger" onClick={() => setBase(null)}>放弃修改</Button></> :
        <><div className={error || stale || length > 16000 ? "memory-error" : "memory-note"} role="status">
          {error || (stale ? "文件已变化，请复制草稿后重新打开。" : notice || `${length} / 16000 字`)}</div>
          <Button disabled={busy || tidying} onClick={() => dirty ? setDiscard(true) : setBase(null)}>取消</Button>
          <Button variant="primary" disabled={!dirty || !!stale || busy || tidying || length > 16000} onClick={() => void save()}>保存</Button></>}>
      <div className="memory-toolbar">
        <FileText size={16} /><strong>memory.md</strong>
        <Segmented<"edit" | "preview"> label="文件视图" options={[{ value: "edit", label: "编辑" }, { value: "preview", label: "预览" }]} value={view} onChange={setView} />
        <Button size="sm" disabled={busy || tidying || !!dirty || !!stale || !text.trim()} onClick={() => void tidy()}
          title={dirty ? "请先保存修改" : "合并重复偏好，整理章节，清理历史记录"}>
          <Sparkles size={14} />{tidying ? "整理中…" : "AI 整理"}
        </Button>
      </div>
      {view === "edit" ? <textarea className="r-input memory-paper" aria-label="记忆本 Markdown 全文" value={text}
        readOnly={busy || tidying} spellCheck={false} onChange={e => { setText(e.target.value); setError(""); setNotice(""); setDiscard(false); }}
        placeholder={"# 我的偏好\n\n## 整理提示词\n默认只修改主提示词，保留角色提示词。"}
        onKeyDown={e => { if ((e.ctrlKey || e.metaKey) && e.key === "s") { e.preventDefault(); if (dirty && !tidying && !stale) void save(); } }} /> :
        <div className="memory-paper"><Streamdown className="md" mode="static" controls={false} components={{
          a: ({ children }) => <span>{children}</span>, img: ({ alt }) => <span>{alt}</span>,
        }}>{text || "记忆本还是空的。"}</Streamdown></div>}
      <div className="memory-policy"><div><strong>AI 维护记忆</strong><p>{tips[mode]}</p></div>
        <Select<Mode> label="记忆更改审批" value={mode} options={modes} disabled={busy || tidying}
          onChange={value => { setMode(value); setDiscard(false); setNotice(""); }} />
      </div>
    </Modal>
  </>;
}

export type MemoryApproval = { revision: string; decide(id: number, decision: MemoryDecision): Promise<void> };
export function MemoryCard({ card, id, approval }: { card: AgentMemoryProposal; id: number; approval: MemoryApproval }) {
  const [always, setAlways] = useState(false);
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const pending = card.status === "pending";
  const stale = pending && approval.revision !== card.revision;
  const active = pending && !stale;
  const saved = card.status === "approved" || card.status === "automatic";
  const label = stale ? "记忆本已变化，原提案已失效" : {
    approved: "已同意", automatic: "已自动保存", rejected: "已拒绝", pending: "等待审批",
  }[card.status];
  async function decide(action: MemoryDecision) {
    setBusy(true);
    try { await approval.decide(id, action); }
    catch (reason) { notify(errorText(reason), "error"); }
    finally { setBusy(false); }
  }
  return <article className={`ag-card memory-card${saved ? " is-applied" : ""}`}>
    <div className="ag-card-head">
      <BookOpen size={18} /><strong>{active ? "允许修改记忆本吗？" : "记忆本修改"}</strong>
      <span className="memory-file">memory.md · {card.edits.length} 处</span>
      {active ? <span className="ag-time">{label}</span> :
        <button type="button" className="memory-details" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {saved && <Check size={14} />}{label}<ChevronDown size={15} /></button>}
    </div>
    {(active || expanded) && <>
      {card.quote && <div className="memory-quote">你的要求「{card.quote}」</div>}
      <div className="memory-diffs">{card.edits.map((edit, index) => <div key={index}>
        <div className="memory-location">{!edit.before ? "新增" : !edit.after ? "删除" : "改写"} · 第 {edit.line} 行</div>
        {edit.before && edit.after ? <DiffPair before={edit.before} after={edit.after} /> :
          <div className={edit.after ? "memory-add" : "memory-remove"}><b>{edit.after ? "＋" : "－"}</b><span>{edit.after || edit.before}</span></div>}
      </div>)}</div>
    </>}
    {active && <div className="ag-card-actions">
      <label><Checkbox checked={always} disabled={busy} onCheckedChange={v => setAlways(v === true)} />以后都同意更改</label>
      <Button size="sm" disabled={busy} onClick={() => void decide("reject")}>拒绝</Button>
      <Button size="sm" variant="primary" disabled={busy} onClick={() => void decide(always ? "always" : "approve")}>
        <Check size={14} />{always ? "同意并开启" : "同意更改"}
      </Button>
    </div>}
    {active && always && <p className="memory-note">仅限本资料库的记忆本，包含删除。可在右上角「记忆本」恢复每次询问。</p>}
  </article>;
}

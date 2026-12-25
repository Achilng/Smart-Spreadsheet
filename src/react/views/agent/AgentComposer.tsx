import { useImperativeHandle, useRef, useState, type Ref } from "react";
import { ArrowUp, ChevronDown, Eraser, FolderSearch, Paperclip, Sparkles, SquareMousePointer, Tags } from "lucide-react";
import { agentCancel, type AgentContextUsage } from "../../../lib/api/agent";
import { attachmentAccept, DraftAttachment } from "./AgentAttachments";
import { ContextMeter } from "./ContextMeter";

const EFFORT_SHORT: Record<string, string> = { minimal: "最快", low: "低强度", medium: "中强度", high: "高强度", default: "默认强度" };
const SUGGESTIONS = [
  { icon: Eraser, label: "清理提示词", text: "把选中图片正向提示词里「Text:」后面的内容删掉" },
  { icon: Tags, label: "批量加 TAG", text: "给某个画师串的所有图加一个 TAG" },
  { icon: SquareMousePointer, label: "按画师串选图", text: "在主窗口同时选中几个画师串的图" },
  { icon: FolderSearch, label: "统计未分组图片", text: "图库里有多少张图还没分组？" },
];

export type ComposerHandle = { focus(): void; edit(text: string): void };

export function AgentComposer({ ref, draftText, current, running, sending, files, setFiles, addFiles, modelName, effort, usage, contextWindow, openSettings, submit, pending }: {
  ref: Ref<ComposerHandle>; draftText: React.RefObject<string>; current: string | null; running: boolean; sending: boolean; pending: boolean;
  files: File[]; setFiles: React.Dispatch<React.SetStateAction<File[]>>; addFiles(files: FileList): void;
  modelName: string; effort?: string; usage: AgentContextUsage | null; contextWindow: number;
  openSettings(): void; submit(text: string): boolean;
}) {
  // Keep the text across a temporary switch to the operations page without
  // subscribing the rest of the window to each keystroke.
  const [input, setValue] = useState(draftText.current);
  const setInput = (text: string) => { draftText.current = text; setValue(text); };
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => ({
    focus: () => inputRef.current?.focus(),
    edit: text => { setInput(text); inputRef.current?.focus(); },
  }), []);
  const send = () => {
    if (submit(input)) setInput("");
  };
  return <div className="chat-dock">
    <form className="chat-composer" onSubmit={event => { event.preventDefault(); void send(); }} onClick={event => { if (!(event.target instanceof Element && event.target.closest("button"))) inputRef.current?.focus(); }}>
      <input ref={fileInput} type="file" hidden multiple accept={attachmentAccept} onChange={event => { if (event.currentTarget.files) addFiles(event.currentTarget.files); event.currentTarget.value = ""; }} />
      {files.length > 0 && <><div className="ag-file-list">{files.map((file, i) => <DraftAttachment key={`${file.name}-${file.lastModified}-${file.size}-${i}`} file={file} disabled={sending} onRemove={() => setFiles(old => old.filter((_, at) => at !== i))} />)}</div><small className="ag-file-note">模型会收到 PDF 和文本，仅在看图时收到预览或局部图。</small></>}
      <textarea ref={inputRef} readOnly={sending || pending} onPaste={event => { if (event.clipboardData.files.length) { event.preventDefault(); addFiles(event.clipboardData.files); } }} rows={1} value={input} autoFocus aria-label="给整理助手发消息" placeholder={running ? "助手正在处理…" : "描述你想怎么整理图片"}
        onChange={event => setInput(event.target.value)}
        onKeyDown={event => {
          // Enter that confirms an IME candidate must not send.
          if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
          event.preventDefault();
          void send();
        }} />
      <div className="composer-bar">
        <button type="button" className="icon-btn" aria-label="添加图片或文件" data-tooltip="添加图片、PDF 或文本；也可拖入或粘贴截图" disabled={sending || pending || files.length >= 4} onClick={() => fileInput.current?.click()}><Paperclip className="icon" /></button>
        <button type="button" className="chip" data-tooltip="选择助手使用的模型和思考强度" onClick={() => void openSettings()}>
          <Sparkles className="icon sm" />
          <span className="chip-text">{modelName || "选择模型"}</span>
          {modelName && <span className="chip-auto">{EFFORT_SHORT[effort || "medium"] ?? effort}</span>}
          <ChevronDown className="icon sm chip-caret" />
        </button>
        <span className="composer-spacer" />
        {current && usage && <ContextMeter usage={usage} window={contextWindow} />}
        {running
          ? <button type="button" className="composer-send is-stop" aria-label="停止" data-tooltip="停止（已经完成的修改会保留）" onClick={() => { if (current) void agentCancel(current); }}><svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><rect width="12" height="12" x="6" y="6" rx="2" fill="currentColor" stroke="none" /></svg></button>
          : <button type="submit" className="composer-send" aria-label="发送" data-tooltip="发送（Enter）" disabled={(!input.trim() && !files.length) || sending || pending}>{sending ? <span className="spinner" aria-hidden="true" /> : <ArrowUp className="icon" />}</button>}
      </div>
    </form>
    {!current && !pending && !files.length && <div className="chat-suggestions" role="group" aria-label="开场示例">
      {SUGGESTIONS.map(({ icon: Icon, label, text }) => <button key={label} type="button" className="suggestion" data-tooltip={text} onClick={() => { setInput(text); inputRef.current?.focus(); }}>
        <Icon className="icon" aria-hidden="true" />{label}
      </button>)}
    </div>}
    <p className="chat-hint">Enter 发送 · Shift+Enter 换行</p>
  </div>;
}

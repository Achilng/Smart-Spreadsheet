import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { emit, listen } from "@tauri-apps/api/event";
import { PanelLeft, Paperclip, Sparkles, SquarePen } from "lucide-react";
import { clearAttachmentPreviews, encodeAttachment, validateFiles } from "./AgentAttachments";
import {
  decideAgentMemory, reviewAgentMemory, type AgentMemoryBook, agentOperations, agentSend, agentState, deleteAgentConversation, renameAgentConversation, selectedAgentModel,
  DEFAULT_CONTEXT_WINDOW, type AgentContextUsage, type AgentEvent, type AgentMessage, type AgentOperation, type AgentState,
} from "../../../lib/api/agent";
import { errorText } from "../../../lib/utils/format";
import { Button, Modal, Tooltip } from "../../ui/controls";
import { Notices } from "../../ui/Notices";
import { WindowControls } from "../../ui/WindowControls";
import { useRevealWindow } from "../../ui/reveal-window";
import { notify } from "../../state/notices";
import { thumbnails } from "../../../lib/images/thumbnails";
import { clearProgressiveImages } from "../../../lib/images/progressive-images";
import { OperationCard } from "./AgentCards";
import { AgentPreferencesDialog } from "./AgentPreferencesDialog";
import { ImageViewerProvider } from "./AgentMedia";
import { AgentComposer, type ComposerHandle } from "./AgentComposer";
import { AgentMemory, type MemoryApproval } from "./AgentMemory";
import { AgentSidebar } from "./AgentSidebar";
import { AgentThread, type Outgoing } from "./AgentThread";
import { useAgentHistory } from "./useAgentHistory";
import "./agent.css";

document.documentElement.classList.add("agent-doc");

const SIDEBAR_KEY = "agent-sidebar-collapsed";

/** Context usage recorded with the latest model reply. */
function latestUsage(messages: AgentMessage[]): AgentContextUsage | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const usage = messages[index].content.usage as Partial<AgentContextUsage> | undefined;
    if (usage && typeof usage.used === "number") {
      const count = (value: unknown) => typeof value === "number" ? value : undefined;
      return { used: usage.used, window: Number(usage.window) || DEFAULT_CONTEXT_WINDOW, source: usage.source === "api" ? "api" : "estimate", compactions: Number(usage.compactions) || 0, input: count(usage.input), cached: count(usage.cached) };
    }
  }
  return null;
}

function readCollapsed(): boolean {
  try { return localStorage.getItem(SIDEBAR_KEY) === "1"; } catch { return false; }
}

export function AgentWindow() {
  const [state, setState] = useState<AgentState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [current, setCurrent] = useState<string | null>(null);
  const [page, setPage] = useState<"chat" | "operations">("chat");
  const { history, page: thread } = useAgentHistory(current);
  const historyRef = useRef(history);
  historyRef.current = history;
  const [outgoing, setOutgoing] = useState<Outgoing | null>(null);
  const [operations, setOperations] = useState<AgentOperation[]>([]);
  const [files, setFiles] = useState<File[]>([]);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const addFiles = (incoming: FileList | File[]) => {
    if (sending || pending || !incoming.length) return;
    const next = [...files, ...Array.from(incoming)];
    try { validateFiles(next); setFiles(next); inputRef.current?.focus(); }
    catch (error) { notify(errorText(error), "error"); }
  };
  const inputRef = useRef<ComposerHandle>(null);
  const [sending, setSending] = useState(false);
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null);
  const draftText = useRef("");
  const currentRef = useRef<string | null>(null);
  const stateRequest = useRef(0);
  currentRef.current = current;

  const reloadState = useCallback(async () => {
    const request = ++stateRequest.current;
    try {
      const next = await agentState();
      if (request !== stateRequest.current) return false;
      setState(next);
      setLoadError(null);
      return true;
    } catch (error) {
      if (request === stateRequest.current) setLoadError(errorText(error));
      return false;
    }
  }, []);
  const reloadOperations = useCallback(async () => {
    try { setOperations(await agentOperations(100)); } catch { /* shown on the page when it matters */ }
  }, []);
  useEffect(() => {
    void reloadState(); void reloadOperations();
    void emit("agent://request-main-view").catch(() => {});
    const stops: Promise<() => void>[] = [
      listen<AgentEvent>("agent://event", event => {
        const payload = event.payload;
        if (payload.kind === "run-start" || payload.kind === "run-end") void reloadState();
        historyRef.current.event(payload);
      }),
      listen("agent://operations-changed", () => void reloadOperations()),
      listen("main://library-reset", () => { thumbnails.clear(); clearProgressiveImages(); clearAttachmentPreviews(); setSettingsOpen(false); setState(null); setCurrent(null); setOutgoing(null); setFiles([]); draftText.current = ""; inputRef.current?.edit(""); void reloadState(); void reloadOperations(); }),
    ];
    return () => { stops.forEach(stop => void stop.then(fn => fn()).catch(() => {})); };
  }, [reloadOperations, reloadState]);

  useEffect(() => {
    setFiles([]); setDragging(false); dragDepth.current = 0;
  }, [current]);
  const pending = outgoing?.id === current && !thread.messages.some(m => m.id > outgoing.after && m.kind === "user") ? outgoing : null;
  useEffect(() => {
    if (!pending && outgoing) setOutgoing(null);
  }, [pending, outgoing]);
  useRevealWindow(!!state || !!loadError);
  useEffect(() => {
    // Outside the chat pane, reject file drops instead of navigating the WebView to a local file.
    const preventNavigation = (e: DragEvent) => { if (e.dataTransfer?.types.includes("Files")) e.preventDefault(); };
    window.addEventListener("dragover", preventNavigation);
    window.addEventListener("drop", preventNavigation);
    return () => { window.removeEventListener("dragover", preventNavigation); window.removeEventListener("drop", preventNavigation); };
  }, []);

  const running = !!current && !!state?.running.includes(current);
  const usage = useMemo(() => latestUsage(thread.messages), [thread.messages]);
  const contextWindow = state?.preferences.contextWindow || DEFAULT_CONTEXT_WINDOW;
  const channel = state?.channels.find(item => item.id === state.preferences.channelId) ?? state?.channels[0];
  const modelName = state && channel ? selectedAgentModel(state.preferences, channel.id) || channel.model.trim() : "";
  const openSettings = async () => {
    if (await reloadState()) setSettingsOpen(true);
  };
  const conversation = state?.conversations.find(item => item.id === current);

  const libraryId = state?.libraryId;
  const onSaved = useCallback((memory: AgentMemoryBook) => {
    setState(previous => previous && previous.libraryId === libraryId ? { ...previous, memory } : previous);
  }, [libraryId]);
  const approval = useMemo<MemoryApproval>(() => ({
    revision: state?.memory.revision ?? "",
    async decide(id, decision) {
      if (!current || !libraryId) return;
      try {
        const outcome = await decideAgentMemory(libraryId, current, id, decision);
        history.setMemoryStatus(id, outcome.status);
        onSaved(outcome.book);
      } catch (reason) { void reloadState(); throw reason; }
    },
  }), [current, libraryId, state?.memory.revision, history, onSaved, reloadState]);
  const review = async (id: string | null, message: string | null) => {
    if (!libraryId) return false;
    const target = await reviewAgentMemory(libraryId, id, message);
    if (!target) return false;
    if (message === null && currentRef.current === id) { setCurrent(target); setPage("chat"); }
    if (currentRef.current === target) historyRef.current.refresh();
    void reloadState();
    return true;
  };

  const send = (text: string, retry?: Outgoing) => {
    const attachments = retry?.files ?? files;
    const value = text.trim();
    if ((!value && !attachments.length) || sending || running || !thread.loaded || (pending && !retry)) return false;
    if (!modelName) { void openSettings(); notify("请先选择助手使用的模型", "error"); return false; }
    const draft: Outgoing = { id: current, text: value, files: attachments, after: thread.messages.at(-1)?.id ?? 0 };
    setSending(true);
    setOutgoing(draft);
    setFiles([]);
    void Promise.all(attachments.map(encodeAttachment)).then(encoded => agentSend(current, value, encoded))
      .then(id => {
        if (value && state?.memory.automatic) void review(id, value).catch(reason => {
          void reloadState();
          notify("记忆维护失败，当前对话不受影响。" + errorText(reason), "error");
        });
        if (currentRef.current !== current) return;
        if (id !== current) {
          setOutgoing({ ...draft, id });
          setCurrent(id);
        } else history.refresh();
      }).catch(error => {
        if (currentRef.current === current) setOutgoing({ ...draft, error: errorText(error) });
        else notify(errorText(error), "error");
      }).finally(() => { setSending(false); void reloadState(); });
    return true;
  };
  const remove = useCallback(async (id: string) => {
    try { await deleteAgentConversation(id); if (currentRef.current === id) setCurrent(null); await reloadState(); }
    catch (error) { notify(errorText(error), "error"); }
  }, [reloadState]);
  const rename = async () => {
    if (!renaming) return;
    try { await renameAgentConversation(renaming.id, renaming.title); setRenaming(null); await reloadState(); }
    catch (error) { notify(errorText(error), "error"); }
  };
  const newChat = useCallback(() => {
    setFiles([]); setOutgoing(null); setCurrent(null); setPage("chat"); draftText.current = ""; inputRef.current?.edit("");
  }, []);
  const toggleSidebar = useCallback(() => {
    const next = !collapsed;
    setCollapsed(next);
    try { localStorage.setItem(SIDEBAR_KEY, next ? "1" : "0"); } catch { /* Preference only. */ }
  }, [collapsed]);
  const select = useCallback((id: string) => { setCurrent(id); setPage("chat"); }, []);
  const showOperations = useCallback(() => { setPage("operations"); void reloadOperations(); }, [reloadOperations]);

  const empty = page === "chat" && !current && !pending && !loadError;
  const title = loadError ? "整理助手" : page === "operations" ? "操作记录" : conversation?.title || "新对话";
  return <Tooltip.Provider delayDuration={350}><ImageViewerProvider>
    <div className={`chat-view${collapsed ? " is-collapsed" : ""}`} onContextMenu={event => { if (!(event.target instanceof Element && event.target.closest("input, textarea, .msg, .ag-card"))) event.preventDefault(); }}>
      <AgentSidebar {...{ state, current, page, collapsed, newChat, toggleSidebar, showOperations, select, setRenaming, remove }} />

      <div className={`chat-main${empty ? " is-empty" : ""}`}
        onDragEnter={event => { if (page === "chat" && !loadError && !sending && event.dataTransfer.types.includes("Files")) { event.preventDefault(); dragDepth.current++; setDragging(true); } }}
        onDragLeave={() => { dragDepth.current = Math.max(0, dragDepth.current - 1); if (!dragDepth.current) setDragging(false); }}
        onDragOver={event => { if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); event.dataTransfer.dropEffect = page === "chat" && !sending && !loadError ? "copy" : "none"; } }}
        onDrop={event => { if (!event.dataTransfer.types.includes("Files")) return; event.preventDefault(); dragDepth.current = 0; setDragging(false); if (page === "chat" && !loadError) addFiles(event.dataTransfer.files); }}>
        {dragging && <div className="ag-drop-target"><Paperclip className="icon" />松开以添加附件</div>}
        <header className="chat-head" data-tauri-drag-region>
          {collapsed && <>
            <button type="button" className="icon-btn" data-tooltip="展开侧栏" aria-label="展开侧栏" onClick={toggleSidebar}><PanelLeft className="icon" /></button>
            <button type="button" className="icon-btn" data-tooltip="新对话" aria-label="新对话" onClick={newChat}><SquarePen className="icon" /></button>
          </>}
          <h1 className="chat-title" data-tauri-drag-region>{title}</h1>
          {state && <AgentMemory key={state.libraryId} libraryId={state.libraryId} book={state.memory}
            onSaved={onSaved} onTidy={() => review(current, null)} />}
          <WindowControls />
        </header>

        {loadError ? <div className="chat-fail"><h2>整理助手暂时不可用</h2><p>{loadError}</p><Button onClick={() => void reloadState()}>重试</Button></div>
          : page === "operations" ? <div className="chat-scroll"><div className="chat-thread is-list">
            <p className="chat-lede">保留最近 100 次修改。撤销时跳过后来改过的图片。</p>
            {operations.length === 0 ? <p className="ag-empty">还没有执行过修改。</p> : operations.map(operation => <OperationCard key={operation.id} operation={operation} onChanged={() => void reloadOperations()} />)}
          </div></div>
            : <>
              {empty ? <div className="chat-scroll-box"><div className="chat-scroll"><div className="chat-thread">
                <div className="chat-hero">
                  <span className="chat-hero-mark" aria-hidden="true"><Sparkles className="icon lg" /></span>
                  <h2>想怎么整理图片？</h2>
                </div>
              </div></div></div> : !thread.loaded && (!pending || thread.error) ? <div className="chat-scroll-box">
                {thread.error && <div className="chat-fail">{thread.error}<Button onClick={() => void history.older()}>重试</Button></div>}
              </div> : <AgentThread key={current ?? "draft"} {...{ approval, current, history, thread, running, operations, reloadOperations, pending }}
                retry={() => { if (pending) send(pending.text, pending); }}
                edit={() => { if (pending) { setFiles(pending.files); inputRef.current?.edit(pending.text); setOutgoing(null); } }} />}
              {thread.syncError && <div className="chat-sync-error" role="alert">
                读取新消息失败，已发送的内容无需重发。{thread.syncError}<Button onClick={history.refresh}>重新读取</Button>
              </div>}
              <AgentComposer ref={inputRef} draftText={draftText} {...{ current, running, files, setFiles, addFiles, modelName, usage, contextWindow, openSettings }}
                sending={sending || !thread.loaded} effort={state?.preferences.effort} submit={send} pending={!!pending} />
            </>}
      </div>

      {state && <AgentPreferencesDialog key={state.libraryId} state={state} open={settingsOpen} onClose={() => setSettingsOpen(false)}
        onSaved={preferences => {
          setState(current => current?.libraryId === state.libraryId ? { ...current, preferences } : current);
          void reloadState();
        }} />}
      <Modal open={!!renaming} onClose={() => setRenaming(null)} title="重命名对话" footer={<><Button onClick={() => setRenaming(null)}>取消</Button><Button variant="primary" onClick={() => void rename()}>保存</Button></>}>
        <input className="r-input ag-full" value={renaming?.title ?? ""} onChange={event => renaming && setRenaming({ ...renaming, title: event.target.value })} onKeyDown={event => { if (event.key === "Enter") void rename(); }} />
      </Modal>
      <Notices />
    </div>
  </ImageViewerProvider></Tooltip.Provider>;
}

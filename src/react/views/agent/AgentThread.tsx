import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { cjk } from "@streamdown/cjk";
import { ArrowDown, Check, ChevronDown, Copy, FileText, Images, X } from "lucide-react";
import { SentImage, sentAttachments, type SentAttachment } from "./AgentAttachments";
import { Streamdown, defaultRemarkPlugins, type StreamdownProps } from "streamdown";
import { GalleryLink, isGalleryLink, remarkGalleryImages } from "./AgentGalleryLinks";
import { applyAgentPreview, type AgentMemoryProposal, type AgentMessage, type AgentOperation, type AgentPreviewReport } from "../../../lib/api/agent";
import { notify } from "../../state/notices";
import { Button } from "../../ui/controls";
import { OperationCard, PreviewCard } from "./AgentCards";
import { ExportCard, type ExportDisplay } from "./AgentExport";
import { DeleteCard, ImportCard, type DeleteDisplay, type ImportDisplay } from "./AgentFileCards";
import { ThumbStrip, useImageViewer } from "./AgentMedia";
import { MemoryCard, type MemoryApproval } from "./AgentMemory";
import { ThoughtLine, type ThoughtStep } from "./ThoughtLine";
import { TOOL_LABELS, describeStepDisplay } from "./agent-format";
import type { AgentHistory } from "./useAgentHistory";

export type Outgoing = { id: string | null; after: number; text: string; files: File[]; error?: string };
type Live = ReturnType<AgentHistory["stream"]["get"]>;
type Page = ReturnType<AgentHistory["page"]["get"]>;

type StepItem = { type: "step"; id: number; at: number; doneAt: number | null; name: string; args: string; output: string | null; ok: boolean; display: Record<string, unknown> | null };
type ReasoningItem = { type: "reasoning"; id: number; at: number; text: string };
type Item =
  | { type: "memory"; id: number; at: number; card: AgentMemoryProposal }
  | { type: "user"; id: number; at: number; text: string; files: SentAttachment[] }
  | { type: "assistant"; id: number; at: number; text: string }
  | { type: "error"; id: number; at: number; text: string; stopped: boolean }
  | { type: "action"; id: number; at: number; action: string; title: string; operationId: number | null; exportId: string | null; result: string }
  | { type: "compaction"; id: number; at: number; summary: string; tokensBefore: number }
  | ReasoningItem
  | StepItem;
/** A run of reasoning and tool steps, shown as one thought line. */
type ThoughtBlock = { type: "thought"; key: string; entries: (ReasoningItem | StepItem)[]; startedAt: number | null; endedAt: number | null };
type Block = Exclude<Item, ReasoningItem> | ThoughtBlock;
const CARDS = new Set(["images", "preview", "operation", "export", "delete", "import"]);

function timestamp(value: string): number {
  const time = Date.parse(value.endsWith("Z") || value.includes("+") ? value : `${value}Z`);
  return Number.isNaN(time) ? 0 : time;
}

/** Readable text of the reasoning a model returned with a message, when the provider exposes it. */
function reasoningText(value: unknown): string {
  if (!Array.isArray(value)) return "";
  return value
    .flatMap(item => [...(Array.isArray(item?.summary) ? item.summary : []), ...(Array.isArray(item?.content) ? item.content : [])])
    .map(part => (typeof part?.text === "string" ? part.text.trim() : ""))
    .filter(Boolean)
    .join("\n\n");
}

/** User actions whose result belongs to a card (keyed by the card id). */
const CARD_ACTIONS = new Set(["export", "delete", "import"]);
function actionText(block: { action: string; title: string; result: string }): string {
  switch (block.action) {
    case "undo": return `你撤销了「${block.title}」`;
    case "export": return block.result.startsWith("导出失败") ? `导出「${block.title}」没有成功` : `你导出了「${block.title}」`;
    case "delete": case "import": return `${block.action === "delete" ? "删除" : "导入"}「${block.title}」：${block.result}`;
    default: return `你确认执行了「${block.title}」`;
  }
}

// A page append preserves message identities. Parse each stored row once and
// invalidate just the pending tool call when its result arrives.
const parsed = new WeakMap<AgentMessage, { result?: AgentMessage; items: Item[] }>();

function parseMessage(message: AgentMessage, result?: AgentMessage): Item[] {
  const cached = parsed.get(message);
  if (cached && cached.result === result) return cached.items;
  const items: Item[] = [];
  const content = message.content;
  const at = timestamp(message.createdAt);
  const reasoning = reasoningText(content.reasoning);
  if (reasoning) items.push({ type: "reasoning", id: message.id, at, text: reasoning });
  if (message.kind === "user") items.push({ type: "user", id: message.id, at, text: String(content.text ?? ""), files: sentAttachments(content.attachments) });
  else if (message.kind === "memory") items.push({ type: "memory", id: message.id, at, card: content as unknown as AgentMemoryProposal });
  else if (message.kind === "assistant") items.push({ type: "assistant", id: message.id, at, text: String(content.text ?? "") });
  else if (message.kind === "user_action") items.push({
    type: "action", id: message.id, at, action: String(content.action ?? ""), title: String(content.title ?? ""),
    operationId: typeof content.operationId === "number" ? content.operationId : null,
    exportId: typeof content.exportId === "string" ? content.exportId : typeof content.cardId === "string" ? content.cardId : null, result: String(content.result ?? ""),
  });
  else if (message.kind === "error") items.push({ type: "error", id: message.id, at, text: String(content.message ?? ""), stopped: content.stopped === true });
  else if (message.kind === "compaction") items.push({ type: "compaction", id: message.id, at, summary: String(content.summary ?? ""), tokensBefore: Number(content.tokensBefore) || 0 });
  else if (message.kind === "tool_call") {
    const data = result?.content;
    items.push({
      type: "step", id: message.id, at, name: String(content.name ?? ""), args: String(content.arguments ?? ""),
      doneAt: result ? timestamp(result.createdAt) : null, output: data ? String(data.output ?? "") : null,
      ok: data?.ok !== false, display: (data?.display as Record<string, unknown>) ?? null,
    });
  }
  parsed.set(message, { result, items });
  return items;
}

function toItems(messages: AgentMessage[]): Item[] {
  const results = new Map<string, AgentMessage>();
  const items: Item[] = [];
  for (const message of messages) {
    if (message.kind === "tool_result") results.set(String(message.content.callId), message);
  }
  for (const message of messages) {
    const result = message.kind === "tool_call" ? results.get(String(message.content.callId)) : undefined;
    items.push(...parseMessage(message, result));
  }
  return items;
}

/** Groups items for display; `thinking` adds (or keeps open) a trailing thought block for the work in progress. */
function toBlocks(items: Item[], thinking: boolean): Block[] {
  const blocks: Block[] = [];
  let anchor = "start";
  let clock: number | null = null;
  const thought = () => {
    const last = blocks[blocks.length - 1];
    if (last?.type === "thought") return last;
    const block: ThoughtBlock = { type: "thought", key: `thought-${anchor}`, entries: [], startedAt: clock, endedAt: null };
    blocks.push(block);
    return block;
  };
  for (const item of items) {
    const end = (item.type === "step" ? item.doneAt : null) ?? item.at;
    if (item.type === "reasoning" || item.type === "step") {
      const block = thought();
      block.entries.push(item);
      block.endedAt = end || null;
    } else {
      blocks.push(item);
      anchor = `${item.type}-${item.id}`;
    }
    clock = end || clock;
  }
  if (thinking) thought();
  return blocks;
}

function pretty(text: string): string {
  try { return JSON.stringify(JSON.parse(text), null, 2); } catch { return text; }
}

const MARKDOWN_PLUGINS: StreamdownProps["plugins"] = { cjk };
const GALLERY_PLUGINS = [...Object.values(defaultRemarkPlugins), remarkGalleryImages];
// Local gallery references open the in-window viewer; ordinary links still don't navigate.
const MARKDOWN_COMPONENTS: StreamdownProps["components"] = {
  a: ({ children, href, title }) => typeof href === "string" && isGalleryLink(href)
    ? <GalleryLink href={href} title={title} />
    : <span className="md-link" data-tooltip={href}>{children}</span>,
};

const Markdown = memo(function Markdown({ text, streaming = false, className = "" }: { text: string; streaming?: boolean; className?: string }) {
  return <Streamdown className={`md${streaming ? " streaming" : ""}${className && ` ${className}`}`} plugins={MARKDOWN_PLUGINS} remarkPlugins={GALLERY_PLUGINS} components={MARKDOWN_COMPONENTS} controls={false} isAnimating={streaming}>{text}</Streamdown>;
});

function numbers(value: unknown): number[] {
  return Array.isArray(value) ? value.filter((id): id is number => typeof id === "number") : [];
}

/** Images whose text a step read (find_rows), inside the folded steps. */
function StepImages({ item }: { item: StepItem }) {
  const view = useImageViewer();
  const ids = item.display?.kind === "rows" ? numbers(item.display.rowIds) : [];
  if (!ids.length) return null;
  return <ThumbStrip ids={ids} max={12} size={48} onOpen={index => view({ title: `助手读取了这 ${ids.length} 张图的信息`, ids, index })} />;
}

/** Images the model actually looked at; stays in the thread even when the steps fold away. */
function ViewedImages({ item }: { item: StepItem }) {
  const view = useImageViewer();
  const [open, setOpen] = useState(true);
  const ids = numbers(item.display?.rowIds);
  const missing = numbers(item.display?.missing).length;
  if (!ids.length) return null;
  return <div className="msg msg-viewed">
    <button type="button" className="msg-viewed__head" aria-expanded={open} onClick={() => setOpen(!open)}>
      <Images className="icon sm" aria-hidden="true" />
      <span>已查看 {ids.length} 张图片{missing ? `（${missing} 张读取不到）` : ""}</span>
      <ChevronDown className="icon sm msg-viewed__chevron" aria-hidden="true" />
    </button>
    {open && <ThumbStrip ids={ids} max={16} size={72} onOpen={index => view({ title: `助手看了这 ${ids.length} 张图`, ids, index })} />}
  </div>;
}

function stepSummary(item: StepItem, interrupted: boolean, failure: string): string {
  const display = item.display;
  if (display?.kind === "selection") return `已选中 ${display.count} 张`;
  if (display?.kind === "images") {
    const count = numbers(display.rowIds).length;
    const missing = numbers(display.missing).length;
    return `${count} 张${count > 2 ? "（拼成一张总览图）" : ""}${missing ? `，${missing} 张读取不到` : ""}`;
  }
  if (display?.kind === "rows") {
    const count = numbers(display.rowIds).length;
    const total = typeof display.total === "number" ? display.total : count;
    return total > count ? `${count} 张（范围内共 ${total} 张）` : `${count} 张`;
  }
  if (display?.kind === "tools" || display?.kind === "control") return describeStepDisplay(display);
  if (display?.kind === "sql" && typeof display.totalRows === "number") return `查到 ${display.totalRows} 行`;
  if (interrupted) return "被中断，没有执行";
  return !item.ok && !failure ? "没有成功" : "";
}

/** One tool call inside a thought line; the raw arguments and result open on click. */
const StepRow = memo(function StepRow({ item, interrupted }: { item: StepItem; interrupted: boolean }) {
  const [open, setOpen] = useState(false);
  const kind = item.display?.kind;
  const failure = kind === "error" ? String(item.display?.message ?? "") : "";
  const summary = stepSummary(item, interrupted, failure);
  return <>
    <button type="button" className="thought-step" aria-expanded={open} data-tooltip={open ? "收起详情" : "查看详情"} onClick={() => setOpen(!open)}>
      <span>{TOOL_LABELS[item.name] ?? item.name}</span>
      {summary && <span className="thought-step__summary">{summary}</span>}
    </button>
    <StepImages item={item} />
    {failure && <p className="thought-step__error">{failure}</p>}
    {open && <div className="thought-step__detail">
      <span>参数</span><pre>{pretty(item.args)}</pre>
      {item.output !== null && <><span>结果</span><pre>{pretty(item.output)}</pre></>}
    </div>}
  </>;
});

function CopyAction({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1500); }
    catch { notify("复制失败", "error"); }
  };
  return <button type="button" className="msg-action" data-tooltip={copied ? "已复制" : "复制"} aria-label={copied ? "已复制" : "复制"} onClick={() => void copy()}>{copied ? <Check className="icon" /> : <Copy className="icon" />}</button>;
}


type Render = (block: Block, last: boolean, live?: Live) => ReactNode;

const MessageRow = memo(function MessageRow({ block, last, render, live }: {
  block: Block; last: boolean; render: Render; live?: Live;
}) {
  return render(block, last, live);
}, (a, b) => {
  if (a.block !== b.block) return false;
  // Plain saved text has no dependency on streaming, actions or card state.
  if (a.block.type === "assistant" || a.block.type === "user" || a.block.type === "action" || a.block.type === "compaction") return true;
  return a.render === b.render && a.last === b.last && a.live === b.live;
});

export function AgentThread({ approval, current, history, thread, running, operations, reloadOperations, pending, retry, edit }: {
  approval: MemoryApproval; current: string | null; history: AgentHistory; thread: Page; running: boolean;
  operations: AgentOperation[]; reloadOperations(): Promise<void>;
  pending: Outgoing | null; retry(): void; edit(): void;
}) {
  const { messages } = thread;
  const live = useSyncExternalStore(history.stream.subscribe, history.stream.get);
  const items = useMemo(() => toItems(messages), [messages]);
  const thinking = running && !live.text && !pending;

  const appliedByPreview = useMemo(() => {
    const map = new Map<string, AgentOperation>();
    for (const operation of operations) if (operation.report?.previewId) map.set(operation.report.previewId, operation);
    return map;
  }, [operations]);
  const operationById = useMemo(() => new Map(operations.map(operation => [operation.id, operation])), [operations]);
  /** Latest recorded outcome of each export card in this conversation. */
  const exportResults = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of items) if (item.type === "action" && CARD_ACTIONS.has(item.action) && item.exportId) map.set(item.exportId, item.result);
    return map;
  }, [items]);
  /** Previews already on screen in this conversation; their operations update those cards instead of adding new ones. */
  const shownPreviews = useMemo(() => new Set(items.flatMap(item => item.type === "step" && item.display?.kind === "preview" ? [String((item.display.report as AgentPreviewReport).previewId)] : [])), [items]);
  // Measure each card on its own, even in a single turn with hundreds of tool calls.
  const { blocks, activeThought } = useMemo(() => {
    const groups = toBlocks(items, thinking);
    const blocks: Block[] = [];
    for (const group of groups) {
      blocks.push(group);
      if (group.type !== "thought") continue;
      for (const entry of group.entries) {
        if (entry.type !== "step" || !CARDS.has(String(entry.display?.kind))) continue;
        if (entry.display?.kind === "operation") {
          const previewId = (entry.display.operation as AgentOperation).report?.previewId;
          if (previewId && shownPreviews.has(previewId)) continue;
        }
        blocks.push(entry);
      }
    }
    return { blocks, activeThought: groups.at(-1) };
  }, [items, thinking, shownPreviews]);

  const render = useMemo<Render>(() => {
    const onCardChanged = () => { void reloadOperations(); history.refresh(); };
    const renderThought = (block: ThoughtBlock, last: boolean, live?: Live) => {
      const working = last && thinking;
      const steps: ThoughtStep[] = block.entries.map(entry => {
        if (entry.type === "reasoning") return { key: `reasoning-${entry.id}`, state: "note", content: <Markdown className="thought-note" text={entry.text} /> };
        const pending = entry.output === null;
        return { key: `step-${entry.id}`, state: pending ? (running ? "active" : "failed") : entry.ok ? "done" : "failed", content: <StepRow item={entry} interrupted={pending && !running} /> };
      });
      if (last && running && live?.reasoning) steps.push({ key: "live", state: working ? "active" : "note", content: <Markdown className="thought-note" text={live.reasoning} /> });
      if (last && running && live?.retry) steps.push({ key: "retry", state: "active", content: <p className="thought-retry">{live.retry}</p> });
      if (!working && !steps.length) return null;
      const calls = block.entries.filter((entry): entry is StepItem => entry.type === "step");
      const doneLabel = calls.some(step => step.output === null) ? "已中断" : calls.length ? `已完成 ${calls.length} 步` : "已思考";
      return <div className="msg msg-thought"><ThoughtLine working={working} startedAt={block.startedAt} endedAt={block.endedAt} steps={steps} doneLabel={doneLabel} /></div>;
    };
    const renderCard = (step: StepItem) => {
      const display = step.display;
      if (display?.kind === "images") return <ViewedImages key={step.id} item={step} />;
      if (display?.kind === "preview") {
        const report = display.report as AgentPreviewReport;
        const conversationId = current;
        const onApply = conversationId && !running ? async () => {
          await applyAgentPreview(conversationId, report.previewId);
          await reloadOperations();
          history.refresh();
        } : undefined;
        return <div key={step.id} className="msg msg-card"><PreviewCard report={report} applied={appliedByPreview.get(report.previewId)} onApply={onApply} onChanged={onCardChanged} /></div>;
      }
      if (display?.kind === "operation") {
        const stored = display.operation as AgentOperation;
        return <div key={step.id} className="msg msg-card"><OperationCard operation={operationById.get(stored.id) ?? stored} onChanged={onCardChanged} /></div>;
      }
      if (display?.kind === "export") {
        const card = display as unknown as ExportDisplay;
        return <div key={step.id} className="msg msg-card"><ExportCard display={card} conversationId={current} exported={exportResults.get(card.exportId) ?? null} busy={running} /></div>;
      }
      if (display?.kind === "delete") {
        const card = display as unknown as DeleteDisplay;
        return <div key={step.id} className="msg msg-card"><DeleteCard display={card} conversationId={current} result={exportResults.get(card.cardId) ?? null} busy={running} /></div>;
      }
      if (display?.kind === "import") {
        const card = display as unknown as ImportDisplay;
        return <div key={step.id} className="msg msg-card"><ImportCard display={card} conversationId={current} result={exportResults.get(card.cardId) ?? null} busy={running} /></div>;
      }
      return null;
    };
    const renderBlock: Render = (block, last, live) => {
      switch (block.type) {
        case "user": return <div key={block.id} className="msg msg-user">
          {block.files.length > 0 && <div className="ag-file-list">{block.files.map((file, i) => file.image && current
            ? <SentImage key={i} conversationId={current} messageId={block.id} number={i + 1} name={file.name} />
            : <span className="ag-file-chip" key={i} data-tooltip={file.name}><FileText className="icon sm" /><span>{file.name}</span></span>)}</div>}
          {block.text && <p className="msg-bubble">{block.text}</p>}
        </div>;
        case "assistant": return <div key={block.id} className="msg msg-assistant">
          <Markdown text={block.text} />
          <div className="msg-actions"><CopyAction text={block.text} /></div>
        </div>;
        case "action": return <p key={block.id} className="msg msg-user-action"><Check className="icon sm" aria-hidden="true" /><span>{actionText(block)}</span>{block.operationId !== null && <span className="ag-time">#{block.operationId}</span>}</p>;
        case "error": return block.stopped
          ? <p key={block.id} className="msg msg-notice">{block.text}</p>
          : <div key={block.id} className="msg msg-error" role="alert">
            {block.text}
            {current && <button type="button" className="msg-error__close" data-tooltip="关闭这条报错" aria-label="关闭这条报错" onClick={() => void history.dismiss(block.id)}><X className="icon sm" aria-hidden="true" /></button>}
          </div>;
        case "memory": return <div className="msg msg-card"><MemoryCard card={block.card} id={block.id} approval={approval} /></div>;
        case "step": return renderCard(block);
        case "thought": return renderThought(block, last, live);
        case "compaction": return <details key={block.id} className="msg msg-compaction">
          <summary><span>较早的对话已整理成摘要{block.tokensBefore > 0 && `（压缩前约 ${Math.round(block.tokensBefore / 1000)}k tokens）`}</span></summary>
          <Markdown className="msg-compaction__body" text={block.summary} />
        </details>;
      }
    };

    return renderBlock;
  }, [approval, current, history, running, thinking, reloadOperations, appliedByPreview, operationById, exportResults]);

  const scroller = useRef<HTMLDivElement>(null);
  const tail = pending ? "pending" : live.text ? "stream" : null;
  const count = blocks.length + (tail ? 1 : 0);
  const key = useCallback((index: number) => {
    const block = blocks[index];
    if (!block) return tail ?? "end";
    return block.type === "thought" ? block.key : block.id;
  }, [blocks, tail]);
  const virtual = useVirtualizer({
    count, getScrollElement: () => scroller.current, getItemKey: key,
    estimateSize: i => blocks[i]?.type === "assistant" ? 150 : 78,
    overscan: 5, paddingStart: thread.more ? 44 : 12,
    anchorTo: "end", followOnAppend: true, scrollEndThreshold: 40,
  });
  const first = virtual.range?.startIndex;
  const pinned = virtual.isAtEnd();
  const sending = !!pending && !pending.error;
  useLayoutEffect(() => {
    virtual.scrollToEnd();
  }, [virtual, sending]);
  useEffect(() => {
    if (!thread.more || thread.loading || thread.error || first === undefined || first >= 4) return;
    // The initial measurement briefly reports the top before scrollToEnd settles.
    const frame = requestAnimationFrame(() => {
      const el = scroller.current;
      if (el && el.scrollTop < 220 && el.scrollHeight > el.clientHeight) void history.older();
    });
    return () => cancelAnimationFrame(frame);
  }, [first, history, thread.more, thread.loading, thread.error, messages]);

  return <div className="chat-scroll-box">
    <div className="chat-scroll chat-history" ref={scroller} role="log">
      <div className="chat-thread is-virtual" style={{ height: virtual.getTotalSize() }}>
        {thread.more && <button className="chat-older" disabled={thread.loading} onClick={() => void history.older()}>
          {thread.error ? "加载失败，点击重试" : thread.loading ? "正在加载…" : "加载更早的消息"}
        </button>}
        {virtual.getVirtualItems().map(row => {
          const block = blocks[row.index];
          const last = block === activeThought;
          return <div key={row.key} className="chat-row" ref={virtual.measureElement} data-index={row.index}
            style={{ top: row.start }}>
            {block ? <MessageRow block={block} render={render} last={last} live={last && block.type === "thought" && (live.reasoning || live.retry) ? live : undefined} />
              : pending ? <div className="msg msg-user">
                {pending.files.map((file, i) => <span className="ag-file-chip" key={i}><FileText className="icon sm" /><span>{file.name}</span></span>)}
                {pending.text && <p className="msg-bubble">{pending.text}</p>}
                {pending.error ? <div className="msg-error" role="alert">{pending.error}
                  <Button onClick={edit}>重新编辑</Button><Button onClick={retry}>重试发送</Button>
                </div> : <small className="ag-time">发送中…</small>}
              </div> : <div className="msg msg-assistant"><Markdown text={live.text} streaming /></div>}
          </div>;
        })}
      </div>
    </div>
    {!pinned && <button type="button" className="chat-jump" aria-label="回到最新消息" data-tooltip="回到最新消息" onClick={() => virtual.scrollToEnd()}><ArrowDown className="icon" /></button>}
  </div>;
}

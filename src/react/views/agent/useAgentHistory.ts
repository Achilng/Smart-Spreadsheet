import { useEffect, useMemo, useSyncExternalStore } from "react";
import { agentMessages, dismissAgentError, type AgentEvent, type AgentMessage } from "../../../lib/api/agent";
import { errorText } from "../../../lib/utils/format";
import { notify } from "../../state/notices";

const PAGE = 80;
const EMPTY = { text: "", reasoning: "", retry: "" };
const initial = { messages: [] as AgentMessage[], loaded: false, more: false, loading: false, error: "", syncError: "" };

function retryText(event: AgentEvent) {
  if (event.reason === "compact") return "对话快到上下文上限了，正在把较早的内容整理成摘要…";
  return event.reason === "too-long"
    ? "对话超出了模型能接收的长度，正在把较早的内容整理成摘要后重新发送…"
    : `连接模型站点出错，正在自动重试（第 ${event.attempt ?? 1} 次）…${event.message ? "\n" + event.message : ""}`;
}

function signal<T>(value: T) {
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(next: T) {
      if (value === next) return;
      value = next;
      listeners.forEach(fn => fn());
    },
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
  };
}

/** One store per open conversation. Old IPC results cannot update a different thread. */
function createHistory(id: string | null) {
  const page = signal({ ...initial, loaded: !id });
  const stream = signal(EMPTY);
  let live = EMPTY;
  let savedAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active = false;
  let cursor = 0;
  let reading = false;
  let requested = false;
  let fetchTimer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    savedAt = 0;
    stream.set(live);
  };

  function confirm(lastId: number) {
    cursor = lastId;
    if (savedAt && cursor >= savedAt) {
      savedAt = 0;
      stream.set(EMPTY);
    }
  }

  // Fetch one extra record so a full page does not imply another page.
  // Never start a page at the result of a tool call on the preceding page.
  async function older() {
    const current = page.get();
    if (!active || !id || current.loading || (current.loaded && !current.more)) return;
    page.set({ ...current, loading: true, error: "" });
    try {
      const rows = await agentMessages(id, { before: current.messages[0]?.id, limit: PAGE + 1 });
      if (!active) return;
      const more = rows.length > PAGE;
      if (more && rows[1].kind !== "tool_result") rows.shift();
      if (!current.loaded) confirm(rows.at(-1)?.id ?? 0);
      const latest = page.get();
      page.set({ ...latest, messages: [...rows, ...latest.messages], loaded: true, loading: false, more });
      if (requested) refresh();
    } catch (error) {
      if (active) page.set({ ...page.get(), loading: false, error: errorText(error) });
    }
  }

  async function readNew() {
    fetchTimer = undefined;
    if (!id || !active || reading || !page.get().loaded) return;
    reading = true;
    try {
      while (requested && active) {
        requested = false;
        const rows = await agentMessages(id, { after: cursor, limit: PAGE });
        if (!active) break;
        if (!rows.length) {
          if (page.get().syncError) page.set({ ...page.get(), syncError: "" });
          continue;
        }
        confirm(rows[rows.length - 1].id);
        const latest = page.get();
        page.set({ ...latest, syncError: "", messages: latest.messages.concat(rows) });
        if (rows.length === PAGE) requested = true;
      }
    } catch (error) {
      if (active) page.set({ ...page.get(), syncError: errorText(error) });
    } finally { reading = false; }
  }

  // Coalesce the send acknowledgement, message events and run-end notification.
  function refresh() {
    if (!active || !id) return;
    requested = true;
    if (!reading && page.get().loaded && !fetchTimer) fetchTimer = setTimeout(readNew, 16);
  }

  function event(e: AgentEvent) {
    if (!active || e.conversationId !== id) return;
    switch (e.kind) {
      case "text-delta": case "reasoning-delta": {
        const field = e.kind === "text-delta" ? "text" : "reasoning";
        live = { ...live, retry: "", [field]: live[field] + (e.delta ?? "") };
        timer ??= setTimeout(flush, 40);
        break;
      }
      case "retry": live = { ...EMPTY, retry: retryText(e) }; flush(); break;
      case "messages-changed":
        if (e.messageKind === "assistant" || e.messageKind === "tool_call" || e.messageKind === "compaction" || e.messageKind === "error") {
          // A new response can start before IPC returns. Keep the final frame on
          // screen until the saved row is present, without slicing the next reply.
          const final = live;
          live = EMPTY;
          clearTimeout(timer);
          timer = undefined;
          if (final !== EMPTY) {
            savedAt = e.messageId && e.messageId > cursor ? e.messageId : 0;
            stream.set(savedAt ? final : EMPTY);
          }
        }
        if (!e.messageId || e.messageId > cursor) refresh();
        break;
      case "run-end":
        live = EMPTY;
        if (!savedAt) flush();
        refresh();
        break;
    }
  }
  function setMemoryStatus(id: number, status: string) {
    const latest = page.get();
    page.set({ ...latest, messages: latest.messages.map(m => m.id === id && m.kind === "memory"
      ? { ...m, content: { ...m.content, status } } : m) });
  }
  async function dismiss(messageId: number) {
    if (!id) return;
    try {
      await dismissAgentError(id, messageId);
      const latest = page.get();
      page.set({ ...latest, messages: latest.messages.filter(m => m.id !== messageId) });
    } catch (error) { notify(errorText(error), "error"); }
  }
  function mount() {
    active = true;
    void older();
    return () => {
      active = false;
      clearTimeout(timer);
      clearTimeout(fetchTimer);
    };
  }
  return { page, stream, older, refresh, event, dismiss, setMemoryStatus, mount };
}

export type AgentHistory = ReturnType<typeof createHistory>;

export function useAgentHistory(id: string | null) {
  const history = useMemo(() => createHistory(id), [id]);
  useEffect(history.mount, [history]);
  const page = useSyncExternalStore(history.page.subscribe, history.page.get);
  return { history, page };
}

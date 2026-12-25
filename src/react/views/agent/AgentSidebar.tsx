import { memo, useRef } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { History, MoreHorizontal, PanelLeft, SquarePen } from "lucide-react";
import type { AgentState } from "../../../lib/api/agent";
import { Menu } from "../../ui/controls";
import { formatTime } from "./agent-format";

export const AgentSidebar = memo(function AgentSidebar({ state, current, page, collapsed, newChat, toggleSidebar, showOperations, select, setRenaming, remove }: {
  state: AgentState | null; current: string | null; page: string; collapsed: boolean;
  newChat(): void; toggleSidebar(): void; showOperations(): void; select(id: string): void;
  setRenaming(value: { id: string; title: string }): void; remove(id: string): void;
}) {
  const list = useRef<HTMLElement>(null);
  const rows = state?.conversations ?? [];
  const virtual = useVirtualizer({
    count: rows.length, getScrollElement: () => list.current, estimateSize: () => 39, overscan: 5,
  });
  return <aside className="chat-side" aria-label="历史对话" inert={collapsed}>
    <div className="chat-side-head" data-tauri-drag-region>
      <button type="button" className="chat-new-btn" onClick={newChat}><SquarePen className="icon" /><span>新对话</span></button>
      <button type="button" className="icon-btn" data-tooltip="收起侧栏" aria-label="收起侧栏" onClick={toggleSidebar}><PanelLeft className="icon" /></button>
    </div>
    <div className="chat-side-nav">
      <button type="button" className={`chat-item${page === "operations" ? " active" : ""}`} onClick={showOperations}><History className="icon" /><span className="chat-item-title">操作记录</span></button>
    </div>
    <p className="chat-side-label" data-tauri-drag-region>最近对话</p>
    <nav ref={list} className="chat-list" aria-label="对话列表">
      <div style={{ position: "relative", flex: "none", height: virtual.getTotalSize() }}>
        {virtual.getVirtualItems().map(row => {
          const item = rows[row.index];
          return <div key={item.id} style={{ position: "absolute", top: row.start, height: 38 }} className={`chat-item has-menu${page === "chat" && current === item.id ? " active" : ""}`}>
            <button type="button" className="chat-item-main" data-tooltip={`${item.title}\n${formatTime(item.updatedAt)}`} aria-current={page === "chat" && current === item.id ? "page" : undefined} onClick={() => select(item.id)}>
              <span className="chat-item-title">{item.title}</span>
              {state?.running.includes(item.id) && <span className="chat-item-busy" role="img" aria-label="正在处理" />}
            </button>
            <Menu label="更多" trigger={<button type="button" className="chat-item-more" aria-label="更多操作"><MoreHorizontal className="icon" /></button>} items={[
              { label: "重命名", action: () => setRenaming({ id: item.id, title: item.title }) },
              { label: "删除对话", hint: "不会撤销已做的修改", action: () => void remove(item.id) },
            ]} />
          </div>;
        })}
      </div>
      {state && state.conversations.length === 0 && <p className="chat-side-empty">还没有对话</p>}
    </nav>
  </aside>;
});

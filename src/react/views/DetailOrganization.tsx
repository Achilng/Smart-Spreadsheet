import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { tagColorFor } from "../../lib/utils/tag-colors";
import { Popover } from "radix-ui";
import { ChevronDown, Folder, Plus, StickyNote, X } from "lucide-react";
import { create } from "zustand";
import { editSelectionTags, type RowRecord } from "../../lib/api";
import { useLibrary } from "../state/library";
import { runTask, useTasks } from "../state/tasks";
import { recordTagChange, refreshTagChanges } from "../state/history";
import { assignToGroup, loadGroups, useGroups } from "../state/groups";
import { errorText } from "../../lib/utils/format";
import { notify } from "../state/notices";
import { Button, Input } from "../ui/controls";
import { FieldEditor } from "../ui/FieldEditor";

const foldKey = "smart-spreadsheet.detail-folds";
const readFolds = (): Record<string, boolean> => {
  try { const value = JSON.parse(localStorage.getItem(foldKey) || "{}"); return value && typeof value === "object" ? value : {}; } catch { return {}; }
};
const useFolds = create<Record<string, boolean>>(readFolds);
export const useDetailFoldOpen = (name: string) => useFolds(state => Boolean(state[name]));
function toggleFold(name: string) {
  const next = { ...useFolds.getState(), [name]: !useFolds.getState()[name] };
  useFolds.setState(next);
  try { localStorage.setItem(foldKey, JSON.stringify(next)); } catch { /* Current session still remembers the choice. */ }
}
export function DetailFold({ name, label, summary, children }: { name: string; label: string; summary?: string | null; children: ReactNode }) {
  const open = useDetailFoldOpen(name);
  const id = useId();
  return <div className="rd-fold" data-name={name}>
    <button type="button" className="rd-fold-toggle" aria-expanded={open} aria-controls={id} onClick={() => toggleFold(name)}>
      <strong>{label}</strong><span>{!open && summary}</span><ChevronDown size={14} />
    </button>
    <div id={id} hidden={!open} className="rd-fold-body">{children}</div>
  </div>;
}

export function DetailOrganization({ row }: { row: RowRecord }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const groups = useGroups(state => state.list);
  const loading = useGroups(state => state.loading);
  const loadError = useGroups(state => state.error);
  const busy = useTasks(state => state.busy);
  const noteOpen = useDetailFoldOpen("note");
  const noteEditor = useRef<{ begin: () => void }>(null);
  const groupName = row.groupName || "未分组";
  const id = useId();
  const assign = async (group: typeof groups[number] | null) => {
    if (busy) return;
    setError(null);
    try { await runTask("设置分组", () => assignToGroup({ kind: "explicit", rowIds: [row.id] }, group)); setOpen(false); }
    catch (failure) { setError(errorText(failure)); }
  };
  return <><div className="rd-organize">
    <Popover.Root open={open} onOpenChange={next => { setOpen(next); if (next) { setQuery(""); void loadGroups(); } }}>
      <Popover.Trigger asChild><Button size="sm" variant="ghost" className="rd-group-trigger" aria-label={`分组：${groupName}`} data-tooltip={groupName}>
        <Folder size={15} /><span>{groupName}</span><ChevronDown size={12} />
      </Button></Popover.Trigger>
      <Popover.Portal><Popover.Content className="rd-picker" align="start" sideOffset={6} collisionPadding={12} aria-label="选择分组">
        <Input aria-label="搜索分组" placeholder="搜索分组…" value={query} onChange={event => setQuery(event.target.value)} />
        <div className="rd-picker-list"><button type="button" disabled={busy} onClick={() => void assign(null)}>未分组{!row.groupId && " · 当前"}</button>{groups.filter(group => group.name.toLocaleLowerCase().includes(query.toLocaleLowerCase())).map(group => <button type="button" key={group.id} disabled={busy} onClick={() => void assign(group)}>{group.name}{row.groupId === group.id && " · 当前"}</button>)}</div>
        {loading && <p className="r-muted">正在加载…</p>}{loadError && <p role="alert">{loadError}<Button size="sm" onClick={() => void loadGroups()}>重试</Button></p>}{error && <p role="alert">{error}</p>}
      </Popover.Content></Popover.Portal>
    </Popover.Root>
    <Button variant="ghost" size="sm" data-tooltip={!noteOpen && row.note ? row.note : undefined} aria-expanded={noteOpen} aria-controls={id}
      onClick={() => {
        toggleFold("note");
        if (!noteOpen && !row.note && !busy) noteEditor.current?.begin();
      }}>
      <StickyNote size={15} />{noteOpen ? "收起备注" : row.note ? "备注" : "添加备注"}
    </Button>
  </div><div id={id} hidden={!noteOpen} className="rd-note"><FieldEditor ref={noteEditor} row={row} label="备注" field="note" /></div></>;
}

export function DetailTags({ row }: { row: RowRecord }) {
  const tags = useLibrary(state => state.tags);
  const busy = useTasks(state => state.busy);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [visible, setVisible] = useState(0);
  const measure = useRef<HTMLDivElement>(null);
  const rail = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const saving = useRef(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useLayoutEffect(() => {
    const resize = () => {
      if (!measure.current || !rail.current) return;
      const gap = parseFloat(getComputedStyle(rail.current).columnGap);
      const widths = Array.from(measure.current.children, child => child.getBoundingClientRect().width + gap);
      const overflowWidth = widths.pop() ?? 0;
      const addWidth = rail.current.querySelector(".rd-tag-add")?.getBoundingClientRect().width ?? 0;
      const available = rail.current.getBoundingClientRect().width - addWidth;
      let used = widths.reduce((sum, width) => sum + width, 0);
      if (used > available) {
        used += overflowWidth;
        while (widths.length && used > available) used -= widths.pop()!;
      }
      setVisible(widths.length);
    };
    const observer = new ResizeObserver(resize);
    if (rail.current) observer.observe(rail.current);
    resize(); return () => observer.disconnect();
  }, [row.tags]);
  const save = async (next: string[]) => {
    if (busy || saving.current) return;
    saving.current = true; setError(null);
    try {
      await runTask("保存标签", async () => {
        const result = await editSelectionTags({ kind: "explicit", rowIds: [row.id] }, next.filter(tag => !row.tags.includes(tag)), row.tags.filter(tag => !next.includes(tag)));
        try { recordTagChange(result.changes, "编辑标签"); } catch (failure) { notify(`标签已保存，但撤销记录失败：${errorText(failure)}`, "error"); }
        await refreshTagChanges(result.changes);
      });
      if (alive.current) { setQuery(""); requestAnimationFrame(() => input.current?.focus()); }
    } catch (failure) { if (alive.current) setError(errorText(failure)); }
    finally { saving.current = false; }
  };
  const add = (name: string) => { const value = name.trim(); if (value && !row.tags.includes(value)) void save([...row.tags, value]); };
  const suggestions = tags.filter(tag => !row.tags.includes(tag.name) && tag.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const tagStyle = (tag: string) => ({ "--tag-color": tagColorFor(tag, tags).background } as CSSProperties);
  return <div className="rd-tagbar">
    <Popover.Root open={open} onOpenChange={setOpen}>
      <div className="rd-tag-rail" ref={rail}>
        {row.tags.slice(0, visible).map(tag => <button type="button" className="rd-tag-token" data-colored key={tag}
          style={tagStyle(tag)} data-tooltip={open ? undefined : tag} aria-label={`编辑标签：${tag}`} onClick={() => setOpen(true)}>{tag}</button>)}
        {visible < row.tags.length && <button className="rd-tag-token" type="button" aria-label={`查看全部 ${row.tags.length} 个标签`} onClick={() => setOpen(true)}>+{row.tags.length - visible}</button>}
        <Popover.Trigger asChild>
          <Button size="sm" variant="ghost" className="rd-tag-add" aria-label="添加标签" data-tooltip={open ? undefined : "添加标签"}>
            <Plus size={15} />{!row.tags.length && "添加标签"}
          </Button>
        </Popover.Trigger>
      </div>
      <div ref={measure} className="rd-tag-measure" aria-hidden="true">
        {row.tags.map(tag => <span className="rd-tag-token" key={tag}>{tag}</span>)}
        <span className="rd-tag-token">+{row.tags.length}</span>
      </div>
      <Popover.Portal><Popover.Content className="rd-picker" align="end" sideOffset={6} collisionPadding={12} aria-label="编辑图片标签" onOpenAutoFocus={event => { event.preventDefault(); input.current?.focus(); }}>
        <input ref={input} className="r-input" aria-label="搜索或新建标签" placeholder="搜索或新建标签…" value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); add(query); } }} />
        {row.tags.length > 0 && <><p className="rd-picker-label">已添加</p><div className="rd-picker-tags">{row.tags.map(tag => <button type="button" key={tag} disabled={busy} onClick={() => void save(row.tags.filter(value => value !== tag))} aria-label={`移除标签 ${tag}`}>{tag}<X size={12} /></button>)}</div></>}
        <p className="rd-picker-label">{query ? "搜索结果" : "可用标签"}</p>
        <div className="rd-picker-list">{suggestions.map(tag => <button key={tag.name} type="button" disabled={busy} onClick={() => add(tag.name)}><span>{tag.name}</span><Plus size={13} /></button>)}{query.trim() && !tags.some(tag => tag.name.toLocaleLowerCase() === query.trim().toLocaleLowerCase()) && <button type="button" disabled={busy} onClick={() => add(query)}>新建“{query.trim()}”</button>}{!suggestions.length && !query && <p className="r-muted">输入名称即可新建标签</p>}</div>
        {busy && <p className="r-muted" role="status">正在保存…</p>}{error && <p className="r-field-error" role="alert">保存失败：{error}</p>}
      </Popover.Content></Popover.Portal>
    </Popover.Root>
  </div>;
}

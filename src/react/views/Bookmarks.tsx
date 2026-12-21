import { useEffect, useRef, useState } from "react";
import { Bookmark, Check, Ellipsis, Images, Plus, Trash2, X } from "lucide-react";
import { Popover } from "radix-ui";
import { albumCovers } from "../../lib/api";
import { viewLabel } from "../../lib/utils/view-modes";
import { bookmarkQuery, clearBookmarks, removeBookmark, renameBookmark, saveBookmark, useBookmarks, watchBookmarks, type Bookmark as Mark } from "../state/bookmarks";
import { jumpBookmark } from "../state/bookmark-jump";
import { useWorkspace } from "../state/workspace";
import { useNavigation } from "../state/navigation";
import { useTasks } from "../state/tasks";
import { Button, Hint, Input, Menu } from "../ui/controls";
import { Thumbnail } from "../ui/Thumbnail";
import "./bookmarks.css";

const basis = { artists: "画师串", positivePrompt: "正向提示词", vibes: "VIBE 引用" };

function locationText({ route, layout, keys, ids, search }: Mark) {
  const { view, duplicateMode, query } = route;
  const page = view === "duplicates" ? "重复项" : viewLabel(view);
  const mode = view === "duplicates" ? basis[duplicateMode] : "";
  const scope = keys.length ? (layout === "list" ? "列表" : ids.length ? "相册" : "书架") : "";
  const term = query.search || search;
  return [page, mode, term && "“" + term + "”", ...query.tags, scope].filter(Boolean).join(" · ");
}

function modified(time: number) {
  const minutes = Math.floor((Date.now() - time) / 60000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return minutes + " 分钟前";
  if (minutes < 1440) return Math.floor(minutes / 60) + " 小时前";
  const date = new Date(time);
  return date.getMonth() + 1 + "月" + date.getDate() + "日";
}

// Fetch only covers close to the visible menu. A missing thumbnail leaves the
// bookmark usable, including when its original image was just deleted.
function Cover({ mark }: { mark: Mark }) {
  const ref = useRef<HTMLSpanElement>(null);
  const album = !mark.ids.length;
  const [ids, setIds] = useState<number[]>([]);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    let live = true;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      if (!album) { setIds([mark.ids[0]]); return; }
      const [query, mode] = bookmarkQuery(mark);
      void albumCovers(query, mode, [mark.keys[0]], query.sort).then(([covers]) => {
        if (live) setIds(covers.filter(([, image]) => image).map(([id]) => id).slice(0, 3));
      }).catch(() => {});
    }, { root: node.closest(".r-bookmark-list"), rootMargin: "60px" });
    observer.observe(node);
    return () => { live = false; observer.disconnect(); };
  }, [album, mark]);
  return <span className="r-bookmark-cover" ref={ref} data-album={album} aria-hidden="true">
    <Images size={16} />
    {ids.map(id => <Thumbnail key={id} rowId={id} alt="" />)}
  </span>;
}

function Rename({ mark }: { mark: Mark }) {
  const [value, setValue] = useState(mark.name);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const frame = requestAnimationFrame(() => { input.current?.focus(); input.current?.select(); });
    return () => cancelAnimationFrame(frame);
  }, []);
  const close = () => useBookmarks.setState({ editing: undefined });
  return <form className="r-bookmark-rename" onSubmit={e => { e.preventDefault(); renameBookmark(mark.id, value); }}>
    <Input ref={input} aria-label="书签名称" maxLength={60} value={value} onChange={e => setValue(e.target.value)} />
    <Button size="icon" variant="ghost" aria-label="保存名称" type="submit" disabled={!value.trim()}><Check size={16} /></Button>
    <Button size="icon" variant="ghost" aria-label="取消重命名" onClick={close}><X size={15} /></Button>
  </form>;
}

function Entry({ mark, current, canSave, close }: {
  mark: Mark; current: boolean; canSave: boolean; close: () => void;
}) {
  const editing = useBookmarks(s => s.editing === mark.id);
  const busy = useTasks(s => s.busy);
  const location = locationText(mark);
  const time = new Date(mark.time);
  // Keep the picture number visible even when the album's name has to be cut short.
  const suffix = " · #" + mark.ids[0];
  const split = !mark.customName && mark.keys.length > 0 && mark.ids.length > 0 && mark.name.endsWith(suffix);
  const move = () => { close(); saveBookmark(undefined, mark); };
  const jump = () => { close(); void jumpBookmark(mark); };
  return <div className="r-bookmark-entry" data-current={current} data-editing={editing}>
    {editing ? <><Cover mark={mark} /><Rename mark={mark} /></> : <>
      <button type="button" className="r-bookmark-link" data-tooltip={[mark.name, location, time.toLocaleString("zh-CN")].join("\n")}
        aria-current={current ? "location" : undefined} disabled={busy} onClick={jump}>
        <Cover mark={mark} />
        <span className="r-bookmark-info">
          <span className="r-bookmark-name">
            {current && <Bookmark size={13} fill="currentColor" aria-label="当前书签" />}
            <span>{split ? mark.name.slice(0, -suffix.length) : mark.name}</span>
            {split && <span className="r-bookmark-number">{suffix}</span>}
          </span>
          <span className="r-bookmark-place">{location}</span>
        </span>
        {(!current || !canSave) && <time dateTime={time.toISOString()}>{modified(mark.time)}</time>}
      </button>
      {current && canSave && <Button variant="ghost" size="sm" className="r-bookmark-move"
        onClick={move} data-tooltip={"将「" + mark.name + "」移到当前位置"}>移到这里</Button>}
      <Menu trigger={<Button variant="ghost" size="icon" aria-label={"管理书签 " + mark.name}><Ellipsis size={16} /></Button>}
        items={[
          ...(!current && canSave ? [{ label: "移动到当前位置", action: move }] : []),
          { label: "重命名", action: () => useBookmarks.setState({ editing: mark.id }) },
          { label: "删除书签", separator: true, danger: true, action: () => removeBookmark(mark) },
        ]} />
    </>}
  </div>;
}

export function Bookmarks() {
  useEffect(watchBookmarks, []);
  const [open, setOpen] = useState(false);
  const { items, active, editing, jumping } = useBookmarks();
  const [pendingClear, setPendingClear] = useState<Mark[]>();
  const confirming = pendingClear === items && !editing;
  const current = items.find(mark => mark.id === active);
  const view = useWorkspace(s => s.viewMode);
  const busy = useTasks(s => s.busy);
  const restoring = useNavigation(s => s.restoring);
  const canSave = view !== "promptDocs" && view !== "materials" && !busy && !restoring && !jumping;
  useEffect(() => {
    if (editing) setOpen(true);
    setPendingClear(undefined);
  }, [editing, items]);
  function close() {
    setPendingClear(undefined);
    setOpen(false);
    useBookmarks.setState({ editing: undefined });
  }
  const ordered = current ? [current, ...items.filter(mark => mark !== current)] : items;
  return <Popover.Root open={open} onOpenChange={next => next ? setOpen(true) : close()}>
    <Hint text={current ? "书签 · " + current.name : "书签"}>
      <Popover.Trigger asChild><Button size="icon" variant="ghost" className="is-toggle"
        onFocus={event => { if (!event.currentTarget.matches(":focus-visible")) event.preventDefault(); }}
        aria-label="书签" disabled={jumping || restoring}><Bookmark size={16} strokeWidth={1.8} /></Button></Popover.Trigger>
    </Hint>
    <Popover.Portal>
      <Popover.Content className="r-menu r-bookmarks" sideOffset={6} align="start" alignOffset={-10} collisionPadding={12}
        aria-label="浏览书签" onOpenAutoFocus={e => { if (editing) e.preventDefault(); }}
        onEscapeKeyDown={e => {
          if (confirming) {
            e.preventDefault();
            setPendingClear(undefined);
            return;
          }
          if (!editing) return;
          e.preventDefault();
          if (!e.isComposing) useBookmarks.setState({ editing: undefined });
        }}
        onCloseAutoFocus={e => { if (useBookmarks.getState().jumping) e.preventDefault(); }}>
        <header>
          <h3>书签</h3>
          {canSave && <Button size="sm" variant="ghost" onClick={() => { close(); saveBookmark(); }}>
            <Plus size={15} />保存当前位置
          </Button>}
        </header>
        {items.length ? <div className="r-bookmark-list">
          {ordered.map(mark => <Entry key={mark.id} mark={mark} current={current === mark} canSave={canSave} close={close} />)}
        </div> : <div className="r-bookmark-empty">
          <Bookmark size={25} strokeWidth={1.5} />
          <strong>还没有书签</strong>
          <p>右键点击图片或相册，选择「下次从这里继续」</p>
        </div>}
        {items.length > 0 && <footer className="r-bookmark-footer">
          <Button size="sm" variant="ghost" disabled={!!editing} onClick={() => setPendingClear(confirming ? undefined : items)}>
            {confirming ? "取消" : <><Trash2 size={14} />清除全部书签</>}
          </Button>
          <span aria-live="polite">{confirming ? `清除当前图库的 ${items.length} 个书签？` : `共 ${items.length} 个书签`}</span>
          {confirming && <Button size="sm" variant="danger" onClick={() => { if (clearBookmarks(items)) close(); }}>
            确认清除
          </Button>}
        </footer>}
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}

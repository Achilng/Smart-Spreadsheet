import { useEffect, useState } from "react";
import { Bookmark as Ribbon, BookmarkPlus, Check, Ellipsis, MapPin, X } from "lucide-react";
import { Popover } from "radix-ui";
import { albumCovers } from "../../lib/api";
import { viewLabel } from "../../lib/utils/view-modes";
import { bookmarkQuery, removeBookmark, renameBookmark, saveBookmark, useBookmarks, watchBookmarks, type Bookmark } from "../state/bookmarks";
import { jumpBookmark } from "../state/bookmark-jump";
import { useWorkspace } from "../state/workspace";
import { useNavigation } from "../state/navigation";
import { useTasks } from "../state/tasks";
import { Button, Input, Menu, Modal } from "../ui/controls";
import { Thumbnail } from "../ui/Thumbnail";
import "./bookmarks.css";

function Cover({ mark }: { mark: Bookmark }) {
  const [id, setId] = useState<number | undefined>(mark.ids[0]);
  useEffect(() => {
    if (mark.ids.length) return;
    let live = true;
    const [query, mode] = bookmarkQuery(mark);
    void albumCovers(query, mode, [mark.keys[0]], query.sort).then(([covers]) => {
      if (live) setId(covers?.find(([, image]) => image)?.[0]);
    }).catch(() => {});
    return () => { live = false; };
  }, [mark]);
  return <span className="r-bookmark-cover"><Ribbon size={17} />{id && <Thumbnail rowId={id} alt="" />}</span>;
}

function locationText({ route, layout, keys, ids }: Bookmark) {
  const basis = { artists: "画师串", positivePrompt: "正向提示词", vibes: "VIBE 引用" };
  const page = route.view === "duplicates" ? "重复项 · " + basis[route.duplicateMode] : viewLabel(route.view);
  return [page, keys.length ? (layout === "list" ? "列表" : ids.length ? "相册内" : "书架") : "",
    route.query.search && "“" + route.query.search + "”", ...route.query.tags].filter(Boolean).join(" · ");
}

function modified(time: number) {
  const minutes = Math.floor((Date.now() - time) / 60000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return minutes + " 分钟前";
  return new Date(time).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function Rename({ mark }: { mark: Bookmark }) {
  const [value, setValue] = useState(mark.name);
  const close = () => useBookmarks.setState({ editing: undefined });
  const save = () => renameBookmark(mark.id, value);
  return <Modal title="重命名书签" open onClose={close} width={350} footer={<>
    <Button onClick={close}>取消</Button><Button variant="primary" disabled={!value.trim()} onClick={save}>保存</Button>
  </>}><Input aria-label="书签名称" maxLength={60} value={value} onFocus={e => e.target.select()} autoFocus
    onChange={e => setValue(e.target.value)} onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing) save(); }} /></Modal>;
}

export function Bookmarks() {
  useEffect(watchBookmarks, []);
  const [open, setOpen] = useState(false);
  const { items, active, editing, jumping } = useBookmarks();
  const current = items.find(m => m.id === active);
  const edit = items.find(m => m.id === editing);
  const view = useWorkspace(s => s.viewMode);
  const busy = useTasks(s => s.busy);
  const restoring = useNavigation(s => s.restoring);
  const canSave = view !== "promptDocs" && view !== "materials" && !busy && !restoring && !jumping;
  const save = (mark?: Bookmark) => { setOpen(false); saveBookmark(undefined, mark); };
  return <><Popover.Root open={open} onOpenChange={setOpen}>
    <Popover.Trigger asChild><Button size="icon" variant="ghost" className="r-bookmark-trigger" aria-label="书签"
      title={current ? "书签 · " + current.name : "书签"} disabled={jumping || restoring}>
      <Ribbon size={17} fill={current ? "currentColor" : "none"} />
      {current && <span>{current.name}</span>}
    </Button></Popover.Trigger>
    <Popover.Portal><Popover.Content className="r-bookmarks" sideOffset={8} align="start" alignOffset={-12}
      collisionPadding={12} aria-label="浏览书签" onCloseAutoFocus={e => { if (useBookmarks.getState().jumping) e.preventDefault(); }}>
      <header><strong>书签</strong><small>{items.length}</small>
        <Popover.Close asChild><Button variant="ghost" size="icon" aria-label="关闭书签"><X size={15} /></Button></Popover.Close>
      </header>
      {canSave && <div className="r-bookmark-tools">
        <button onClick={() => save()}><BookmarkPlus size={16} />保存当前位置</button>
        {current && <button title={"将「" + current.name + "」移到当前位置"} onClick={() => save(current)}><MapPin size={15} />移动当前书签</button>}
      </div>}
      {!items.length && <p>在重复组或图片上点右键，选择「下次从这里继续」。下次点书签就能回到这里。</p>}
      <div className="r-bookmark-list">{items.map(mark => <div key={mark.id} className="r-bookmark" data-current={active === mark.id}>
        <button className="r-bookmark-link" title={mark.name + "\n" + locationText(mark)} disabled={busy}
          onClick={() => { setOpen(false); void jumpBookmark(mark); }}>
          <Cover key={mark.time} mark={mark} />
          <span className="r-bookmark-info"><b>{mark.name}</b><span>{locationText(mark)}</span>
            <small>{mark.id === active && <em><Check size={11} />当前</em>}{modified(mark.time)}</small></span>
        </button>
        <Menu trigger={<Button size="icon" variant="ghost" aria-label={"管理书签 " + mark.name}><Ellipsis size={16} /></Button>} items={[
          { label: "移动到当前位置", disabled: !canSave, action: () => save(mark) },
          { label: "重命名", action: () => { setOpen(false); useBookmarks.setState({ editing: mark.id }); } },
          { label: "删除书签", danger: true, separator: true, action: () => removeBookmark(mark) },
        ]} />
      </div>)}</div>
    </Popover.Content></Popover.Portal>
  </Popover.Root>{edit && <Rename key={edit.id} mark={edit} />}</>;
}

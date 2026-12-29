import { Image, MoreHorizontal, PanelRightClose, PanelRightOpen, Pin } from "lucide-react";
import { markArtistRepresentative } from "../state/artist-representatives";
import { useLibrary, useRows } from "../state/library";
import { useWorkspace } from "../state/workspace";
import { Button, Hint, Menu } from "../ui/controls";
import { DetailContents } from "./DetailContents";
import { requestDelete } from "../state/row-actions";
import { useTasks } from "../state/tasks";
import { FavoriteButton } from "../ui/GalleryCard";
import { ImageNumber } from "../ui/ImageNumber";

export function DetailPanel() {
  const row = useRows(state => state.activeRow);
  const open = useWorkspace(state => state.detailOpen);
  const setOpen = useWorkspace(state => state.setDetailOpen);
  const busy = useTasks(state => state.busy);
  const directory = useLibrary(state => state.snapshot?.dataDirectory);
  const rowKey = `${directory}:${row?.id}`;
  return <aside className="r-detail" data-open={open}>
    {!open ? <Hint text="展开详情面板"><button type="button" className="r-detail-strip" aria-label="展开详情面板" onClick={() => setOpen(true)}><PanelRightOpen size={16} /></button></Hint> : <div className="r-detail-inner">
      <header className="r-detail-header">
        <h3>{row ? <ImageNumber id={row.id} /> : "详情"}</h3>
        <div className="rd-header-actions">
          {row && <>
            <FavoriteButton key={rowKey} row={row} />
            <Button variant="ghost" size="icon" aria-pressed={row.artistRepresentative} aria-label={row.artistRepresentative ? "取消代表图" : "设为代表图"}
              data-tooltip={row.artists?.trim() ? (row.artistRepresentative ? "取消代表图" : "设为代表图，按画师串去重时优先显示") : "此图片暂无画师串"}
              disabled={busy || !row.artists?.trim()} onClick={() => void markArtistRepresentative(row, !row.artistRepresentative)}>
              <Pin size={17} strokeWidth={1.8} fill={row.artistRepresentative ? "currentColor" : "none"} />
            </Button>
            <Menu trigger={<Button variant="ghost" size="icon" aria-label="图片操作" data-tooltip="更多图片操作"><MoreHorizontal size={18} /></Button>}
              items={[{ label: "删除图片", danger: true, disabled: busy, action: () => requestDelete({ kind: "explicit", rowIds: [row.id] }, 1) }]} />
            <span className="rd-header-divider" aria-hidden="true" />
          </>}
          <Hint text="收起详情面板"><Button variant="ghost" size="icon" aria-label="收起详情面板" onClick={() => setOpen(false)}><PanelRightClose size={17} strokeWidth={1.8} /></Button></Hint>
        </div>
      </header>
      {!row ? <div className="r-detail-empty"><Image size={30} strokeWidth={1.5} /><strong>选择一张图片</strong><span>查看提示词和生成参数</span></div> : <DetailContents key={rowKey} row={row} />}
    </div>}
  </aside>;
}

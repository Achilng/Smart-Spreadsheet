import { memo, useEffect, useRef, useState, type CSSProperties } from "react";
import { motion } from "motion/react";
import { Star } from "lucide-react";
import { setFavorite, type RowRecord } from "../../lib/api";
import { errorText } from "../../lib/utils/format";
import { notifyToolboxLibraryChanged } from "../../lib/windows/library-events";
import { rowFileName, rowResolution } from "../../lib/utils/row-display";
import { modelVersionBadge } from "../../lib/utils/model-version";
import { tagColorFor } from "../../lib/utils/tag-colors";
import { vibeStatuses } from "../../lib/images/vibe-statuses";
import { notify } from "../state/notices";
import { patchRowFields, useLibrary, useRows } from "../state/library";
import { beginFileDrag } from "../state/file-drag";
import { isSelected, selectedCount, type SectionSelection, toggleRow, useSelection } from "../state/selection";
import { OriginalMissingBadge } from "./OriginalMissingBadge";
import { RowBookmark } from "./BookmarkActions";
import { RowContextMenu } from "./RowContextMenu";
import { Thumbnail } from "./Thumbnail";
import { Checkbox } from "./controls";

const savingFavorites = new Set<string>();

function FavoriteButton({ row }: { row: RowRecord }) {
  const [saving, setSaving] = useState(false);
  const toggleFavorite = async () => {
    const directory = useLibrary.getState().snapshot?.dataDirectory;
    const key = `${directory}:${row.id}`;
    if (savingFavorites.has(key)) return;
    savingFavorites.add(key);
    setSaving(true);
    try {
      const favorite = !row.favorite;
      if (await setFavorite(row.id, favorite) === 0) throw new Error("图片已不存在");
      if (useLibrary.getState().snapshot?.dataDirectory !== directory) return;
      patchRowFields(row.id, { favorite }, { resetScroll: false });
      notifyToolboxLibraryChanged("main");
    } catch (error) {
      notify(`收藏更新失败：${errorText(error)}`, "error");
    } finally {
      savingFavorites.delete(key);
      setSaving(false);
    }
  };
  return <button type="button" className="r-card-favorite" aria-label={`${row.favorite ? "取消收藏" : "收藏"}图片 #${row.id}`} title={row.favorite ? "取消收藏" : "收藏"} aria-pressed={row.favorite} disabled={saving} onMouseDown={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()} onClick={event => { event.stopPropagation(); void toggleFavorite(); }}>
    <Star size={20} strokeWidth={1.8} fill={row.favorite ? "currentColor" : "none"} aria-hidden="true" />
  </button>;
}

/** One interactive card for both the continuous grid and collapsible sections. */
export const GalleryCard = memo(function GalleryCard({ row, albumKey, localIndex, index, pickingImage = false, section, layoutKey, width }: {
  row: RowRecord; albumKey?: string; localIndex?: number; index: number; pickingImage?: boolean; section?: SectionSelection; layoutKey: string; width: number;
}) {
  const tags = useLibrary(state => state.tags);
  const checked = useSelection(state => !pickingImage && isSelected(row.id, state));
  const selecting = useSelection(state => !pickingImage && selectedCount(state) > 0);
  const active = useRows(state => state.activeRow?.id === row.id);
  const hasImage = Boolean(row.imagePath?.trim() || row.storedImagePath?.trim());
  const [fallback, setFallback] = useState<number | null>(null);
  useEffect(() => {
    if (row.vibeReferenceCount !== null || !hasImage) return;
    let disposed = false;
    void vibeStatuses.load(row.id).then(count => { if (!disposed) setFallback(count); }, () => {});
    return () => { disposed = true; };
  }, [row.id, row.vibeReferenceCount, hasImage]);
  const vibeCount = row.vibeReferenceCount ?? fallback;
  const toggle = (shift: boolean) => toggleRow(row.id, index, shift, section);
  const hasAnchor = () => section
    ? useSelection.getState().orderedAnchor?.scope === section.scope
    : useSelection.getState().anchor !== null;
  const dragged = useRef(false);
  const badge = modelVersionBadge(row.generationModel);
  const fileName = rowFileName(row);
  const imageNumber = `#${row.id}`;
  const fileLabel = fileName ? ` ${fileName}` : "";
  return <div role="listitem" className="r-card" data-bookmark-group={albumKey} data-bookmark-row={row.id} data-bookmark-index={localIndex ?? index} data-active={active} data-checked={checked} data-selecting={selecting}
    style={{ "--image-height": width + "px" } as CSSProperties}>
    <RowContextMenu row={row} index={localIndex ?? index} albumKey={albumKey}><div className="r-card-content" onContextMenu={() => useRows.setState({ activeRow: row })}>
      {!pickingImage && <Checkbox aria-label={`选择图片 #${row.id}`} className="r-card-checkbox" checked={checked} onClick={event => toggle(event.shiftKey)} />}
      <FavoriteButton row={row} />
      <RowBookmark rowId={row.id} albumKey={albumKey} />
      <button type="button" className="r-thumb" aria-label={`查看图片 #${row.id} 详情`} aria-pressed={active} onMouseDown={event => { dragged.current = false; if (hasImage) beginFileDrag(event.nativeEvent, row.id, () => { dragged.current = true; }); }} onClick={event => {
        if (dragged.current) { dragged.current = false; return; }
        if (!pickingImage && (event.ctrlKey || event.metaKey || (event.shiftKey && hasAnchor()))) toggle(event.shiftKey);
        else useRows.setState({ activeRow: row });
      }}>
        <Thumbnail enhanced hasImage={hasImage} rowId={row.id} alt={`图片 #${row.id} 缩略图`} />
        {row.tags.length > 0 && <span className="r-card-tags" title={row.tags.join("、")}>{row.tags.slice(0, 2).map(tag => {
          const tone = tagColorFor(tag, tags); return <span key={tag} style={{ background: tone.background, color: tone.text }}>{tag}</span>;
        })}{row.tags.length > 2 && <span className="r-tag-more">+{row.tags.length - 2}</span>}</span>}
      </button>
      <motion.div layout="position" layoutDependency={layoutKey} className="r-card-meta">
        <div title={imageNumber + fileLabel}><span className="r-card-number">{imageNumber}</span>{fileLabel}</div>
        <small>
          <span>{rowResolution(row)}</span>
          {row.artistRepresentative && <span className="r-representative-label">代表图</span>}
          {(badge || !!vibeCount || row.originalMissing) && <span className="r-card-badges">{row.originalMissing && <OriginalMissingBadge />}{badge && <span className={`version-badge ${badge.className}`} title={`作画模型：${row.generationModel}`}>{badge.label}</span>}{!!vibeCount && <span className="vibe-badge" title={`包含 ${vibeCount} 个 VIBE 引用`}>VIBE ×{vibeCount}</span>}</span>}
        </small>
      </motion.div>
    </div></RowContextMenu>
  </div>;
});

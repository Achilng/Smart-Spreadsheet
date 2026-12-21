import { memo, useEffect, useRef, useState } from "react";
import { Star } from "lucide-react";
import { setFavorite, type RowRecord } from "../../lib/api";
import { errorText } from "../../lib/utils/format";
import { notifyToolboxLibraryChanged } from "../../lib/windows/library-events";
import { modelVersionBadge } from "../../lib/utils/model-version";
import { tagColorFor } from "../../lib/utils/tag-colors";
import { vibeStatuses } from "../../lib/images/vibe-statuses";
import { notify } from "../state/notices";
import { patchRowFields, useLibrary, useRows } from "../state/library";
import { beginFileDrag } from "../state/file-drag";
import { isSelected, selectedCount, type SectionSelection, toggleRow, useSelection } from "../state/selection";
import { OriginalMissingBadge } from "./OriginalMissingBadge";
import { GalleryBookmark } from "./BookmarkActions";
import { RowContextMenu } from "./RowContextMenu";
import { Thumbnail } from "./Thumbnail";
import { Checkbox } from "./controls";
import { ImageNumber } from "./ImageNumber";
import { useNavigation } from "../state/navigation";

const savingFavorites = new Set<string>();

// PulseHeart's star-only gesture. Play it on a successful click, never on
// mount when scrolling previously saved favorites back into view.
function pulseStar(button: HTMLButtonElement) {
  const icon = button.querySelector("svg");
  if (!icon || !button.isConnected || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const duration = 560;
  const { color, fill } = getComputedStyle(icon);
  const pulse = (scale: number) => [
    { transform: "scale(1)", easing: "cubic-bezier(.33, 1, .67, 1)" },
    { transform: `scale(${scale})`, offset: .4, easing: "cubic-bezier(.33, 1.57, .67, 1)" },
    { transform: "scale(1)" },
  ];
  // Change the fill at the smallest point in the pulse.
  icon.animate([{ color, fill }, { color, fill }], duration * .4);
  icon.animate(pulse(.3), duration);
  button.animate(pulse(.97), duration);
}

export function FavoriteButton({ row }: { row: RowRecord }) {
  const [saving, setSaving] = useState(false);
  const toggleFavorite = async (pointer?: HTMLButtonElement) => {
    const directory = useLibrary.getState().snapshot?.dataDirectory;
    const key = `${directory}:${row.id}`;
    if (savingFavorites.has(key)) return;
    savingFavorites.add(key);
    setSaving(true);
    try {
      const favorite = !row.favorite;
      if (await setFavorite(row.id, favorite) === 0) throw new Error("图片已不存在");
      if (useLibrary.getState().snapshot?.dataDirectory !== directory) return;
      if (pointer) pulseStar(pointer);
      patchRowFields(row.id, { favorite }, { resetScroll: false });
      notifyToolboxLibraryChanged("main");
    } catch (error) {
      notify(`收藏更新失败：${errorText(error)}`, "error");
    } finally {
      savingFavorites.delete(key);
      setSaving(false);
    }
  };
  return <button type="button" className="r-card-favorite" aria-label={`${row.favorite ? "取消收藏" : "收藏"}图片 #${row.id}`} title={row.favorite ? "取消收藏" : "收藏"} aria-pressed={row.favorite} disabled={saving} onMouseDown={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()} onClick={event => { event.stopPropagation(); void toggleFavorite(event.detail ? event.currentTarget : undefined); }}>
    <Star size={16} strokeWidth={1.65} fill={row.favorite ? "currentColor" : "none"} aria-hidden="true" />
  </button>;
}

/** One interactive card for both the continuous grid and collapsible sections. */
export const GalleryCard = memo(function GalleryCard({ row, albumKey, localIndex, index, pickingImage = false, section }: {
  row: RowRecord; albumKey?: string; localIndex?: number; index: number; pickingImage?: boolean; section?: SectionSelection;
}) {
  const tags = useLibrary(state => state.tags);
  const checked = useSelection(state => !pickingImage && isSelected(row.id, state));
  const selecting = useSelection(state => !pickingImage && selectedCount(state) > 0);
  const active = useRows(state => state.activeRow?.id === row.id);
  const located = useNavigation(state => state.arrival?.id === row.id);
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
  const statusCount = Number(!!row.originalMissing) + Number(!!row.artistRepresentative) + Number(!!vibeCount);
  const tagCount = row.tags.length + statusCount;
  const [firstTag, secondTag] = row.tags.slice(0, 2).map(tag => {
    const tone = tagColorFor(tag, tags);
    return <span key={tag} className="r-card-tag" style={{ backgroundColor: tone.background, color: tone.text }}>{tag}</span>;
  });
  return <div role="listitem" className="r-card" data-bookmark-group={albumKey} data-bookmark-row={row.id} data-bookmark-index={localIndex ?? index} data-active={active} data-checked={checked} data-selecting={selecting} data-located={located && active}>
    <RowContextMenu row={row} index={localIndex ?? index} albumKey={albumKey}><div className="r-card-content" onContextMenu={() => useRows.setState({ activeRow: row })}>
      {!pickingImage && <Checkbox aria-label={`选择图片 #${row.id}`} className="r-card-checkbox" checked={checked} onClick={event => toggle(event.shiftKey)} />}
      <FavoriteButton row={row} />
      <GalleryBookmark rowId={row.id} albumKey={albumKey} index={localIndex ?? index} />
      <button type="button" className="r-thumb" aria-label={`查看图片 #${row.id} 详情`} aria-pressed={active} onMouseDown={event => { dragged.current = false; if (hasImage) beginFileDrag(event.nativeEvent, row.id, () => { dragged.current = true; }); }} onClick={event => {
        if (dragged.current) { dragged.current = false; return; }
        if (!pickingImage && (event.ctrlKey || event.metaKey || (event.shiftKey && hasAnchor()))) toggle(event.shiftKey);
        else useRows.setState({ activeRow: row });
      }}>
        <Thumbnail enhanced hasImage={hasImage} rowId={row.id} alt={`图片 #${row.id} 缩略图`} />
      </button>
      <span className="r-card-meta">
        <ImageNumber id={row.id} card />
        {tagCount > 0 && <span className="r-card-tags">
          {firstTag}
          {row.originalMissing && <OriginalMissingBadge />}
          {!!vibeCount && <span className="vibe-badge">VIBE ×{vibeCount}</span>}
          {row.artistRepresentative && <span className="r-representative-label">代表图</span>}
          {secondTag}
          {row.tags.length > 2 && <span className="r-tag-more">+{row.tags.length - 2}</span>}
          {tagCount > 3 && statusCount > 0 && <span className="r-tag-more r-tag-after-three">+{tagCount - 3}</span>}
          {tagCount > 2 && <span className="r-tag-more r-tag-after-two">+{tagCount - 2}</span>}
          {tagCount > 1 && <span className="r-tag-more r-tag-rest">+{tagCount - 1}</span>}
          {tagCount > 1 && <span className="r-tag-more r-tag-total">+{tagCount}</span>}
        </span>}
        {badge && <span className={`version-badge ${badge.className}`}>{badge.label}</span>}
      </span>
    </div></RowContextMenu>
  </div>;
});

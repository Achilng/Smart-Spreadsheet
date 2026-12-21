import { Crosshair } from "lucide-react";
import { searchRowId } from "../../lib/utils/library-query";
import { useGalleryPick } from "../state/gallery-pick";
import { clearFilters, useRows } from "../state/library";
import { locateImage } from "../state/navigation";
import { Button } from "./controls";

export function ImageNumber({ id, sourceOrdinal, card = false }: { id: number; sourceOrdinal?: number; card?: boolean }) {
  const match = useRows(state => searchRowId(state.query.search) === id);
  const picking = useGalleryPick(state => !!state.pick);
  if (picking) return <span className={card ? "r-card-number" : undefined}>#{id}</span>;
  const source = sourceOrdinal === undefined ? "" : `来源行号 ${sourceOrdinal} · `;
  return <button type="button" className={card ? "r-image-number r-card-number" : "r-image-number"}
    data-match={match} data-tooltip={`${source}在完整画廊中定位 #${id}`} aria-label={`定位图片 #${id}`}
    onClick={event => { event.stopPropagation(); void locateImage(id); }}>
    #{id}
    {card && match && <span className="r-number-match">编号匹配</span>}
    {sourceOrdinal === undefined && <span className="r-number-action"><Crosshair size={card ? 12 : 16} />{card && "定位"}</span>}
  </button>;
}

export function EmptyRowResults() {
  const hit = useRows(state => state.numberHit);
  const picking = useGalleryPick(state => !!state.pick);
  return <div className="r-state-message">
    {hit?.outside && !picking ? <>
      <p>#{hit.id} 不在当前筛选范围内</p>
      <Button onClick={() => void locateImage(hit.id)}><Crosshair size={14} />在图库中定位</Button>
    </> : <p>没有符合条件的图片</p>}
    <Button variant="ghost" onClick={clearFilters}>清除全部筛选</Button>
  </div>;
}

import { memo, useEffect, useRef, useState } from "react";
import { ImageOff } from "lucide-react";
import { useProgressiveImage } from "./use-image";
import { galleryPreviews } from "../../lib/images/progressive-images";
import { usePressure } from "../../lib/images/memory-pressure";

export const Thumbnail = memo(function Thumbnail({ rowId, detail = false, enhanced = false, hasImage = true, alt, className }: { rowId?: number; detail?: boolean; enhanced?: boolean; hasImage?: boolean; alt: string; className?: string }) {
  const root = useRef<HTMLDivElement>(null);
  const level = usePressure();
  const autoPreview = enhanced && level !== "critical";
  const [readyId, setReadyId] = useState<number | undefined>(() => enhanced && rowId !== undefined && galleryPreviews.cached(rowId) ? rowId : undefined);
  useEffect(() => {
    if (!autoPreview || rowId === undefined || !root.current) return;
    const scrollRoot = root.current.closest(".r-gallery, .r-section-list");
    let visible = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = () => {
      clearTimeout(timer);
      if (!visible) return;
      if (galleryPreviews.cached(rowId)) setReadyId(rowId);
      else timer = setTimeout(() => setReadyId(rowId), level === "saving" ? 600 : 200);
    };
    const observer = new IntersectionObserver(entries => {
      visible = entries.some(entry => entry.isIntersecting);
      if (visible) settled(); else {
        clearTimeout(timer);
        // Retain a loaded preview, but release queued work for offscreen cards.
        if (level !== "normal" || !galleryPreviews.cached(rowId)) setReadyId(undefined);
      }
    }, { root: scrollRoot });
    observer.observe(root.current);
    scrollRoot?.addEventListener("scroll", settled, { passive: true });
    return () => { observer.disconnect(); clearTimeout(timer); scrollRoot?.removeEventListener("scroll", settled); };
  }, [autoPreview, rowId, level]);
  const image = useProgressiveImage(hasImage ? rowId : undefined, detail ? "detail" : autoPreview && readyId === rowId ? "gallery" : "thumbnail");
  return <div ref={root} className={`r-image ${className ?? ""}`} data-image-row={rowId} data-loaded={Boolean(image.url)} onDoubleClick={event => { if (image.error) { event.stopPropagation(); image.retry(); } }}>
    {!hasImage ? <span className="r-image-error"><ImageOff size={20} /><span>无图片</span></span> : <>
      {image.thumbnailUrl ? <img className="r-image-base" src={image.thumbnailUrl} alt={alt} decoding="async" draggable={false} /> : image.error && !image.previewUrl ? <span className="r-image-error" data-tooltip="双击重试"><ImageOff size={20} /><span>图片无法读取</span></span> : <span className="r-image-placeholder" aria-label="正在加载图片" />}
      {image.previewUrl && <DecodedPreview key={image.previewUrl} url={image.previewUrl} alt={image.thumbnailUrl ? "" : alt} />}
    </>}
  </div>;
});

/** Never replace the displayed thumbnail with bytes the browser has not decoded. */
function DecodedPreview({ url, alt }: { url: string; alt: string }) {
  const element = useRef<HTMLImageElement>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const image = element.current;
    if (!image) return;
    let disposed = false;
    let frame = 0;
    void image.decode().then(() => {
      if (disposed) return;
      frame = requestAnimationFrame(() => { if (!disposed) setReady(true); });
    }).catch(() => { /* Keep the thumbnail if the preview cannot be decoded. */ });
    return () => { disposed = true; cancelAnimationFrame(frame); };
  }, [url]);
  return <img ref={element} className="r-image-preview" data-ready={ready} src={url} alt={alt} aria-hidden={!alt || undefined} decoding="async" draggable={false} />;
}

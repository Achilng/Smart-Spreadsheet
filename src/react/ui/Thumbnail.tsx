import { memo, useEffect, useRef, useState } from "react";
import { ImageOff } from "lucide-react";
import { useProgressiveImage } from "./use-image";
import { galleryPreviews } from "../../lib/images/progressive-images";
import { useDisplayPressure } from "../../lib/images/memory-pressure";

type PreviewViewport = {
  targets: Map<Element, (visible: boolean) => void>;
  observer: IntersectionObserver;
  lastScroll: number;
  onScroll: () => void;
};
const viewports = new WeakMap<Element | Document, PreviewViewport>();

function previewViewport(root: Element | Document): PreviewViewport {
  const existing = viewports.get(root);
  if (existing) return existing;
  const targets = new Map<Element, (visible: boolean) => void>();
  const viewport: PreviewViewport = {
    targets,
    observer: new IntersectionObserver(entries => {
      for (const entry of entries) targets.get(entry.target)?.(entry.isIntersecting);
    }, { root }),
    lastScroll: 0,
    onScroll: () => { viewport.lastScroll = performance.now(); },
  };
  root.addEventListener("scroll", viewport.onScroll, { passive: true });
  viewports.set(root, viewport);
  return viewport;
}

export const Thumbnail = memo(function Thumbnail({ rowId, detail = false, enhanced = false, hasImage = true, alt, className }: { rowId?: number; detail?: boolean; enhanced?: boolean; hasImage?: boolean; alt: string; className?: string }) {
  const root = useRef<HTMLDivElement>(null);
  const level = useDisplayPressure();
  const autoPreview = enhanced && level !== "critical";
  const [readyId, setReadyId] = useState<number | undefined>(() => enhanced && rowId !== undefined && galleryPreviews.cached(rowId) ? rowId : undefined);
  useEffect(() => {
    if (!autoPreview || rowId === undefined || !root.current) return;
    const node = root.current;
    const scrollRoot = node.closest(".r-gallery, .r-section-list") ?? document;
    const viewport = previewViewport(scrollRoot);
    const delay = level === "saving" ? 600 : 200;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const afterScroll = () => {
      const remaining = viewport.lastScroll + delay - performance.now();
      if (remaining > 0) timer = setTimeout(afterScroll, remaining);
      else setReadyId(rowId);
    };
    viewport.targets.set(node, visible => {
      clearTimeout(timer);
      if (visible) {
        if (galleryPreviews.cached(rowId)) setReadyId(rowId);
        else timer = setTimeout(afterScroll, delay);
      } else if (level !== "normal" || !galleryPreviews.cached(rowId)) {
        setReadyId(undefined);
      }
    });
    viewport.observer.observe(node);
    return () => {
      clearTimeout(timer);
      viewport.observer.unobserve(node);
      viewport.targets.delete(node);
      if (!viewport.targets.size) {
        scrollRoot.removeEventListener("scroll", viewport.onScroll);
        viewports.delete(scrollRoot);
      }
    };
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

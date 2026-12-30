import { useCallback, useEffect, useState } from "react";
import { ImageLoader, isImageLoadCancelled } from "../../lib/images/image-loader";
import { useImageCache } from "../state/image-cache";
import { thumbnails } from "../state/image-cache";
import { detailPreviews, galleryPreviews } from "../../lib/images/progressive-images";
import { useDisplayPressure } from "../../lib/images/memory-pressure";
export { thumbnails } from "../state/image-cache";

export function useImage(loader: ImageLoader, rowId: number | undefined, priority = false, enabled = true) {
  const version = useImageCache(state => state.version);
  const [revision, setRevision] = useState(0);
  const retry = useCallback(() => setRevision(value => value + 1), []);
  const [image, setImage] = useState(() => ({ loader, id: rowId, version, url: rowId === undefined ? null : loader.cached(rowId), error: false }));
  useEffect(() => {
    let disposed = false;
    if (rowId === undefined) return;
    const controller = new AbortController();
    const release = enabled ? loader.pin(rowId) : undefined;
    const cached = loader.cached(rowId);
    setImage(previous => previous.loader === loader && previous.id === rowId && previous.version === version && previous.url === cached && !previous.error
      ? previous : { loader, id: rowId, version, url: cached, error: false });
    if (enabled && !cached) void loader.load(rowId, priority, controller.signal).then(url => {
      if (!disposed) setImage({ loader, id: rowId, version, url, error: false });
    }, error => {
      if (!disposed && !isImageLoadCancelled(error)) setImage({ loader, id: rowId, version, url: null, error: true });
    });
    return () => { disposed = true; controller.abort(); release?.(); };
  }, [loader, rowId, version, revision, priority, enabled]);
  // Cached tiers are available in the first render, without a placeholder frame.
  return { ...(image.loader === loader && image.id === rowId && image.version === version ? image : { id: rowId, url: rowId === undefined ? null : loader.cached(rowId), error: false }), retry };
}

/** Keep a lower-resolution image visible until the higher-resolution layer arrives. */
export function useProgressiveImage(rowId: number | undefined, tier: "thumbnail" | "gallery" | "detail" = "detail", enabled = true) {
  const critical = useDisplayPressure(level => level === "critical");
  if (critical && tier === "gallery") tier = "thumbnail";
  const thumb = useImage(thumbnails, rowId, false, enabled);
  const preview = useImage(tier === "detail" ? detailPreviews : galleryPreviews, tier === "thumbnail" ? undefined : rowId, true, enabled);
  const cachedGallery = tier === "detail" && rowId !== undefined ? galleryPreviews.cached(rowId) : null;
  const previewUrl = preview.url ?? cachedGallery;
  const retry = useCallback(() => { thumb.retry(); preview.retry(); }, [thumb.retry, preview.retry]);
  return { url: previewUrl ?? thumb.url, thumbnailUrl: thumb.url, previewUrl, error: tier === "thumbnail" ? thumb.error : preview.error, retry };
}

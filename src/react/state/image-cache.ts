import { create } from "zustand";
import { compact, overview, thumbnails } from "../../lib/images/thumbnails";
import { detailPreviews, galleryPreviews, originalImages } from "../../lib/images/progressive-images";
import { vibeStatuses } from "../../lib/images/vibe-statuses";

export { thumbnails };
export const useImageCache = create<{ version: number }>(() => ({ version: 0 }));
export function forgetDeletedImages(ids: readonly number[]): void {
  const removed = new Set(ids);
  for (const loader of [overview, compact, thumbnails, galleryPreviews, detailPreviews, originalImages]) loader.remove(removed);
  vibeStatuses.clear();
}

export function invalidateImageCache(): void {
  overview.clear(); compact.clear(); thumbnails.clear(); galleryPreviews.clear(); detailPreviews.clear(); originalImages.clear(); vibeStatuses.clear();
  useImageCache.setState(state => ({ version: state.version + 1 }));
}

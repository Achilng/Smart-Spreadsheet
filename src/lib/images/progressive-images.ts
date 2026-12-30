import {
  getRowGalleryPreviewData,
  getRowOriginalData,
  getRowPreviewData,
} from "../api";
import { ImageLoader } from "./image-loader";

/** 画廊停滚后加载的 1024px 高清层：低并发，避免与缩略图争抢解码资源。 */
export const galleryPreviews = new ImageLoader(getRowGalleryPreviewData, 2, 96, "image/png", "gallery");

/** 详情面板使用的 2048px 预览层。 */
export const detailPreviews = new ImageLoader(getRowPreviewData, 2, 8, "image/png", "detail");

/** 全屏查看时才读取的完整 PNG 原图。 */
export const originalImages = new ImageLoader(getRowOriginalData, 1, 1, "image/png", "original");

export function clearProgressiveImages(): void {
  galleryPreviews.clear();
  detailPreviews.clear();
  originalImages.clear();
}

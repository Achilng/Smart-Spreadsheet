import { invoke } from "@tauri-apps/api/core";

export interface PerceptualHashProgress {
  processed: number;
  total: number;
  updated: number;
  unreadable: number;
}

export interface SimilarImageMatch {
  rowId: number;
  distance: number;
}

export function backfillPerceptualHashes(): Promise<PerceptualHashProgress> {
  return invoke<PerceptualHashProgress>("backfill_perceptual_hashes");
}

export interface VibeStatusProgress {
  processed: number;
  total: number;
  unreadable: number;
}

export interface OriginalFilesProgress {
  processed: number;
  total: number;
  /** 按文件编号在新位置找回的张数 */
  relinked: number;
  /** 之前找不到、这次又找到的张数 */
  recovered: number;
  /** 这次新发现找不到的张数 */
  newlyMissing: number;
  /** 核对后全库原图找不到的张数 */
  missing: number;
}

/** 核对全库原图：被移走的按文件编号找回，找不到的打上标记。 */
export function verifyOriginalFiles(): Promise<OriginalFilesProgress> {
  return invoke<OriginalFilesProgress>("verify_original_files");
}

/** 升级后首启补齐历史图片的 VIBE 数量与组合签名；无待补行时立即返回 total = 0。 */
export function backfillVibeStatuses(): Promise<VibeStatusProgress> {
  return invoke<VibeStatusProgress>("backfill_vibe_statuses");
}

export interface StyleSignatureProgress {
  processed: number;
  total: number;
}

/** 补齐历史图片的画风签名；算法版本落后时全量重算，已就绪时立即返回。 */
export function backfillStyleSignatures(): Promise<StyleSignatureProgress> {
  return invoke<StyleSignatureProgress>("backfill_style_signatures");
}

export function searchSimilarImages(
  path: string,
  threshold: number,
): Promise<SimilarImageMatch[]> {
  return invoke<SimilarImageMatch[]>("search_similar_images", { path, threshold });
}

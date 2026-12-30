import { invoke, Resource } from "@tauri-apps/api/core";
import { binaryBuffer } from "../images/binary";

import type { AppSnapshot } from "./app";
import type { DedupeMode, LibraryFilter, RowSelection, SourceType, TagMatchMode } from "./types";
import type { RuleExecutionSummary } from "./automation-rules";

export interface ImageImportResult {
  snapshot: AppSnapshot;
  batchId: number;
  sourceType: SourceType;
  totalFound: number;
  added: number;
  skippedExisting: number;
  skippedContent: number;
  changedExisting: number;
  relinkedExisting: number;
  metadataRejected: number;
  rejectedMoved: number;
  rejectedMoveFailures: number;
  ruleExecution: RuleExecutionSummary;
  artistPrefixEnabled: boolean;
  artistPrefixScannedRows: number;
  artistPrefixChangedRows: number;
  artistPrefixChangedFields: number;
  artistPrefixError: string | null;
}

export interface ExistingImageUpdateResult {
  snapshot: AppSnapshot;
  sourceType: SourceType;
  totalFound: number;
  matched: number;
  updated: number;
  matchedByIdentity: number;
  relinkedByContent: number;
  relinkedByMetadata: number;
  ambiguous: number;
  unmatched: number;
  metadataRejected: number;
  copyFailures: number;
  ruleExecution: RuleExecutionSummary;
}

export type ImageImportStage = "extracting" | "scanning" | "hashing" | "processing" | "perceptualHashing" | "copying";

export interface ImageImportProgress {
  stage: ImageImportStage;
  processed: number;
  total: number;
}

export interface ContentHashProgress {
  processed: number;
  total: number;
  updated: number;
  unreadable: number;
}

export interface DeleteResult {
  snapshot: AppSnapshot;
  deletedRows: number;
  cleanupFailures: number;
  trashedOriginalFiles: number;
  originalFileFailures: number;
  originalFilesNotFound: number;
  archiveRowsSkipped: number;
}

export interface RowQuery {
  offset: number;
  limit: number;
  tags: string[];
  tagMode: TagMatchMode;
  dedupe: DedupeMode;
  singleArtistOnly: boolean;
  artistFilter: string;
  hasVibe: boolean;
  untaggedOnly: boolean;
  filters: LibraryFilter[];
  groupView: boolean;
  hideGrouped: boolean;
  search: string;
  sort: SortMode;
}

export type SortMode = "timeAsc" | "timeDesc" | "recentlyUpdated";

export interface RowRecord {
  id: number;
  favorite: boolean;
  artistRepresentative: boolean;
  batchId: number;
  sourceOrdinal: number;
  time: string | null;
  positivePrompt: string | null;
  characterPrompt: string | null;
  negativePrompt: string | null;
  note: string | null;
  artists: string | null;
  artistLlm?: string | null;
  imageFolder: string | null;
  imagePath: string | null;
  storedImagePath: string | null;
  imageWidth: number | null;
  imageHeight: number | null;
  generationModel: string | null;
  generationSampler: string | null;
  generationSteps: number | null;
  generationSeed: string | null;
  generationScale: string | null;
  generationCfgRescale: string | null;
  generationNoiseSchedule: string | null;
  metadataFailed: boolean;
  /** 原图被移走或被别的图替换、没能找回；显示的是库里保存的副本。 */
  originalMissing?: boolean;
  vibeReferenceCount: number | null;
  tags: string[];
  groupId: number | null;
  groupName: string | null;
}

export interface MutableRowState {
  rowId: number;
  positivePrompt: string | null;
  characterPrompt: string | null;
  negativePrompt: string | null;
  note: string | null;
  artists: string | null;
  artistLlm?: string | null;
  tags: string[];
  groupId: number | null;
}

export function mutableRowState(row: RowRecord): MutableRowState {
  return {
    rowId: row.id,
    positivePrompt: row.positivePrompt,
    characterPrompt: row.characterPrompt,
    negativePrompt: row.negativePrompt,
    note: row.note,
    artists: row.artists,
    artistLlm: row.artistLlm ?? null,
    tags: [...row.tags],
    groupId: row.groupId,
  };
}

export interface RowPage {
  rows: RowRecord[];
  totalCount: number;
  offset: number;
  limit: number;
  hasMore: boolean;
}

export function importImages(path: string): Promise<ImageImportResult> {
  return invoke<ImageImportResult>("import_images", { path });
}

/** 同一文件夹下的多张 PNG 合成一个批次导入。 */
export function importImageFiles(paths: string[]): Promise<ImageImportResult> {
  return invoke<ImageImportResult>("import_image_files", { paths });
}

export function updateExistingImages(path: string): Promise<ExistingImageUpdateResult> {
  return invoke<ExistingImageUpdateResult>("update_existing_images", { path });
}

export function deleteRows(selection: RowSelection, trashOriginals: boolean): Promise<DeleteResult> {
  return invoke<DeleteResult>("delete_rows", { selection, trashOriginals });
}

export function undoImportBatch(batchId: number): Promise<DeleteResult> {
  return invoke<DeleteResult>("undo_import_batch", { batchId });
}

export function restoreMutableRowStates(states: MutableRowState[]): Promise<number> {
  return invoke<number>("restore_mutable_row_states", { states });
}

export function queryRows(query: RowQuery): Promise<RowPage> {
  const { sort, ...filters } = query;
  return invoke<RowPage>("query_rows", { query: filters, sort });
}

export function getRowsByIds(rowIds: number[]): Promise<RowRecord[]> {
  return invoke<RowRecord[]>("get_rows_by_ids", { rowIds });
}

export function bookmarkPosition(query: RowQuery, mode: DedupeMode, albumKey: string | null, ids: number[]) {
  return invoke<[id: number, index: number] | null>("bookmark_position", { query, sort: query.sort, mode, albumKey, ids });
}

export function getRowIndex(rowId: number, sort: SortMode = "timeAsc"): Promise<number> {
  return invoke<number>("get_row_index", { rowId, sort });
}

export function countSelectedRows(selection: RowSelection): Promise<number> {
  return invoke<number>("count_selected_rows", { selection });
}

export function selectedRowIds(selection: RowSelection): Promise<number[]> {
  return invoke<number[]>("selected_row_ids", { selection });
}

export function getRowThumbnail(rowId: number): Promise<ArrayBuffer> {
  return invoke<ArrayBuffer>("get_row_thumbnail", { rowId });
}

type ImageCommand = "get_row_gallery_preview" | "get_row_preview" | "get_row_original";

/** 常规图片一次返回。大图按需逐块拉取，避免在 JS 里再拼一整份连续缓冲区。 */
async function readImageData(
  command: ImageCommand,
  rowId: number,
  ensureCurrent?: () => void,
): Promise<ArrayBuffer | Blob> {
  const data = await invoke<ArrayBuffer | { rid: number; size: number }>(command, { rowId, supportsChunks: true });
  if (!("rid" in data)) return binaryBuffer(data);

  try {
    const label = command === "get_row_original" ? "原图" : "预览图";
    let size = data.size, offset = 0;
    const parts: Blob[] = [];
    while (true) {
      ensureCurrent?.();
      if (!Number.isSafeInteger(size) || size <= 0) throw new Error(`${label}大小无效`);
      const chunk = await invoke<ArrayBuffer | { restartSize: number }>("read_image_chunk", { rid: data.rid, offset });
      if ("restartSize" in chunk) {
        // 原来源中途不可读，后端改用首次选定的副本。不同文件的字节不能拼接。
        parts.length = 0;
        offset = 0;
        size = chunk.restartSize;
        continue;
      }
      const buffer = binaryBuffer(chunk);
      if (!buffer.byteLength || buffer.byteLength > size - offset) throw new Error(`${label}数据不完整`);
      parts.push(new Blob([buffer]));
      offset += buffer.byteLength;
      if (offset === size) return new Blob(parts, { type: "image/png" });
    }
  } catch (error) {
    // 后端已在最后一块和读错时关闭资源。若 JS 提前退出，也通知后端关闭。
    await new Resource(data.rid).close().catch(() => {});
    throw error;
  }
}

export const getRowGalleryPreviewData = readImageData.bind(null, "get_row_gallery_preview");
export const getRowPreviewData = readImageData.bind(null, "get_row_preview");
export const getRowOriginalData = readImageData.bind(null, "get_row_original");

async function imageBuffer(response: Promise<ArrayBuffer | Blob>): Promise<ArrayBuffer> {
  const data = await response;
  return data instanceof Blob ? data.arrayBuffer() : data;
}

export function getRowGalleryPreview(rowId: number): Promise<ArrayBuffer> {
  return imageBuffer(getRowGalleryPreviewData(rowId));
}

export function getRowPreview(rowId: number): Promise<ArrayBuffer> {
  return imageBuffer(getRowPreviewData(rowId));
}

export function getRowOriginal(rowId: number): Promise<ArrayBuffer> {
  return imageBuffer(getRowOriginalData(rowId));
}

export function exportRowImage(rowId: number, destination: string): Promise<void> {
  return invoke("export_row_image", { rowId, destination });
}

export interface FileDragInfo {
  filePaths: string[];
  iconPath: string;
}

export function prepareFileDrag(
  rowId: number,
  selection: RowSelection | null,
): Promise<FileDragInfo> {
  return invoke<FileDragInfo>("prepare_file_drag", { rowId, selection });
}

/** 行图片 Comment 元数据里的 vibe 引用数；文件缺失或解析失败时为 null。 */
export function getRowVibeStatus(rowId: number): Promise<number | null> {
  return invoke<number | null>("get_row_vibe_status", { rowId });
}

export interface RowCharacterPrompts {
  characterPrompt: string;
  characters: { index: number; positivePrompt: string; negativePrompt: string }[];
}

export function getRowCharacterPrompts(rowId: number): Promise<RowCharacterPrompts> {
  return invoke<RowCharacterPrompts>("get_row_character_prompts", { rowId });
}

export function showItemInExplorer(rowId: number): Promise<void> {
  return invoke<void>("show_item_in_explorer", { rowId });
}

export function getRowFilePath(rowId: number): Promise<string> {
  return invoke<string>("get_row_file_path", { rowId });
}

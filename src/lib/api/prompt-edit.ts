import { invoke } from "@tauri-apps/api/core";

import type { RowSelection } from "./types";

// ── Prompt Editing ──────────────────────────────────────────────

export interface PromptEditResult {
  affectedRows: number;
}

type PromptEdit =
  | { kind: "replace"; find: string; replace: string }
  | { kind: "prefixArtist"; artistName: string };

interface PromptRowChange {
  rowId: number;
  positivePrompt: string;
  originalArtists: {
    artists: string | null;
    artistLlm: string | null;
    characterHash: string | null;
  } | null;
}

type PromptBlock =
  | { raw: PromptRowChange[] }
  | { zlib: { count: number; bytes: number; data: string } };

export interface PromptChanges {
  edit: PromptEdit;
  rowIds: number[];
  blocks: PromptBlock[];
}

interface PromptEditWithHistory extends PromptEditResult {
  changes: PromptChanges;
}

export interface SinglePromptEditResult {
  affectedRows: number;
  newArtists: string | null;
  artistLlm?: string | null;
}

export function updatePositivePrompt(
  rowId: number,
  newPrompt: string,
): Promise<SinglePromptEditResult> {
  return invoke<SinglePromptEditResult>("update_positive_prompt", { rowId, newPrompt });
}

export function updateNegativePrompt(
  rowId: number,
  newPrompt: string,
): Promise<number> {
  return invoke<number>("update_negative_prompt", { rowId, newPrompt });
}

export function updateNote(rowId: number, note: string): Promise<number> {
  return invoke<number>("update_note", { rowId, note });
}

export function setFavorite(rowId: number, favorite: boolean): Promise<number> {
  return invoke<number>("set_favorite", { rowId, favorite });
}

export function setSelectionFavorite(selection: RowSelection, favorite: boolean): Promise<number> {
  return invoke<number>("set_selection_favorite", { selection, favorite });
}

export function setArtistRepresentative(rowId: number, artists: string, enabled: boolean, expectedRepresentativeId: number | null = null): Promise<{ conflict: boolean; representativeId: number | null }> {
  return invoke("set_artist_representative", { rowId, artists, enabled, expectedRepresentativeId });
}

export function updateCharacterPrompt(
  rowId: number,
  newPrompt: string,
): Promise<SinglePromptEditResult> {
  return invoke<SinglePromptEditResult>("update_character_prompt", { rowId, newPrompt });
}

function validPromptBlocks({ rowIds, blocks }: PromptChanges): boolean {
  if (!Array.isArray(rowIds) || !Array.isArray(blocks)
    || !rowIds.every((id, i) => Number.isSafeInteger(id) && id > (i ? rowIds[i - 1] : 0))) return false;
  const textOrNull = (value: unknown) => value === null || typeof value === "string";
  let index = 0;
  for (const block of blocks) {
    if (!block || typeof block !== "object" || Object.keys(block).length !== 1) return false;
    if ("raw" in block) {
      if (!Array.isArray(block.raw) || !block.raw.length || block.raw.length > 256) return false;
      for (const row of block.raw) {
        if (!row || row.rowId !== rowIds[index++] || typeof row.positivePrompt !== "string") return false;
        const original = row.originalArtists;
        if (original !== null && (!textOrNull(original?.artists)
          || !textOrNull(original.artistLlm) || !textOrNull(original.characterHash))) return false;
      }
    } else {
      const z = block.zlib;
      if (!z || !Number.isInteger(z.count) || z.count < 2 || z.count > 256
        || !Number.isInteger(z.bytes) || z.bytes > 1024 * 1024
        || typeof z.data !== "string" || !z.data.length || z.data.length >= z.bytes || z.data.length % 4) return false;
      index += z.count;
    }
  }
  return index === rowIds.length;
}

function checkedPromptEdit(response: PromptEditWithHistory, expected: PromptEdit): PromptEditWithHistory {
  const edit = response?.changes?.edit;
  const matches = expected.kind === "replace"
    ? edit?.kind === "replace" && edit.find === expected.find && edit.replace === expected.replace
    : edit?.kind === "prefixArtist" && edit.artistName === expected.artistName;
  const changed = response?.changes?.rowIds?.length;
  const canMatchWithoutChange = expected.kind === "replace" && expected.find === expected.replace;
  if (!matches || !Number.isSafeInteger(response.affectedRows) || !validPromptBlocks(response.changes)
    || (canMatchWithoutChange ? changed > response.affectedRows : changed !== response.affectedRows)) {
    throw new Error("无法确认批量编辑结果，请刷新资料库后核对。");
  }
  return response;
}

export async function findReplacePrompt(
  selection: RowSelection,
  find: string,
  replace: string,
): Promise<PromptEditWithHistory> {
  const response = await invoke<PromptEditWithHistory>("find_replace_prompt", { selection, find, replace });
  return checkedPromptEdit(response, { kind: "replace", find, replace });
}

export async function prefixArtistTag(
  selection: RowSelection,
  artistName: string,
): Promise<PromptEditWithHistory> {
  const response = await invoke<PromptEditWithHistory>("prepend_artist", { selection, artistName });
  return checkedPromptEdit(response, { kind: "prefixArtist", artistName });
}

export async function applyPromptChanges(changes: PromptChanges, reverse: boolean): Promise<void> {
  const restored = await invoke<number>("apply_prompt_changes", { changes, reverse });
  if (restored !== changes.rowIds.length) throw new Error("无法确认提示词恢复结果，请刷新资料库后核对。");
}

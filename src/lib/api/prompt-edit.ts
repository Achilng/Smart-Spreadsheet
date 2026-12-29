import { invoke } from "@tauri-apps/api/core";

import type { RowSelection } from "./types";

// ── Prompt Editing ──────────────────────────────────────────────

export interface PromptEditResult {
  affectedRows: number;
}

type PromptEdit =
  | { kind: "replace"; find: string; replace: string }
  | { kind: "prefixArtist"; artistName: string };

export interface PromptChanges {
  edit: PromptEdit;
  rows: {
    rowId: number;
    positivePrompt: string;
    originalArtists?: {
      artists: string | null;
      artistLlm: string | null;
      characterHash: string | null;
    };
  }[];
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

function checkedPromptEdit(response: PromptEditWithHistory, expected: PromptEdit): PromptEditWithHistory {
  const edit = response?.changes?.edit;
  const matches = expected.kind === "replace"
    ? edit?.kind === "replace" && edit.find === expected.find && edit.replace === expected.replace
    : edit?.kind === "prefixArtist" && edit.artistName === expected.artistName;
  const rows = response?.changes?.rows;
  const canMatchWithoutChange = expected.kind === "replace" && expected.find === expected.replace;
  const textOrNull = (value: unknown) => value === null || typeof value === "string";
  if (!matches || !Number.isSafeInteger(response.affectedRows) || !Array.isArray(rows)
    || (canMatchWithoutChange ? rows.length > response.affectedRows : rows.length !== response.affectedRows)
    || !rows.every((row, i) => {
      const original = row?.originalArtists;
      return Number.isSafeInteger(row?.rowId) && row.rowId > (i ? rows[i - 1].rowId : 0)
        && typeof row.positivePrompt === "string"
        && (original === undefined || (textOrNull(original?.artists)
          && textOrNull(original.artistLlm) && textOrNull(original.characterHash)));
    })) {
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
  if (restored !== changes.rows.length) throw new Error("无法确认提示词恢复结果，请刷新资料库后核对。");
}

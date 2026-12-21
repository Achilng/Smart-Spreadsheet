import type { RowQuery } from "../api/rows";
import { cloneLibraryFilters } from "./library-filters";

/** Keep in sync with search_row_id. Other text (including embedded digits) stays a text query. */
export function searchRowId(search = ""): number | null {
  const digits = /^#?([0-9]+)$/.exec(search.trim())?.[1];
  const id = Number(digits);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export type LibraryQueryFilters = Pick<RowQuery, "tags" | "tagMode" | "dedupe" | "singleArtistOnly" | "artistFilter" | "hasVibe" | "untaggedOnly" | "filters" | "search">;

/** Copy shared filters once; callers add their pagination, view and selection scope. */
export function snapshotQueryFilters(source: LibraryQueryFilters & Partial<Pick<RowQuery, "hideGrouped" | "groupView">>): LibraryQueryFilters {
  const filters = cloneLibraryFilters(source.filters);
  if (source.hideGrouped && !source.groupView) filters.push({ type: "group", operator: "isEmpty", groupId: null });
  return {
    tags: [...source.tags],
    tagMode: source.tagMode,
    dedupe: source.dedupe,
    singleArtistOnly: source.singleArtistOnly,
    artistFilter: source.artistFilter,
    hasVibe: source.hasVibe,
    untaggedOnly: source.untaggedOnly,
    filters,
    search: source.search,
  };
}

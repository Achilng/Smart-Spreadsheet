import { invoke } from "@tauri-apps/api/core";

import type { RowPage, RowQuery, SortMode } from "./rows";
import type { DedupeCluster, DedupeMode } from "./types";

export type AlbumCover = [rowId: number, hasImage: boolean];

export function albumCovers(query: RowQuery, mode: DedupeMode, keys: string[], sort: SortMode) {
  return invoke<AlbumCover[][]>("album_covers", { query, mode, keys, sort });
}

export function listDedupeClusters(
  dedupe: DedupeMode,
  query: RowQuery,
): Promise<DedupeCluster[]> {
  return invoke<DedupeCluster[]>("list_dedupe_clusters", {
    dedupe,
    query,
  });
}

export function getDedupeClusterMembers(
  dedupe: DedupeMode,
  key: string,
  query: RowQuery,
  offset: number,
  limit: number,
  sort: SortMode = "timeAsc",
): Promise<RowPage> {
  return invoke<RowPage>("get_dedupe_cluster_members", {
    dedupe,
    key,
    query,
    offset,
    limit,
    sort,
  });
}

export function setDedupeAlias(
  dedupe: DedupeMode,
  key: string,
  alias: string,
): Promise<void> {
  return invoke<void>("set_dedupe_alias", { dedupe, key, alias });
}

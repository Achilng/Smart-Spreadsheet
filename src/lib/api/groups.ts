import { invoke } from "@tauri-apps/api/core";

import type { RowPage, RowQuery, SortMode } from "./rows";
import type { RowSelection } from "./types";

export interface GroupSummary {
  id: number;
  name: string;
  memberCount: number;
  createdAt: string;
}

export type GroupEdit =
  | { kind: "selection"; selection: RowSelection }
  | { kind: "remove"; groupId: number };

export interface GroupChanges {
  affectedRows: number;
  targetGroupId: number | null;
  previous: [rowId: number, groupId: number | null][];
  removedGroup: GroupSummary | null;
}

export function editGroupMembership(edit: GroupEdit, targetGroupId: number | null): Promise<GroupChanges> {
  return invoke("edit_group_membership", { edit, targetGroupId });
}

export function applyGroupChanges(changes: GroupChanges, reverse: boolean): Promise<void> {
  return invoke("apply_group_changes", { changes, reverse });
}

export function createGroup(name: string): Promise<GroupSummary> {
  return invoke<GroupSummary>("create_group", { name });
}

export function restoreGroup(group: GroupSummary): Promise<GroupSummary> {
  return invoke<GroupSummary>("restore_group", { group });
}

export function renameGroup(groupId: number, newName: string): Promise<GroupSummary> {
  return invoke<GroupSummary>("rename_group", { groupId, newName });
}

export function deleteGroup(groupId: number): Promise<boolean> {
  return invoke<boolean>("delete_group", { groupId });
}

export function deleteEmptyGroups(): Promise<number> {
  return invoke<number>("delete_empty_groups");
}

export function listGroups(): Promise<GroupSummary[]> {
  return invoke<GroupSummary[]>("list_groups");
}

export function filteredGroupCounts(query: RowQuery): Promise<[number | null, number][]> {
  return invoke("filtered_group_counts", { query });
}

export function assignRowsToGroup(
  selection: RowSelection,
  groupId: number,
): Promise<number> {
  return invoke<number>("assign_rows_to_group", { selection, groupId });
}

export function ungroupRows(selection: RowSelection): Promise<number> {
  return invoke<number>("ungroup_rows", { selection });
}

export function getGroupMembers(
  groupId: number | null,
  offset: number,
  limit: number,
  sort: SortMode = "timeAsc",
  query?: RowQuery,
): Promise<RowPage> {
  return invoke<RowPage>("get_group_members", { groupId, offset, limit, sort, query });
}

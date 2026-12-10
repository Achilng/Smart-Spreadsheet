import { memo, useCallback } from "react";
import type { GroupSummary } from "../../../lib/api";
import { browseGroupMembers, useGroups } from "../../state/groups";
import { AlbumShelf } from "../../ui/AlbumShelf";
import { RowAlbumCard } from "../../ui/RowAlbumCard";
import type { MenuItem } from "../../ui/controls";

export const GroupAlbumShelf = memo(function GroupAlbumShelf({ groups, ungroupedCount, version, onOpen, menuFor }: { groups: GroupSummary[]; ungroupedCount: number; version: number; onOpen: (key: string) => void; menuFor: (group: GroupSummary) => MenuItem[] }) {
  return <AlbumShelf label="分组相册" count={groups.length + Number(ungroupedCount > 0)} itemKey={index => String(groups[index]?.id ?? "ungrouped")}
    render={index => <GroupAlbum group={groups[index]} count={groups[index]?.memberCount ?? ungroupedCount} version={version} onOpen={onOpen} menuFor={menuFor} />} />;
});
const GroupAlbum = memo(function GroupAlbum({ group, count, version, onOpen, menuFor }: { group?: GroupSummary; count: number; version: number; onOpen: (key: string) => void; menuFor?: (group: GroupSummary) => MenuItem[] }) {
  const id = group?.id;
  const cached = useGroups(state => state.members[String(id ?? "ungrouped")]);
  const loadPreview = useCallback(() => browseGroupMembers(String(id ?? "ungrouped"), 0, 3), [id]);
  const label = group?.name ?? "未分组";
  return <RowAlbumCard albumKey={String(id ?? "ungrouped")} previewKey={`groups:${version}:${id ?? "ungrouped"}`} label={label} count={count} actionLabel={`打开分组 ${label}`} loadPreview={loadPreview} initialPreview={cached?.rows.length && !cached.stale ? cached : undefined} onOpen={() => onOpen(String(id ?? "ungrouped"))} menu={group && menuFor ? menuFor(group) : undefined} />;
});

import { firstPage } from "../../state/section-members";
import { memo } from "react";
import type { DedupeCluster } from "../../../lib/api";
import { clusterLabel, loadClusterCovers, useDuplicates, type DuplicateMode } from "../../state/duplicates";
import { RowAlbumCard } from "../../ui/RowAlbumCard";
import { AlbumShelf } from "../../ui/AlbumShelf";
import type { MenuItem } from "../../ui/controls";

export const DuplicateAlbumShelf = memo(function DuplicateAlbumShelf({ clusters, mode, version, onOpen, menuFor }: {
  clusters: DedupeCluster[]; mode: DuplicateMode; version: number; onOpen: (key: string) => void; menuFor: (cluster: DedupeCluster) => MenuItem[];
}) {
  return <AlbumShelf albumKey={index => clusters[index].key} label="重复项相册" count={clusters.length} itemKey={index => `${mode}-${clusters[index].key}`} render={index => {
    const cluster = clusters[index];
    return <DuplicateAlbum cluster={cluster} mode={mode} version={version} onOpen={() => onOpen(cluster.key)} menu={menuFor(cluster)} />;
  }} />;
});
function DuplicateAlbum({ cluster, mode, version, onOpen, menu }: { cluster: DedupeCluster; mode: DuplicateMode; version: number; onOpen: () => void; menu: MenuItem[] }) {
  const cached = useDuplicates(state => state.members[cluster.key]);
  const label = clusterLabel(cluster, mode);
  return <RowAlbumCard albumKey={cluster.key} previewKey={`duplicates:${mode}:${version}:${cluster.key}`} label={label} count={cluster.memberCount} actionLabel={`打开重复项 ${label}`} loadCovers={loadClusterCovers} initialPreview={firstPage(cached)} onOpen={onOpen} menu={menu} />;
}

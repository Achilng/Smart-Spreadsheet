import { updateAutoArtistPrefixOnImport } from "../../state/import-actions";
import { useLibrary } from "../../state/library";
import { useTasks } from "../../state/tasks";
import { Checkbox } from "../../ui/controls";
import { ToolCard, ToolPage } from "./shared";

export default function ImportPreferences() {
  const snapshot = useLibrary(state => state.snapshot);
  const busy = useTasks(state => state.busy);
  return <ToolPage><ToolCard className="rt-row">
    <div>
      <h3 id="artist-prefix-label">导入时自动补全画师前缀</h3>
      <p>导入新图片时，如果图库里已有同名的 artist: 标签，就为该画师名补上前缀。已入库的图片不受影响。</p>
    </div>
    <Checkbox aria-labelledby="artist-prefix-label" checked={snapshot?.autoArtistPrefixOnImport ?? false}
      disabled={busy || !snapshot?.dataDirectory} onCheckedChange={value => void updateAutoArtistPrefixOnImport(value === true)} />
  </ToolCard></ToolPage>;
}

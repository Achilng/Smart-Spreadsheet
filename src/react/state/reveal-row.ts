import { getRowIndex, getRowsByIds } from "../../lib/api";
import { defaultFilters, reloadRows, useLibrary, useRows } from "./library";
import { useWorkspace } from "./workspace";
import { clearSelection } from "./selection";
import { captureScrollSnapshot } from "../../lib/stores/view-state";

export async function revealRow(rowId: number): Promise<void> {
  const directory = useLibrary.getState().snapshot?.dataDirectory;
  const sort = useRows.getState().query.sort;
  const [rows, index] = await Promise.all([getRowsByIds([rowId]), getRowIndex(rowId, sort)]);
  if (directory !== useLibrary.getState().snapshot?.dataDirectory) return;
  if (!rows[0] || index < 0) throw new Error("图片记录已不存在");
  useWorkspace.setState({ viewMode: "gallery", detailOpen: true });
  // Resolve the selected image against real aspect ratios after its page loads.
  const scroll = captureScrollSnapshot();
  scroll.positions = [["gallery", 0]];
  scroll.ranges = [["gallery", { first: index, last: index, anchor: { index, offset: -16 } }]];
  scroll.unfilteredPositions = null; scroll.unfilteredRanges = null; scroll.filtered = false;
  useRows.setState({ query: { ...defaultFilters, sort }, activeRow: rows[0] }); clearSelection();
  await reloadRows({ navigation: scroll, keepActive: true });
  if (useRows.getState().error) throw new Error(useRows.getState().error!);
}

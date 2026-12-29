export type ViewMode = "group" | "gallery" | "duplicates" | "promptDocs" | "materials";

/** 主窗口视图的顺序与文案（分段控件 / 画布大标题共用） */
export const VIEW_MODES: { mode: ViewMode; label: string }[] = [
  { mode: "gallery", label: "图库" },
  { mode: "materials", label: "素材" },
  { mode: "group", label: "分组" },
  { mode: "duplicates", label: "重复项" },
  { mode: "promptDocs", label: "文档" },
];

export function viewLabel(mode: ViewMode): string {
  return VIEW_MODES.find(view => view.mode === mode)?.label ?? "";
}

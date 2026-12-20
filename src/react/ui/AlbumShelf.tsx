import { registerSectionScroller } from "../state/bookmark-jump";
import type { Virtualizer } from "@tanstack/react-virtual";
import { useLayoutEffect, useRef, type ReactNode } from "react";
import { useGridColumns } from "./use-grid-columns";
import { VirtualRows } from "./VirtualRows";

export function AlbumShelf({ label, count, itemKey, render, albumKey }: { label: string; count: number; albumKey?: (index: number) => string; itemKey: (index: number) => string; render: (index: number) => ReactNode }) {
  const { ref, columns: measured } = useGridColumns(200, 16);
  const columns = measured || 1;
  const virtualRef = useRef<Virtualizer<HTMLElement, Element>>(null);
  useLayoutEffect(() => {
    if (!albumKey || !measured) return;
    return registerSectionScroller(key => {
      const virtual = virtualRef.current;
      if (!virtual?.scrollElement) return false;
      for (let i = 0; i < count; i++) {
        if (albumKey(i) !== key) continue;
        virtual.scrollToIndex(Math.floor(i / columns), { align: "start" });
        return true;
      }
      return false;
    });
  }, [albumKey, columns, count, measured]);
  return <div ref={ref} className="r-group-shelf r-virtual-shelf" role="list" aria-label={label} data-album-columns={columns}>
    <VirtualRows virtualRef={virtualRef} count={Math.ceil(count / columns)} layoutKey={columns} itemKey={index => itemKey(index * columns)} estimateSize={() => 306}
      render={() => null} renderCells={row => Array.from({ length: Math.min(columns, count - row * columns) }, (_, column) => {
          const index = row * columns + column;
          return { key: itemKey(index), className: "r-group-album-frame", content: render(index),
            style: { left: `calc(${column * 100 / columns}% + ${column * 16 / columns}px)`, width: `calc((100% - ${(columns - 1) * 16}px) / ${columns})`, height: 286 } };
        })} />
  </div>;
}

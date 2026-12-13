import { useLayoutEffect, useRef, useState } from "react";
import { gridMetrics } from "../../lib/images/gallery-layout";

/** Commit column changes through React so Motion can snapshot the previous rows. */
export function useGridColumns(minWidth: number, gap: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const style = getComputedStyle(node);
    setWidth(node.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight));
    const observer = new ResizeObserver(entries => setWidth(entries[0].contentRect.width));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return { ref, ...gridMetrics(width, minWidth, gap) };
}

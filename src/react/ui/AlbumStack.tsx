import { useEffect, useRef, type ReactNode, type PointerEvent } from "react";
import { Images } from "lucide-react";
import "./album.css";
import { useDisplayPressure } from "../../lib/images/memory-pressure";

/** Transform only: opening an album never moves neighboring cards. Front image first. */
export function AlbumStack({ images, empty = "暂无图片", frontAction, children }: {
  images: ReactNode[]; empty?: string; frontAction?: ReactNode; children?: ReactNode;
}) {
  const root = useRef<HTMLSpanElement>(null), frame = useRef(0);
  function reset() {
    cancelAnimationFrame(frame.current);
    root.current?.style.setProperty("--album-rx", "0deg");
    root.current?.style.setProperty("--album-ry", "0deg");
  }
  useEffect(() => {
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    window.addEventListener("blur", reset); reduced.addEventListener("change", reset);
    return () => { cancelAnimationFrame(frame.current); window.removeEventListener("blur", reset); reduced.removeEventListener("change", reset); };
  }, []);
  function move(event: PointerEvent<HTMLSpanElement>) {
    if (event.pointerType === "touch" || useDisplayPressure.getState() !== "normal" || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const box = event.currentTarget.getBoundingClientRect();
    const x = Math.max(-1, Math.min(1, (event.clientX - box.left) / box.width * 2 - 1));
    const y = Math.max(-1, Math.min(1, (event.clientY - box.top) / box.height * 2 - 1));
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      root.current?.style.setProperty("--album-rx", `${-y * 4}deg`);
      root.current?.style.setProperty("--album-ry", `${x * 5}deg`);
    });
  }
  return <span className="r-album-stack" ref={root} onPointerMove={move} onPointerLeave={reset} onPointerCancel={reset}>
    {children}
    <span className={images.length ? "r-album-sheet r-album-sheet-0" : "r-album-sheet r-album-sheet-0 r-album-empty"}>
      {images.length ? images[0] : <><Images size={28} /><span>{empty}</span></>}
      {frontAction}
    </span>
    {images.slice(1, 3).map((image, index) => <span key={index} className={`r-album-sheet r-album-sheet-${index + 1}`}>{image}</span>)}
  </span>;
}

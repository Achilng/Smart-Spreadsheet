import { memo, useLayoutEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { motion, MotionConfig, type HTMLMotionProps } from "motion/react";
import type { JustifiedCell } from "../../lib/images/justified-layout";
import { useReducedMotionPreference } from "./use-reduced-motion";

export const galleryTransition = { duration: .28, ease: [.22, 1, .36, 1] as [number, number, number, number] };

/** One layout animation policy for gallery images, section images and album covers. */
export function GalleryMotion({ children }: { children: ReactNode }) {
  const reducedMotion = useReducedMotionPreference();
  return <MotionConfig reducedMotion="never" transition={{ layout: { ...galleryTransition, duration: reducedMotion ? 0 : galleryTransition.duration } }}>{children}</MotionConfig>;
}

export const GalleryLayoutItem = memo(function GalleryLayoutItem(props: HTMLMotionProps<"div">) {
  return <motion.div layout initial={false} {...props} />;
});

type Movement = { animation: Animation; dx: number; dy: number; scale: number };
const timing = { duration: galleryTransition.duration * 1000, easing: `cubic-bezier(${galleryTransition.ease.join(",")})` };

/** Reuse the virtual layout's geometry. No per-image DOM measurements on resize. */
export function GalleryCell({ box, index, scroll, height, reducedMotion, children }: {
  box: JustifiedCell; index: number; scroll: { from: number; to: number }; height: number; reducedMotion: boolean; children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const previous = useRef<{ box: JustifiedCell; index: number } | null>(null);
  const movement = useRef<Movement | null>(null);
  useLayoutEffect(() => () => { movement.current?.animation.cancel(); }, []);
  useLayoutEffect(() => {
    const node = ref.current, last = previous.current, active = movement.current;
    previous.current = { box, index };
    if (!node || !last || reducedMotion) {
      active?.animation.cancel();
      movement.current = null;
      return;
    }
    const from = last.box;
    // Follow scrolling and small width adjustments directly. A new row,
    // reorder or a large jump in size warrants a transition.
    if (last.index === index && from.first === box.first && from.columns === box.columns
      && Math.abs(from.width - box.width) < box.width * .06) return;
    const oldY = from.y - scroll.from, newY = box.y - scroll.to;
    const visible = (y: number, h: number) => y < height && y + h > 0;
    // Continue an interrupted tween from its displayed position, not its target.
    const remaining = active ? 1 - (active.animation.effect?.getComputedTiming().progress ?? 1) : 0;
    active?.animation.cancel();
    movement.current = null;
    if (!visible(oldY, from.height) && !visible(newY, box.height)) return;
    const dx = from.x - box.x + (active?.dx ?? 0) * remaining;
    const dy = oldY - newY + (active?.dy ?? 0) * remaining;
    const scale = from.height / box.height * (1 + ((active?.scale ?? 1) - 1) * remaining);
    if (Math.abs(dx) < .5 && Math.abs(dy) < .5 && Math.abs(scale - 1) < .001) return;
    const animation = node.animate([
      { transform: `translate(${dx}px,${dy}px) scale(${scale})` },
      { transform: "none" },
    ], timing);
    movement.current = { animation, dx, dy, scale };
    animation.onfinish = () => { if (movement.current?.animation === animation) movement.current = null; };
  });
  return <div ref={ref} style={{ position: "absolute", transformOrigin: "0 0", left: box.x, top: box.y,
    width: box.width, "--image-height": box.height + "px" } as CSSProperties}>{children}</div>;
}

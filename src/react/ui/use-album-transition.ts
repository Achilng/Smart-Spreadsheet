import { useCallback, useLayoutEffect, useRef } from "react";
import { flushSync } from "react-dom";
import { useDisplayPressure } from "../../lib/images/memory-pressure";
import "./album-transition.css";

type Direction = "enter" | "leave";
const viewportSelector = ".r-filter-content > :is(.r-gallery, .r-section-list)";
const ease = "cubic-bezier(.2,.8,.2,1)";

function visible(viewport: HTMLElement, selector: string) {
  const bounds = viewport.getBoundingClientRect();
  return [...viewport.querySelectorAll<HTMLElement>(selector)].filter(element => {
    const rect = element.getBoundingClientRect();
    return rect.bottom > bounds.top && rect.top < bounds.bottom && rect.right > bounds.left && rect.left < bounds.right;
  });
}

function album(viewport: HTMLElement, key: string) {
  return [...viewport.querySelectorAll<HTMLElement>("[data-album-key]")].find(item => item.dataset.albumKey === key);
}

// An inert, clipped copy of just the outgoing visible tiles. It lives for one
// navigation and never contains a second scroller, React tree or focus target.
function capture(viewport: HTMLElement) {
  const bounds = viewport.getBoundingClientRect();
  const layer = document.createElement("div");
  layer.className = "r-album-outgoing";
  layer.inert = true;
  layer.setAttribute("aria-hidden", "true");
  for (const tile of visible(viewport, ".r-group-album, .r-card")) {
    const box = tile.getBoundingClientRect();
    const copy = tile.cloneNode(true) as HTMLElement;
    copy.removeAttribute("id");
    copy.querySelectorAll("[id]").forEach(element => element.removeAttribute("id"));
    copy.querySelectorAll("img").forEach(img => { img.decoding = "sync"; });
    Object.assign(copy.style, {
      position: "absolute", left: (box.left - bounds.left) + "px", top: (box.top - bounds.top) + "px",
      width: box.width + "px", height: box.height + "px",
    });
    // The snapshot is outside the grid cell that supplies the thumbnail height.
    if (tile.classList.contains("r-card")) copy.style.setProperty("--image-height", box.height + "px");
    // The pointer can be halfway through opening the fan. Preserve that exact pose.
    const sheets = copy.querySelectorAll<HTMLElement>(".r-album-sheet");
    tile.querySelectorAll<HTMLElement>(".r-album-sheet").forEach((sheet, index) => {
      const style = getComputedStyle(sheet);
      sheets[index].style.transform = style.transform;
      sheets[index].style.boxShadow = style.boxShadow;
    });
    layer.append(copy);
  }
  return { layer, bounds };
}

function photo(element: HTMLElement) {
  const image = element.querySelector<HTMLElement>("[data-image-row]");
  const base = image?.querySelector<HTMLImageElement>("img.r-image-base");
  return base?.complete && base.naturalWidth ? image?.dataset.imageRow : undefined;
}

// Independently move only covers that match an actual, visible destination.
// The old and new rectangles can have different aspect ratios and rotation.
function pose(element: HTMLElement, bounds: DOMRect) {
  const rect = element.getBoundingClientRect();
  const transform = new DOMMatrixReadOnly(getComputedStyle(element).transform);
  const width = element.offsetWidth * Math.hypot(transform.a, transform.b);
  const height = element.offsetHeight * Math.hypot(transform.c, transform.d);
  return {
    x: rect.left - bounds.left + rect.width / 2,
    y: rect.top - bounds.top + rect.height / 2,
    angle: Math.atan2(transform.b, transform.a), width, height,
  };
}

function flyCovers(layer: HTMLElement, viewport: HTMLElement, direction: Direction, key: string, animations: Animation[]) {
  const entering = direction === "enter";
  const shelf = entering ? layer : viewport;
  const gallery = entering ? viewport : layer;
  const sheets = album(shelf, key)?.querySelectorAll<HTMLElement>(".r-album-sheet");
  if (!sheets?.length) return;
  const thumbs = visible(gallery, ".r-thumb");
  const bounds = layer.getBoundingClientRect();
  const pairs = [...sheets].flatMap(sheet => {
    const id = photo(sheet);
    const thumb = id && thumbs.find(item => photo(item) === id);
    if (!thumb) return [];
    const [source, target] = entering ? [sheet, thumb] : [thumb, sheet];
    return [{ source, target, from: pose(source, bounds), to: pose(target, bounds), z: getComputedStyle(sheet).zIndex }];
  });
  for (const { source, target, from, to, z } of pairs) {
    const flying = source.cloneNode(true) as HTMLElement;
    source.style.visibility = "hidden";
    Object.assign(flying.style, {
      position: "absolute", top: "0", left: "0", zIndex: z, margin: "0", maxWidth: "none",
      width: from.width + "px", height: from.height + "px", transformOrigin: "center",
    });
    layer.append(flying);
    // Let the real image take over while the moving copy still covers it.
    animations.push(target.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 105, delay: 200, fill: "backwards" }));
    const place = (p: typeof from) => ({
      transform: "translate(" + p.x + "px," + p.y + "px) translate(-50%,-50%) rotate(" + p.angle + "rad)",
      width: p.width + "px", height: p.height + "px",
    });
    // Keep the fade on its own linear timeline, independent of the fast start
    // of the movement. The live thumbnail is fully visible before fade-out.
    animations.push(flying.animate([place(from), place(to)], { duration: 420, easing: ease, fill: "both" }));
    animations.push(flying.animate([{ opacity: 1 }, { opacity: 0 }], { delay: 305, duration: 115, fill: "forwards" }));
  }
}

// Let layout, virtual scrolling and image decoding advance normally while
// the old tiles remain visible. Slow storage can show the normal loading UI.
function ready(viewport: HTMLElement, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    let frame = 0;
    const finish = () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, 240);
    signal.addEventListener("abort", finish, { once: true });
    const inspect = () => {
      if (!viewport.isConnected || viewport.querySelector(".r-state-message:not([role=status])")) { finish(); return; }
      const cards = visible(viewport, ".r-card, .r-group-album");
      if (!cards.length || visible(viewport, ".r-card-skeleton, .r-album-empty, .r-image-placeholder").length) {
        frame = requestAnimationFrame(inspect);
        return;
      }
      const images = cards.flatMap(card => [...card.querySelectorAll<HTMLImageElement>(".r-image-base")]);
      void Promise.allSettled(images.map(image => image.decode())).then(finish);
    };
    frame = requestAnimationFrame(inspect);
  });
}

export function useAlbumTransition() {
  const root = useRef<HTMLDivElement>(null);
  const active = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => active.current?.(), []);

  const navigate = useCallback(async (direction: Direction, key: string, update: () => void, prepare?: () => Promise<void>) => {
    active.current?.();
    const node = root.current;
    const previous = node?.querySelector<HTMLElement>(viewportSelector);
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    if (!node || !previous || reduced.matches || useDisplayPressure.getState() !== "normal") { update(); return; }

    const controller = new AbortController();
    const { signal } = controller;
    const animations: Animation[] = [];
    let layer: HTMLElement | undefined;
    let destination: HTMLElement | null = null;
    const clean = () => {
      if (signal.aborted) return;
      controller.abort();
      animations.forEach(animation => animation.cancel());
      layer?.remove();
      destination?.removeAttribute("data-album-pending");
      delete node.dataset.albumMotion;
      active.current = null;
    };
    active.current = clean;
    try {
      if (prepare) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([prepare(), new Promise<void>(resolve => { timer = setTimeout(resolve, 140); })])
          .finally(() => clearTimeout(timer));
      }
      if (signal.aborted || !previous.isConnected) return;
      const captured = capture(previous);
      layer = captured.layer;
      flushSync(update);
      destination = node.querySelector<HTMLElement>(viewportSelector);
      const host = node.closest<HTMLElement>(".r-main-area");
      if (!destination || destination === previous || !host || signal.aborted || !layer.childElementCount) return;
      // The shelf extends under the space occupied by the detail pane on entry.
      // Clip vertically to the new viewport, but keep the full horizontal path.
      const container = host.getBoundingClientRect();
      const bounds = destination.getBoundingClientRect();
      Object.assign(layer.style, {
        left: (bounds.left - container.left) + "px", top: (bounds.top - container.top) + "px",
        width: Math.max(captured.bounds.width, bounds.width) + "px", height: bounds.height + "px",
      });
      host.append(layer);
      node.dataset.albumMotion = direction;
      destination.setAttribute("data-album-pending", "");
      for (const type of ["pointerdown", "wheel", "keydown"]) {
        document.addEventListener(type, clean, { capture: true, passive: true, signal });
      }
      window.addEventListener("resize", clean, { signal });
      reduced.addEventListener("change", clean, { signal });
      await ready(destination, signal);
      if (signal.aborted || !destination.isConnected) return;
      const trigger = direction === "enter" ? node.querySelector<HTMLElement>(".r-group-detail-title button")
        : album(destination, key)?.querySelector<HTMLElement>(".r-album-trigger");
      trigger?.focus({ preventScroll: true });
      const outgoing = [...layer.children];
      flyCovers(layer, destination, direction, key, animations);
      for (const tile of outgoing) {
        animations.push(tile.animate([{ opacity: 1 }, { opacity: 0, transform: "scale(.985)" }],
          { duration: 195, easing: "ease-in", fill: "forwards" }));
      }
      animations.push(destination.animate([{ opacity: 0 }, { opacity: 1 }],
        { duration: 215, easing: "ease-out" }));
      destination.removeAttribute("data-album-pending");
      await Promise.allSettled(animations.map(animation => animation.finished));
    } finally { clean(); }
  }, []);
  return { root, navigate };
}

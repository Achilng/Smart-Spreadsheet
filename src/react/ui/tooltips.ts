import { computePosition, flip, offset, shift } from "@floating-ui/dom";

/** One delegated tooltip per window, including virtual rows and React portals. */
export function installTooltips() {
  const tip = document.createElement("div");
  tip.id = "r-window-tooltip";
  tip.className = "r-tooltip r-tooltip-global";
  tip.setAttribute("role", "tooltip");
  let target: Element | null = null;
  let timer: number | undefined;
  let lastClosed = -Infinity;
  const controller = new AbortController();
  const capture = { signal: controller.signal, capture: true };

  function close() {
    window.clearTimeout(timer);
    observer.disconnect();
    if (tip.isConnected) {
      lastClosed = performance.now();
      tip.remove();
      const ids = target?.getAttribute("aria-describedby")?.split(/\s+/).filter(id => id !== tip.id);
      if (ids?.length) target?.setAttribute("aria-describedby", ids.join(" "));
      else target?.removeAttribute("aria-describedby");
    }
    target = null;
  }

  async function show(anchor: Element) {
    const text = anchor.getAttribute("data-tooltip");
    if (!text?.trim() || !anchor.isConnected || !anchor.getClientRects().length) return close();
    tip.textContent = text;
    if (!tip.isConnected) {
      tip.style.visibility = "hidden";
      document.body.append(tip);
      const description = anchor.getAttribute("aria-describedby");
      anchor.setAttribute("aria-describedby", description ? description + " " + tip.id : tip.id);
      observer.observe(anchor, { attributes: true, attributeFilter: ["data-tooltip"] });
      // Notice a recycled card or closed dialog without observing every update in the grid.
      for (let parent = anchor.parentElement; parent; parent = parent.parentElement) {
        observer.observe(parent, { childList: true });
      }
    }
    tip.scrollTop = 0;
    tip.toggleAttribute("data-scrollable", tip.scrollHeight > tip.clientHeight);
    const { x, y } = await computePosition(anchor, tip, {
      strategy: "fixed", placement: "top",
      middleware: [offset(7), flip({ padding: 8 }), shift({ padding: 8, crossAxis: true })],
    });
    if (target !== anchor) return;
    tip.style.left = Math.round(x) + "px";
    tip.style.top = Math.round(y) + "px";
    tip.style.visibility = "visible";
  }
  const observer = new MutationObserver(() => {
    if (!target?.isConnected) close();
    else if (tip.textContent !== target.getAttribute("data-tooltip")) void show(target);
  });
  function request(element: EventTarget | null, keyboard = false) {
    if (element instanceof Node && tip.contains(element)) { window.clearTimeout(timer); return; }
    const next = element instanceof Element ? element.closest("[data-tooltip]") : null;
    if (next === target) {
      if (tip.isConnected) window.clearTimeout(timer);
      return;
    }
    // The gap between a cell and its scrollable tooltip may cross another cell.
    if (tip.hasAttribute("data-scrollable") && tip.isConnected && !keyboard) {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => { close(); request(next); }, 180);
      return;
    }
    close();
    if (!next?.getAttribute("data-tooltip")) return;
    target = next;
    timer = window.setTimeout(() => void show(next), keyboard ? 80 : performance.now() - lastClosed < 180 ? 90 : 440);
  }
  document.addEventListener("pointerover", event => {
    if (event.pointerType !== "touch" && !event.buttons) request(event.target);
  }, capture);
  document.addEventListener("pointerout", event => {
    if (!event.relatedTarget) close();
  }, capture);
  document.addEventListener("focusin", event => {
    if (event.target instanceof Element && event.target.matches(":focus-visible")) request(event.target, true);
  }, capture);
  document.addEventListener("focusout", event => { if (event.target === target) close(); }, capture);
  document.addEventListener("scroll", event => { if (event.target !== tip) close(); }, capture);
  document.addEventListener("pointerdown", event => { if (event.target !== tip) close(); }, capture);
  document.addEventListener("pointercancel", close, capture);
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && tip.isConnected) { event.preventDefault(); event.stopPropagation(); }
    close();
  }, capture);
  window.addEventListener("blur", close, capture);
  window.addEventListener("resize", close, capture);
  document.addEventListener("visibilitychange", close, capture);
  return () => { controller.abort(); close(); };
}

import { GALLERY_GAP as gap, GALLERY_PADDING, GALLERY_PADDING_TOP } from "./gallery-layout";

type Dimensions = { imageWidth: number | null; imageHeight: number | null };
type Cell = { x: number; width: number };
export type JustifiedCell = Cell & { y: number; height: number; first: number; columns: number };
type Band = {
  first: number; end: number; top: number; height: number; columns: number;
  // Loaded rows have individual cells. An unloaded run uses one repeated square grid.
  cells?: Cell[];
};

function ratio(row: Dimensions) {
  const { imageWidth: w, imageHeight: h } = row;
  // Reserve usable space for the controls even on strips and panoramas.
  return w && h && w > 0 && h > 0 ? Math.max(.5, Math.min(4, w / h)) : 1;
}

function findBand(bands: Band[], after: (band: Band) => boolean) {
  let low = 0, high = bands.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (after(bands[mid])) high = mid;
    else low = mid + 1;
  }
  return bands[Math.max(0, low - 1)];
}

/** Keep only the current page cache and one estimate per gap, even on deep jumps. */
export function justifiedLayout(viewport: number, target: number, total: number,
  pages: ReadonlyMap<number, Dimensions[]> | undefined, pageSize: number) {
  const width = Math.max(1, viewport - GALLERY_PADDING * 2);
  const bands: Band[] = [];
  let top = GALLERY_PADDING_TOP, cursor = 0;

  function placeholders(end: number) {
    if (end <= cursor) return;
    const columns = Math.max(1, Math.round((width + gap) / (target + gap)));
    const height = (width + gap) / columns - gap;
    bands.push({ first: cursor, end, top, height, columns });
    top += Math.ceil((end - cursor) / columns) * (height + gap);
    cursor = end;
  }

  // Finish a row on whichever side of the target produces the closer height.
  // Carry the unfinished row across adjacent pages so page breaks stay invisible.
  let ratios: number[] = [], sum = 0;
  function finish(trailing = false) {
    if (!ratios.length) return;
    const available = width - gap * (ratios.length - 1);
    const height = Math.min(available / sum, trailing ? target : Infinity);
    let x = GALLERY_PADDING;
    const cells = ratios.map(r => {
      const cell = { x, width: r * height };
      x += cell.width + gap;
      return cell;
    });
    const end = cursor + cells.length;
    bands.push({ first: cursor, end, top, height, columns: cells.length, cells });
    cursor = end;
    top += height + gap;
    ratios = [];
    sum = 0;
  }

  for (const [page, rows] of [...pages ?? []].sort(([a], [b]) => a - b)) {
    const start = page * pageSize;
    if (start >= total) break;
    if (start > cursor + ratios.length) {
      finish(true);
      placeholders(start);
    }
    for (const row of rows) {
      if (cursor + ratios.length >= total) break;
      const r = ratio(row);
      const next = (width - gap * ratios.length) / (sum + r);
      if (ratios.length && next < target && (width - gap * (ratios.length - 1)) / sum - target < target - next) finish();
      ratios.push(r);
      sum += r;
      if ((width - gap * (ratios.length - 1)) / sum <= target) finish();
    }
  }
  finish(true);
  placeholders(total);

  function cell(index: number): JustifiedCell {
    const band = findBand(bands, b => b.first > index);
    const offset = index - band.first;
    const y = band.top + Math.floor(offset / band.columns) * (band.height + gap);
    const box = band.cells?.[offset] ?? {
      x: GALLERY_PADDING + offset % band.columns * (band.height + gap), width: band.height,
    };
    return { ...box, y, height: band.height, first: band.first + offset - offset % band.columns, columns: band.columns };
  }

  function firstAt(y: number) {
    const band = findBand(bands, b => b.top > y);
    const line = Math.max(0, Math.floor((y - band.top) / (band.height + gap)));
    return Math.min(total - 1, band.first + line * band.columns);
  }

  function visible(y: number, height: number, overscan: number) {
    if (!total || height <= 0) return [];
    const buffer = overscan * (target + gap);
    const first = firstAt(y - buffer);
    const bottom = y + height + buffer;
    const last = findBand(bands, b => b.top > bottom);
    const end = Math.min(last.end, firstAt(bottom) + last.columns);
    return Array.from({ length: end - first }, (_, i) => first + i);
  }
  return { cell, firstAt, visible, spacerHeight: total ? top - gap + GALLERY_PADDING : 0 };
}

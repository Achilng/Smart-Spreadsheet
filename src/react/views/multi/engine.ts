import { negativeKey } from "../../../lib/api/negative-presets.ts";
import { cellKey, keys, type Axis, type Choice, type Dataset, type Dim, type Matrix, type Settings, type Snapshot } from "./model.ts";

type Entry = Snapshot["rows"][number];
type Key = number | string | null;
type Rule = {
  key: (row: Entry) => Key;
  text?: (row: Entry) => string;
  order?: (choice: Choice) => number;
  label?: (text: string, next: () => number) => string;
};

const samplers = new Map([
  ["k_euler", "Euler"],
  ["k_euler_ancestral", "Euler Ancestral"],
  ["k_dpmpp_2s_ancestral", "DPM++ 2S Ancestral"],
  ["k_dpmpp_2m", "DPM++ 2M"],
  ["k_dpmpp_sde", "DPM++ SDE"],
  ["k_dpmpp_2m_sde", "DPM++ 2M SDE"],
  ["ddim", "DDIM"],
]);
const samplerOrder = [...samplers.keys()];

function byDimension<Value>(make: (dim: Dim) => Value): Record<Dim, Value> {
  return Object.fromEntries(keys.map(dim => [dim, make(dim)])) as Record<Dim, Value>;
}

function rules(texts: string[], artists: boolean, negatives: Map<string, string>): Record<Dim, Rule> {
  const text = (index: number) => texts[index]?.trim() ?? "";
  const canonical = new Map<string, number>();
  const positiveKeys = new Map<number, number>();
  const negativeKeys = new Map<number, string>();
  const promptIndex = (index: number) => {
    const cached = positiveKeys.get(index);
    if (cached !== undefined) return cached;
    const prompt = text(index);
    const identity = prompt ? canonical.get(prompt) ?? index : -1;
    canonical.set(prompt, identity);
    positiveKeys.set(index, identity);
    return identity;
  };
  const numeric = (column: 6 | 7): Rule => ({
    key: row => Number.isFinite(row[column]) ? row[column] : null,
    order: choice => Number(choice.text),
  });
  return {
    positive: artists ? {
      key: row => text(row[4]) || null,
      text: row => text(row[8]) || text(row[4]),
    } : {
      key: row => {
        const prompt = promptIndex(row[1]);
        const character = promptIndex(row[2]);
        if (character < 0) return prompt < 0 ? null : prompt;
        return `${prompt}:${character}`;
      },
      text: row => [text(row[1]), text(row[2]) && `角色：${text(row[2])}`].filter(Boolean).join("\n"),
      label: (_, next) => `P${next()}`,
    },
    negative: {
      key: row => {
        const index = row[3];
        if (index < 0) return null;
        const cached = negativeKeys.get(index);
        if (cached !== undefined) return cached;
        const key = negativeKey(texts[index]);
        negativeKeys.set(index, key);
        return key;
      },
      label: (prompt, next) => prompt ? negatives.get(prompt) ?? `N${next()}` : "（无负面）",
    },
    sampler: {
      key: row => {
        const name = text(row[5]);
        return name === "ddim_v3" ? "ddim" : name || null;
      },
      order: choice => samplers.has(choice.text) ? samplerOrder.indexOf(choice.text) : samplers.size,
      label: name => samplers.get(name) ?? name,
    },
    scale: numeric(6),
    rescale: numeric(7),
  };
}

function group(rows: Entry[], rule: Rule, values: number[]): Choice[] {
  const indices = new Map<Key, number>();
  const choices: Choice[] = [];
  for (const row of rows) {
    const key = rule.key(row);
    let index = indices.get(key);
    if (index === undefined) {
      index = choices.length;
      indices.set(key, index);
      const text = key === null ? "未知" : rule.text?.(row) ?? String(key);
      choices.push({ text, label: text, count: 0, unknown: key === null });
    }
    choices[index].count++;
    values.push(index);
  }
  const order = rule.order ?? (choice => -choice.count);
  const ranks = choices.map(choice => choice.unknown ? Infinity : order(choice));
  const sorted = choices.map((_, index) => index).sort((left, right) => ranks[left] - ranks[right]);
  const positions = new Int32Array(sorted.length);
  let serial = 0;
  const next = () => ++serial;
  const result = sorted.map((index, position) => {
    positions[index] = position;
    const choice = choices[index];
    if (rule.label && !choice.unknown) choice.label = rule.label(choice.text, next);
    return choice;
  });
  for (let index = 0; index < values.length; index++) values[index] = positions[values[index]];
  return result;
}

export function buildData(snapshot: Snapshot, artists: boolean, presets: {name: string; text: string}[]): Dataset {
  const definitions = rules(snapshot.texts, artists, new Map(presets.map(preset => [negativeKey(preset.text), `@${preset.name}`])));
  const ids = snapshot.rows.map(row => row[0]);
  const index = new Map<number, number>();
  ids.forEach((id, position) => index.set(id, position));
  const values = byDimension<number[]>(() => []);
  const choices = byDimension(dim => group(snapshot.rows, definitions[dim], values[dim]));
  return { ids, index, values, choices };
}

function makeAxis(data: Dataset, dims: Dim[], allowed: Settings["allowed"], matched?: Uint8Array) {
  const positions = new Int32Array(data.ids.length);
  const axis: Axis = { dims, items: [] };
  if (!dims.length) {
    axis.items.push([]);
    return { positions, axis };
  }
  const columns = dims.map(dim => data.values[dim]);
  const restricted = dims.filter(dim => allowed[dim]);
  const groups = new Map<number | string, number>();
  const items: number[][] = [];
  for (let index = 0; index < positions.length; index++) {
    if (matched && !matched[index]) continue;
    if (restricted.length && restricted.some(dim => !allowed[dim]!.has(data.values[dim][index]))) continue;
    const key = columns.length === 1 ? columns[0][index] : columns.map(column => column[index]).join(":");
    let groupIndex = groups.get(key);
    if (groupIndex === undefined) {
      groupIndex = groups.size;
      groups.set(key, groupIndex);
      items.push(columns.map(column => column[index]));
    }
    positions[index] = groupIndex;
  }
  const order = items.map((_, index) => index).sort((left, right) => {
    for (let level = 0; level < dims.length; level++) {
      const difference = items[left][level] - items[right][level];
      if (difference) return difference;
    }
    return 0;
  });
  const ranks = new Int32Array(items.length);
  axis.items = order.map((index, position) => {
    ranks[index] = position;
    return items[index];
  });
  for (let index = 0; index < positions.length; index++) positions[index] = ranks[positions[index]];
  return { positions, axis };
}

export function buildMatrix(data: Dataset, settings: Settings): Matrix {
  const { layout, allowed, switches } = settings;
  const faceted = settings.view === "facets";
  const filters = faceted ? layout.switches : [...layout.switches, ...layout.facets];
  const selected = filters.filter(dim => (switches[dim] ?? -1) >= 0);
  const restricted = [...layout.rows, ...layout.cols].filter(dim => allowed[dim]);
  const counts: Matrix["counts"] = {};
  for (const dim of filters) counts[dim] = Array(data.choices[dim].length).fill(0);
  const matched = new Uint8Array(data.ids.length);
  let visible = 0;
  images: for (let index = 0; index < data.ids.length; index++) {
    for (const dim of restricted) if (!allowed[dim]!.has(data.values[dim][index])) continue images;
    let mismatch: Dim | undefined;
    for (const dim of selected) {
      if (data.values[dim][index] === switches[dim]) continue;
      if (mismatch) continue images;
      mismatch = dim;
    }
    if (mismatch) {
      counts[mismatch]![data.values[mismatch][index]]++;
    } else {
      for (const dim of filters) counts[dim]![data.values[dim][index]]++;
      matched[index] = 1;
      visible++;
    }
  }
  const kept = settings.hideEmpty ? matched : undefined;
  const rows = makeAxis(data, layout.rows, allowed, kept);
  const cols = makeAxis(data, layout.cols, allowed, kept);
  const facets = makeAxis(data, faceted ? layout.facets : [], {});
  const cells = new Map<string, number[]>();
  for (let index = 0; index < data.ids.length; index++) {
    if (!matched[index]) continue;
    const key = cellKey(facets.positions[index], rows.positions[index], cols.positions[index]);
    const stack = cells.get(key);
    if (stack) stack.push(data.ids[index]);
    else cells.set(key, [data.ids[index]]);
  }
  return { rows: rows.axis, cols: cols.axis, facets: facets.axis, cells, counts, visible };
}

export function buildStar(data: Dataset, id: number): Record<Dim, Map<number, number[]>> {
  const center = data.index.get(id);
  const result = byDimension(() => new Map<number, number[]>());
  if (center === undefined) return result;
  const same: number[] = [];
  for (const dim of keys) result[dim].set(data.values[dim][center], same);
  images: for (let index = 0; index < data.ids.length; index++) {
    let different: Dim | undefined;
    for (const dim of keys) {
      if (data.values[dim][index] === data.values[dim][center]) continue;
      if (different) continue images;
      different = dim;
    }
    if (!different) {
      same.push(data.ids[index]);
      continue;
    }
    const value = data.values[different][index];
    const stack = result[different].get(value);
    if (stack) stack.push(data.ids[index]);
    else result[different].set(value, [data.ids[index]]);
  }
  return result;
}

const sharedTokens = new WeakMap<Choice[], Map<string, number>>();
const differences = new WeakMap<Choice, string>();
const tokenize = (text: string) => text.split(/[,\r\n]/).map(token => token.trim()).filter(Boolean);

function commonTokens(choices: Choice[]) {
  const cached = sharedTokens.get(choices);
  if (cached) return cached;
  const common = new Map<string, number>();
  let first = true;
  for (const choice of choices) {
    if (choice.unknown || !choice.text) continue;
    const counts = new Map<string, number>();
    for (const word of tokenize(choice.text)) {
      if (first || common.has(word)) counts.set(word, (counts.get(word) ?? 0) + 1);
    }
    if (first) {
      counts.forEach((count, word) => common.set(word, count));
      first = false;
    } else {
      for (const [word, count] of common) {
        const here = counts.get(word);
        if (!here) common.delete(word);
        else if (here < count) common.set(word, here);
      }
    }
    if (!common.size) break;
  }
  sharedTokens.set(choices, common);
  return common;
}

export function diffLabel(data: Dataset, dim: Dim, value: number): string {
  const choices = data.choices[dim];
  const choice = choices[value];
  if ((dim !== "positive" && dim !== "negative") || choice.unknown || !choice.text || choices.length < 2) return choice.label;
  const cached = differences.get(choice);
  if (cached !== undefined) return cached;
  const common = new Map(commonTokens(choices));
  const result = tokenize(choice.text).filter(word => {
    const count = common.get(word) ?? 0;
    if (count) common.set(word, count - 1);
    return !count;
  }).join(", ") || choice.label;
  differences.set(choice, result);
  return result;
}

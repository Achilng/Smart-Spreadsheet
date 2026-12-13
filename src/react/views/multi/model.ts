export const dimensions = {
  positive: "正向",
  negative: "负面",
  sampler: "采样器",
  scale: "提示词强度",
  rescale: "引导重缩放",
};
export type Dim = keyof typeof dimensions;
export const keys = Object.keys(dimensions) as Dim[];
export type View = "table" | "facets" | "star" | "pair";
export const places = { rows: "行", cols: "列", switches: "切换", facets: "分面" };
export type Place = keyof typeof places;
export type Layout = Record<Place, Dim[]>;
export interface Settings {
  layout: Layout;
  view: View;
  artists: boolean;
  switches: Partial<Record<Dim, number>>;
  allowed: Partial<Record<Dim, Set<number>>>;
  hideEmpty: boolean;
  diff: boolean;
}
export type Snapshot = { rows: [number, number, number, number, number, number, number | null, number | null, number][]; texts: string[] };
export interface Choice {
  label: string;
  text: string;
  count: number;
  unknown?: boolean;
}
export interface Dataset {
  choices: Record<Dim, Choice[]>;
  ids: number[];
  values: Record<Dim, number[]>;
  index: Map<number, number>;
}
export interface Axis {
  dims: Dim[];
  items: number[][];
}
export interface Matrix {
  rows: Axis;
  cols: Axis;
  facets: Axis;
  cells: Map<string, number[]>;
  counts: Partial<Record<Dim, number[]>>;
  visible: number;
}
export const cellKey = (facet: number, row: number, col: number) => `${facet}:${row}:${col}`;
export interface Display {
  data: Dataset;
  label: (dim: Dim, value: number) => string;
  open: (ids: number[], index: number) => void;
}
export interface GridProps extends Display {
  stackRevision: number;
  setSize: (value: number) => void;
  matrix: Matrix;
  size: number;
  expanded: boolean;
  limited: boolean;
  selecting: boolean;
  onSelectEnd: () => void;
}
export interface ViewerActions {
  pickLabel?: string;
  pickDisabled?: boolean;
  locate: (id: number) => void;
  center: (id: number) => void;
  pick: (id: number) => void;
  pin: (id: number | null) => void;
  compare: (first: number, second: number) => void;
  base: number | null;
}
export interface PanelProps extends Display, ViewerActions {
  ids: number[];
  index: number;
  close: () => void;
}
export interface BaseProps extends Display, ViewerActions {
  id: number;
}
export interface PairProps extends Display {
  pair: [number | null, number | null];
  replace: (slot: 0 | 1) => void;
  back: () => void;
}
export interface StarProps extends Display {
  id: number | null;
  center: (id: number) => void;
  back: () => void;
  size: number;
}

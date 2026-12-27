import type { ComboSourceRow, StyleTestTaskItem, StyleTestTask } from "../api/combo-export.ts";
import { comboCellKey, type ComboColumn } from "./combo-export.ts";

export const samplers = [
  ["k_euler", "Euler"], ["k_euler_ancestral", "Euler A"], ["k_dpmpp_2s_ancestral", "DPM++ 2S A"],
  ["k_dpmpp_2m", "DPM++ 2M"], ["k_dpmpp_2m_sde", "DPM++ 2M SDE"], ["k_dpmpp_sde", "DPM++ SDE"], ["ddim_v3", "DDIM V3"],
] as const;
export const noises = ["karras", "native", "exponential", "polyexponential"];
export const numeric = [
  ["steps", "步数", 1, 50, 1], ["scale", "CFG", 0, 35, 0.1],
  ["rescale", "Rescale", 0, 1, 0.01], ["seed", "种子", 0, 4294967295, 1],
] as const;
export type Fields = Partial<Record<keyof StyleTestTaskItem["parameters"], string>>;
export type ParamsMode = "current" | "original" | "custom";
export type NegativeMode = StyleTestTask["negativeSource"];
export type PositiveMode = StyleTestTask["positiveSource"];

export function originalFields(row: ComboSourceRow): Fields {
  return { sampler: row.sampler ?? "", noise: row.noiseSchedule ?? "", steps: row.steps?.toString() ?? "",
    scale: row.scale ?? "", rescale: row.cfgRescale ?? "", seed: row.seed ?? "" };
}

function parameters(fields: Fields, id: number) {
  const p: StyleTestTaskItem["parameters"] = {};
  if (fields.sampler) {
    if (!samplers.some(([k]) => k === fields.sampler)) throw Error(`#${id} 的采样器不支持，请单独设置。`);
    p.sampler = fields.sampler;
  }
  if (fields.noise) {
    if (!noises.includes(fields.noise)) throw Error(`#${id} 的噪声表不支持，请单独设置。`);
    p.noise = fields.noise;
  }
  for (const [key, label, min, max, step] of numeric) {
    if (!fields[key]?.trim()) continue;
    const v = Number(fields[key]);
    if (!Number.isFinite(v) || v < min || v > max || (step === 1 && !Number.isInteger(v)))
      throw Error(`#${id} 的${label}请填 ${min}～${max}${step === 1 ? " 的整数" : ""}。`);
    p[key] = v;
  }
  return p;
}

export function stylePlan(rows: ComboSourceRow[], columns: ComboColumn[], checked: Set<string>,
  only: boolean, source: NegativeMode, custom: string, positiveSource: PositiveMode, customPositive: string,
  mode: ParamsMode, common: Fields, overrides: Record<number, Fields>, repeat: number) {
  const items: StyleTestTaskItem[] = [], seen = new Set<string>();
  let duplicates = 0, skipped = 0;
  function add(row: ComboSourceRow | null, negative: string, negativeName: string, fields: Fields) {
    const artist = row?.artists.trim() ?? "";
    const positive = positiveSource === "custom" ? customPositive.trim()
      : positiveSource === "artists" ? artist : row?.positivePrompt.trim() ?? "";
    const positiveName = positiveSource === "custom" ? "临时正面" : positiveSource === "artists" ? "画师串" : "原正面";
    const params = row ? parameters(fields, row.id) : {};
    if (repeat > 1 && params.seed) throw Error(`#${row?.id} 已固定种子。每组请选 1 张，或将种子设为 0 随机。`);
    const key = JSON.stringify([positive, negative.trim(), params]);
    if (seen.has(key)) { duplicates++; return; }
    if (items.length >= 10000) throw Error("最多导出 10000 组，请减少搭配。");
    seen.add(key);
    items.push({ name: row ? "#" + row.id : negativeName, positive, positiveName, artist, negative: negative.trim(), negativeName, parameters: params });
  }
  try {
    if (!only && positiveSource === "custom" && !customPositive.trim()) throw Error("请粘贴正面提示词。");
    if (source === "custom" && !custom.trim()) throw Error("请粘贴负面提示词。");
    const choices = source === "registered" ? columns : source === "custom"
      ? [{ name: "临时负面", text: custom, id: -1 }] : [{ name: "模型默认", text: "", id: -1 }];
    if (only && source !== "original") {
      for (const n of choices) add(null, n.text, n.name, {});
    } else for (const row of rows) {
      const fields = overrides[row.id] ?? (mode === "original" ? originalFields(row) : mode === "custom" ? common : {});
      if (source === "original") {
        if (!row.originalNegative.trim()) { skipped++; continue; }
        add(only ? null : row, row.originalNegative, "#" + row.id + " 原负面", fields);
      } else {
        const selected = choices.filter(n => source !== "registered" || checked.has(comboCellKey(row.id, n.id)));
        if (!selected.length) skipped++;
        for (const n of selected) add(row, n.text, n.name, fields);
      }
    }
    if (!items.length) throw Error(skipped ? "没有可导出的搭配，请检查原图负面或勾选项。" : "请先选择要导出的图片或负面。");
    if (items.length * repeat > 50000 || !Number.isInteger(repeat) || repeat < 1 || repeat > 50)
      throw Error("每组可出 1～50 张，总计不超过 50000 次。");
    const task: StyleTestTask = { format: "baibai-style-test", version: 2, kind: only ? "negatives" : "tasks",
      positiveSource, negativeSource: source, repeat: only ? 1 : repeat, items };
    return { task, duplicates, skipped };
  } catch (e) { return { error: (e as Error).message }; }
}

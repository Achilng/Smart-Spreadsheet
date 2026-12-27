import assert from "node:assert/strict";
import test from "node:test";

import { comboCellKey } from "../src/lib/features/combo-export.ts";
import { stylePlan, type Fields } from "../src/lib/features/style-test.ts";
import type { ComboSourceRow } from "../src/lib/api/combo-export.ts";

const row = (id: number, artists: string, negative: string, scale: string): ComboSourceRow => ({
  id, positivePrompt: "scene", artists, originalNegative: negative, sampler: "k_euler",
  noiseSchedule: "karras", steps: 24, scale, cfgRescale: "0", seed: "1234", groupId: null, tags: [],
});
const rows = [row(1, "watercolor", "text, logo", "4.5"), row(2, "pixel art", "blur, watermark", "6")];
const empty: Record<number, Fields> = {};
const original = (negative: "original" | "registered" | "default" | "custom" = "original", custom = "") =>
  stylePlan(rows, [], new Set(), false, negative, custom, "original", "", "original", {}, empty, 1);

test("exports per-artist original parameters and original negatives", () => {
  const result = original();
  assert.equal(result.task?.items.length, 2);
  assert.equal(result.task?.version, 2);
  assert.equal(result.task?.items[0].positive, "scene");
  assert.equal(result.task?.items[1].artist, "pixel art");
  assert.equal(result.task?.items[1].negative, "blur, watermark");
  assert.equal(result.task?.items[1].parameters.scale, 6);
});

test("keeps separate settings for the same artist string", () => {
  const duplicateArtists = [row(1, "watercolor", "text", "4.5"), row(2, "watercolor", "text", "6")];
  const result = stylePlan(duplicateArtists, [], new Set(), false, "original", "", "original", "", "original", {}, {}, 1);
  assert.equal(result.task?.items.length, 2);
  assert.deepEqual(result.task?.items.map(item => item.parameters.scale), [4.5, 6]);
});

test("combines only the checked registered negative with matching rows", () => {
  const columns = [{ id: 9, name: "清晰", text: "blur, logo" }];
  const result = stylePlan(rows, columns, new Set([comboCellKey(2, 9)]), false, "registered", "", "artists", "", "current", {}, empty, 1);
  assert.equal(result.task?.items.length, 1);
  assert.equal(result.task?.items[0].positive, "pixel art");
  assert.equal(result.task?.items[0].artist, "pixel art");
  assert.equal(result.task?.items[0].negative, "blur, logo");
});

test("exports default and temporary negative-only tasks without image rows", () => {
  for (const [source, custom, expected] of [["default", "", ""], ["custom", "noise, text", "noise, text"]] as const) {
    const result = stylePlan([], [], new Set(), true, source, custom, "original", "", "current", {}, empty, 1);
    assert.equal(result.task?.kind, "negatives");
    assert.equal(result.task?.items[0].negative, expected);
  }
});

test("rejects empty custom negatives, unsupported samplers, and unsafe repeat counts", () => {
  assert.match(stylePlan(rows, [], new Set(), false, "custom", " ", "original", "", "current", {}, empty, 1).error ?? "", /粘贴/);
  assert.match(stylePlan(rows, [], new Set(), false, "original", "", "custom", "same", "custom", {sampler: "bad"}, empty, 1).error ?? "", /采样器/);
  assert.match(stylePlan(rows, [], new Set(), false, "original", "", "custom", "same", "custom", { scale: "5" }, empty, 51).error ?? "", /1～50/);
});

test("supports one custom positive prompt and includes it in deduplication", () => {
  const result = stylePlan(rows, [], new Set(), false, "original", "", "custom", "same scene", "current", {}, empty, 1);
  assert.equal(result.task?.items.length, 2);
  assert.equal(result.task?.items[0].positive, "same scene");
  assert.equal(result.task?.items[1].positive, "same scene");
  assert.equal(result.task?.items[0].positiveName, "临时正面");
  assert.match(stylePlan(rows, [], new Set(), false, "original", "", "custom", " ", "current", {}, empty, 1).error ?? "", /正面/);
});

import { buildData, buildMatrix } from "./engine";
import type { Dataset, Matrix, Settings, Snapshot } from "./model";

export type Source = Snapshot & { presets: { name: string; text: string }[] };
export type Result = { data?: Dataset; matrix: Matrix };

let source: Source;
let data: Dataset | undefined;
let artists: boolean | undefined;

self.onmessage = ({ data: request }: MessageEvent<{ source?: Source; settings: Settings }>) => {
  if (request.source) source = request.source;
  const { settings } = request;
  const rebuild = !data || artists !== settings.artists;
  if (rebuild) {
    artists = settings.artists;
    data = buildData(source, artists, source.presets);
  }
  const result: Result = { data: rebuild ? data : undefined, matrix: buildMatrix(data!, settings) };
  self.postMessage(result);
};

import { useEffect, useMemo, useRef, useState } from "react";
import { buildData, buildMatrix } from "./engine";
import type { Dataset, Matrix, Settings } from "./model";
import type { Result, Source } from "./matrix.worker";

type Comparison = { data: Dataset; matrix: Matrix; settings: Settings };

export function useComparison(source: Source, settings: Settings) {
  const { layout, artists, switches, allowed, hideEmpty } = settings;
  const faceted = settings.view === "facets" && layout.facets.length > 0;
  const request = useMemo<Settings>(() => ({
    layout, artists, switches, allowed, hideEmpty, view: faceted ? "facets" : "table", diff: false,
  }), [layout, artists, switches, allowed, hideEmpty, faceted]);
  const [local, setLocal] = useState(() => source.rows.length < 5000 || typeof Worker === "undefined");
  const [result, setResult] = useState<Comparison>();
  const submit = useRef<(next: Settings) => void>(undefined);
  useEffect(() => {
    if (local) return;
    let worker: Worker;
    try {
      worker = new Worker(new URL("./matrix.worker.ts", import.meta.url), { type: "module" });
    } catch {
      setLocal(true);
      return;
    }
    let running: Settings | undefined;
    let pending: Settings | undefined;
    let data: Dataset | undefined;
    const fallback = () => {
      worker.terminate();
      setLocal(true);
    };
    const send = (next: Settings) => {
      if (running) {
        pending = next;
        return;
      }
      running = next;
      try {
        worker.postMessage({ source: data ? undefined : source, settings: next });
      } catch {
        fallback();
      }
    };
    worker.onerror = fallback;
    worker.onmessageerror = fallback;
    worker.onmessage = ({ data: response }: MessageEvent<Result>) => {
      data = response.data ?? data;
      const completed = running;
      running = undefined;
      if (pending) {
        const next = pending;
        pending = undefined;
        send(next);
      } else if (completed && data) {
        setResult({ data, matrix: response.matrix, settings: completed });
      }
    };
    submit.current = send;
    return () => {
      submit.current = undefined;
      worker.terminate();
    };
  }, [local, source]);
  useEffect(() => {
    if (local) return;
    const timer = window.setTimeout(() => submit.current?.(request), 0);
    return () => window.clearTimeout(timer);
  }, [local, request]);
  const data = useMemo(() => local ? buildData(source, artists, source.presets) : undefined, [local, source, artists]);
  const sync = useMemo(() => data && ({ data, matrix: buildMatrix(data, request), settings: request }), [data, request]);
  const current = sync ?? result;
  return { current, busy: current?.settings !== request };
}

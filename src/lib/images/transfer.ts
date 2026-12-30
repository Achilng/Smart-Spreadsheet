import { invoke, Resource } from "@tauri-apps/api/core";
import { binaryBuffer } from "./binary";

interface BufferEvent {
  additionalData?: { smartImage?: string };
  getBuffer(): ArrayBuffer;
}

interface EdgeBridge {
  addEventListener(type: "sharedbufferreceived", receive: (event: BufferEvent) => void): void;
  removeEventListener(type: "sharedbufferreceived", receive: (event: BufferEvent) => void): void;
  releaseBuffer?(data: ArrayBuffer): void;
}

export interface ImageTransfer { rid: number; size: number }
type Restart = { restartSize: number };
type Reply = ArrayBuffer | Restart | { shared: number };

export async function readImageChunk(rid: number, offset: number): Promise<Blob | Restart> {
  const chrome = (globalThis as { chrome?: { webview?: EdgeBridge } }).chrome;
  const view = chrome?.webview;
  const key = view?.releaseBuffer && globalThis.crypto?.randomUUID?.();
  let receive: ((event: BufferEvent) => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // WebView2 may deliver the buffer before the acknowledgement. Copy it to a Blob before releasing the mapping.
  const part = key && new Promise<Blob | null>(resolve => {
    receive = event => {
      if (event.additionalData?.smartImage !== key) return;
      let bytes: ArrayBuffer | undefined;
      try {
        bytes = event.getBuffer();
        resolve(new Blob([bytes]));
      } catch {
        resolve(null);
      } finally {
        if (bytes) view?.releaseBuffer?.(bytes);
      }
    };
    view?.addEventListener("sharedbufferreceived", receive);
  });
  try {
    const reply = await invoke<Reply>("read_image_chunk", { rid, offset, sharedKey: key });
    if ("restartSize" in reply) return reply;
    if (!("shared" in reply)) return new Blob([binaryBuffer(reply)]);
    if (!part) throw new Error("图片数据不完整");
    const timeout = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 10_000); });
    const bytes = await Promise.race([part, timeout]);
    if (!bytes || bytes.size !== reply.shared) throw new Error("图片数据不完整");
    return bytes;
  } finally {
    clearTimeout(timer);
    if (receive) view?.removeEventListener("sharedbufferreceived", receive);
  }
}

export async function readImage(
  command: string,
  args: Record<string, unknown>,
  label: string,
  ensureCurrent?: () => void,
): Promise<ArrayBuffer | Blob> {
  const data = await invoke<ArrayBuffer | ImageTransfer>(command, { ...args, supportsChunks: true });
  if (!("rid" in data)) return binaryBuffer(data);
  return readImageTransfer(data, label, ensureCurrent);
}

export async function readImageTransfer(
  data: ImageTransfer,
  label: string,
  ensureCurrent?: () => void,
): Promise<Blob> {
  try {
    let size = data.size, offset = 0;
    const parts: Blob[] = [];
    while (true) {
      ensureCurrent?.();
      if (!Number.isSafeInteger(size) || size <= 0) throw new Error(`${label}大小无效`);
      const chunk = await readImageChunk(data.rid, offset);
      if ("restartSize" in chunk) {
        parts.length = 0;
        offset = 0;
        size = chunk.restartSize;
        continue;
      }
      if (!chunk.size || chunk.size > size - offset) throw new Error(`${label}数据不完整`);
      parts.push(chunk);
      offset += chunk.size;
      if (offset === size) return new Blob(parts, { type: "image/png" });
    }
  } catch (error) {
    await new Resource(data.rid).close().catch(() => {});
    throw error;
  }
}

export async function imageBuffer(response: Promise<ArrayBuffer | Blob>): Promise<ArrayBuffer> {
  const data = await response;
  return data instanceof Blob ? data.arrayBuffer() : data;
}

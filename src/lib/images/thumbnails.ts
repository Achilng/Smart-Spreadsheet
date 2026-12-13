import { getRowThumbnail } from "../api";
import { invoke } from "@tauri-apps/api/core";
import { ImageLoader } from "./image-loader";

/** 全应用共享的缩略图加载器（队列限流 + LRU 缓存）。 */
export const thumbnails = new ImageLoader(getRowThumbnail, 6, 360, "image/png", "thumbnail");

type Pending = { id: number; resolve: (value: ArrayBuffer) => void; reject: (error: unknown) => void };

function batched(edge: 48 | 96) {
  let pending: Pending[] = [];
  async function send(requests: Pending[]) {
    try {
      const buffer = await invoke<ArrayBuffer>("get_multi_thumbnails", { ids: requests.map(item => item.id), edge });
      const view = new DataView(buffer);
      let offset = 0;
      for (const item of requests) {
        const length = view.getUint32(offset, true);
        offset += 4;
        if (offset + length > buffer.byteLength) throw new Error("缩略图数据不完整");
        if (length) item.resolve(buffer.slice(offset, offset + length));
        else item.reject(new Error("图片读取失败"));
        offset += length;
      }
    } catch (error) {
      requests.forEach(item => item.reject(error));
    }
  }
  return (id: number) => new Promise<ArrayBuffer>((resolve, reject) => {
    if (!pending.length) queueMicrotask(() => {
      const batch = pending;
      pending = [];
      for (let index = 0; index < batch.length; index += 4) void send(batch.slice(index, index + 4));
    });
    pending.push({ id, resolve, reject });
  });
}

export const overview = new ImageLoader(batched(48), 24, 2400, "image/png", "overview");
export const compact = new ImageLoader(batched(96), 16, 800, "image/png", "compact");

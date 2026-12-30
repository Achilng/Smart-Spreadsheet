import { invoke } from "@tauri-apps/api/core";
import { imageBuffer, readImage, readImageTransfer, type ImageTransfer } from "../images/transfer";
import type { TagSummary } from "./tags";

export interface MaterialVersion { id: number; name: string; text: string; hasImage: boolean }
export interface Material { id: number; title: string; text: string; tags: string[]; updatedAt: string; versions: MaterialVersion[] }
export interface MaterialVersionDraft { key: string; id: number | null; name: string; text: string; imagePath: string | null; imageSourceId: number | null }
export interface MaterialDraft { id: number | null; title: string; text: string; tags: string[]; imagePath: string | null; versions: MaterialVersionDraft[] }
export interface MetadataSection { id: string; label: string; text: string }
export interface MaterialInspection { title: string; preview: number[] | Blob; sections: MetadataSection[]; warning: string | null }
export const listMaterials = (search: string, tags: string[], untagged: boolean, offset: number) =>
  invoke<{ items: Material[]; total: number }>("list_materials", { search, tags, untagged, offset });
export const materialTagCounts = () => invoke<TagSummary[]>("material_tag_counts");
export const materialIdsForTag = (name: string) => invoke<number[]>("material_ids_for_tag", { name });
export const restoreMaterialTag = (name: string, ids: number[]) => invoke<void>("restore_material_tag", { name, ids });

type InspectionResponse = MaterialInspection & { previewTransfer?: ImageTransfer };

async function readInspection({ previewTransfer, ...inspection }: InspectionResponse): Promise<MaterialInspection> {
  if (previewTransfer) inspection.preview = await readImageTransfer(previewTransfer, "素材预览图");
  return inspection;
}

export async function inspectMaterialImage(path: string) {
  const result = await invoke<InspectionResponse>("inspect_material_image", { path, supportsChunks: true });
  return readInspection(result);
}

export async function inspectMaterialLibraryImage(rowId: number) {
  const { path, inspection } = await invoke<{ path: string; inspection: InspectionResponse }>(
    "inspect_material_library_image", { rowId, supportsChunks: true },
  );
  return { path, inspection: await readInspection(inspection) };
}

export const saveMaterial = (draft: MaterialDraft) => invoke<Material>("save_material", { draft });
export const deleteMaterial = (id: number) => invoke<void>("delete_material", { id });
export const materialImage = (id: number, thumbnail: boolean) =>
  imageBuffer(readImage("material_image", { id, thumbnail }, "素材封面"));
export const materialVersionImage = (id: number) =>
  imageBuffer(readImage("material_version_image", { id }, "素材版本封面"));

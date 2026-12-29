import { create } from "zustand";
import type { ViewMode } from "../../lib/utils/view-modes";

interface WorkspaceState {
  viewMode: ViewMode;
  detailOpen: boolean;
  galleryCardSize: number;
  galleryLabelsPinned: boolean;
  setView: (viewMode: ViewMode) => void;
  setDetailOpen: (detailOpen: boolean) => void;
  setSize: (value: number) => void;
}

export const useWorkspace = create<WorkspaceState>((set) => ({
  viewMode: "gallery", detailOpen: true, galleryCardSize: 190, galleryLabelsPinned: false,
  setView: viewMode => set({ viewMode }),
  setDetailOpen: detailOpen => set({ detailOpen }),
  setSize: value => set({ galleryCardSize: value }),
}));

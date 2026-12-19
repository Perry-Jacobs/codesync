"use client";

import { create } from "zustand";
import type { FileMeta, WorkspaceMode } from "@/lib/ws-protocol";
import { moveWorkspacePath } from "@/lib/workspace-paths";
import { languageFromPath } from "@/utils/language";

export interface OpenTab {
  fileId: string;
  path: string;
}

export type WorkspaceSavePhase =
  "idle" | "saving" | "success" | "partial" | "empty" | "failed";

export interface WorkspaceSaveState {
  phase: WorkspaceSavePhase;
  operationId: string | null;
  total: number;
  saved: number;
  failed: number;
  failures: Array<{ path: string; error: string }>;
}

interface WorkspaceState {
  files: FileMeta[];
  tabs: OpenTab[];
  activeFileId: string | null;
  mode: WorkspaceMode;
  rootName: string | null;
  /** True when the host has an active FileSystemDirectoryHandle. */
  hostFolderConnected: boolean;
  /** Bumped whenever the whole workspace is replaced (folder attach/detach). */
  revision: number;
  save: WorkspaceSaveState;
  setFiles(files: FileMeta[]): void;
  openFile(file: Pick<FileMeta, "fileId" | "path">): void;
  closeTab(fileId: string): void;
  setActive(fileId: string): void;
  closeOtherTabs(fileId: string): void;
  setMode(mode: WorkspaceMode, rootName: string | null): void;
  setHostFolderConnected(connected: boolean): void;
  setSaveState(save: WorkspaceSaveState): void;
  reset(files: FileMeta[], mode: WorkspaceMode, rootName: string | null): void;
  upsertMeta(meta: FileMeta): void;
  removePath(path: string): void;
  movePath(from: string, to: string, meta?: FileMeta): void;
  clear(): void;
}

const MAX_TABS = 8;

export const useWorkspaceStore = create<WorkspaceState>((set, get) => ({
  files: [],
  tabs: [],
  activeFileId: null,
  mode: "virtual",
  rootName: null,
  hostFolderConnected: false,
  revision: 0,
  save: {
    phase: "idle",
    operationId: null,
    total: 0,
    saved: 0,
    failed: 0,
    failures: [],
  },

  setFiles: (files) => {
    const byId = new Map(files.map((file) => [file.fileId, file]));
    const tabs = get()
      .tabs.filter((tab) => byId.has(tab.fileId))
      .map((tab) => {
        const file = byId.get(tab.fileId);
        return file && file.path !== tab.path
          ? { ...tab, path: file.path }
          : tab;
      });
    const active = get().activeFileId;
    set({
      files,
      tabs,
      activeFileId:
        active && byId.has(active) ? active : (tabs[0]?.fileId ?? null),
    });
  },

  openFile: (file) => {
    const { tabs } = get();
    if (tabs.some((tab) => tab.fileId === file.fileId)) {
      set({ activeFileId: file.fileId });
      return;
    }
    const nextTabs = [...tabs, { fileId: file.fileId, path: file.path }].slice(
      -MAX_TABS,
    );
    set({ tabs: nextTabs, activeFileId: file.fileId });
  },

  closeTab: (fileId) => {
    const { tabs, activeFileId } = get();
    const index = tabs.findIndex((tab) => tab.fileId === fileId);
    const nextTabs = tabs.filter((tab) => tab.fileId !== fileId);
    let nextActive = activeFileId;
    if (activeFileId === fileId) {
      nextActive =
        nextTabs[Math.max(0, index - 1)]?.fileId ?? nextTabs[0]?.fileId ?? null;
    }
    set({ tabs: nextTabs, activeFileId: nextActive });
  },

  setActive: (fileId) => set({ activeFileId: fileId }),
  closeOtherTabs: (fileId) => {
    const tab = get().tabs.find((entry) => entry.fileId === fileId);
    if (!tab) return;
    set({ tabs: [tab], activeFileId: fileId });
  },

  setMode: (mode, rootName) => set({ mode, rootName }),
  setHostFolderConnected: (hostFolderConnected) => set({ hostFolderConnected }),
  setSaveState: (save) => set({ save }),

  reset: (files, mode, rootName) =>
    set((state) => {
      // A host-folder reload gives every file a fresh id. Carry open tabs over
      // by path so the editor stays mounted and the user keeps their place.
      const fileByPath = new Map(
        files
          .filter((file) => file.kind === "file")
          .map((file) => [file.path, file.fileId]),
      );
      const activePath = state.tabs.find(
        (tab) => tab.fileId === state.activeFileId,
      )?.path;
      const seen = new Set<string>();
      const tabs: OpenTab[] = [];
      for (const tab of state.tabs) {
        const fileId = fileByPath.get(tab.path);
        if (!fileId || seen.has(fileId)) continue;
        seen.add(fileId);
        tabs.push({ fileId, path: tab.path });
      }
      const activeTab = activePath
        ? tabs.find((tab) => tab.path === activePath)
        : undefined;
      return {
        files,
        tabs,
        activeFileId: activeTab?.fileId ?? tabs[0]?.fileId ?? null,
        mode,
        rootName,
        revision: state.revision + 1,
      };
    }),

  upsertMeta: (meta) =>
    set((state) => {
      const index = state.files.findIndex(
        (file) => file.fileId === meta.fileId,
      );
      const files = [...state.files];
      if (index >= 0) files[index] = meta;
      else files.push(meta);
      files.sort((a, b) => a.path.localeCompare(b.path));
      const tabs = state.tabs.map((tab) =>
        tab.fileId === meta.fileId ? { ...tab, path: meta.path } : tab,
      );
      return { files, tabs };
    }),

  removePath: (path) =>
    set((state) => {
      const removed = state.files.filter(
        (file) => file.path === path || file.path.startsWith(`${path}/`),
      );
      const removedIds = new Set(removed.map((file) => file.fileId));
      const files = state.files.filter((file) => !removedIds.has(file.fileId));
      const tabs = state.tabs.filter((tab) => !removedIds.has(tab.fileId));
      const activeFileId =
        state.activeFileId && removedIds.has(state.activeFileId)
          ? (tabs[0]?.fileId ?? null)
          : state.activeFileId;
      return { files, tabs, activeFileId };
    }),

  movePath: (from, to, meta) =>
    set((state) => {
      const files = state.files.map((file) => {
        if (meta && file.fileId === meta.fileId) return { ...meta, path: to };
        const path = moveWorkspacePath(file.path, from, to);
        return path === file.path
          ? file
          : {
              ...file,
              path,
              lang:
                file.kind === "file"
                  ? meta?.fileId === file.fileId
                    ? meta.lang
                    : languageFromPath(path)
                  : file.lang,
            };
      });
      files.sort((a, b) => a.path.localeCompare(b.path));
      const tabs = state.tabs.map((tab) => {
        if (meta && tab.fileId === meta.fileId) return { ...tab, path: to };
        const path = moveWorkspacePath(tab.path, from, to);
        return path === tab.path ? tab : { ...tab, path };
      });
      return { files, tabs };
    }),

  clear: () =>
    set((state) => ({
      files: [],
      tabs: [],
      activeFileId: null,
      mode: "virtual",
      rootName: null,
      hostFolderConnected: false,
      revision: state.revision + 1,
      save: {
        phase: "idle",
        operationId: null,
        total: 0,
        saved: 0,
        failed: 0,
        failures: [],
      },
    })),
}));

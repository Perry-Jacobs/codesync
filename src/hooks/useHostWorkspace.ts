"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { del, get, set } from "idb-keyval";
import { toast } from "sonner";
import { useSession } from "@/components/providers/session-provider";
import { fsRequestBus } from "@/lib/buses";
import {
  buildSnapshot,
  ensurePermission,
  pickWorkspaceFolder,
  supportsFileSystemAccess,
} from "@/lib/fs/hostFs";
import { serveFsRequest } from "@/lib/fs/serveRequest";
import type { DirHandleLike } from "@/lib/fs/types";
import { useRoomStore } from "@/stores/room.store";
import { useWorkspaceStore } from "@/stores/workspace.store";

export interface HostWorkspaceApi {
  supported: boolean;
  connected: boolean;
  rootName: string | null;
  /** Folder remembered from a previous visit whose permission lapsed. */
  savedName: string | null;
  busy: boolean;
  connect(): Promise<void>;
  reconnect(): Promise<void>;
  disconnect(): Promise<void>;
}

const storageKey = (roomKey: string): string => `codesync:dir:${roomKey}`;
const idStorageKey = (roomKey: string): string => `codesync:dir-id:${roomKey}`;

function newWorkspaceId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `ws_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
}

/**
 * Host-only filesystem bridge. The host's chosen folder is the source of
 * truth: the gateway sends fs_request frames and this hook answers them.
 */
export function useHostWorkspace(roomKey: string): HostWorkspaceApi {
  const { send } = useSession();
  const self = useRoomStore((state) => state.self);
  const sessionEpoch = useRoomStore((state) => state.sessionEpoch);
  const hostFolderConnected = useWorkspaceStore(
    (state) => state.hostFolderConnected,
  );
  const setHostFolderConnected = useWorkspaceStore(
    (state) => state.setHostFolderConnected,
  );
  const isHost = self?.role === "HOST";

  const [rootName, setRootName] = useState<string | null>(null);
  const [savedName, setSavedName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const rootRef = useRef<DirHandleLike | null>(null);
  const savedRef = useRef<DirHandleLike | null>(null);
  const rootScopeRef = useRef<string | null>(null);
  /** Invalidates an in-flight attach when the user disconnects or scope changes. */
  const operationRef = useRef(0);
  const intentRef = useRef<"attach" | "disconnect">("disconnect");
  const scope = `${roomKey}:${sessionEpoch}`;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;

  const attach = useCallback(
    async (
      handle: DirHandleLike,
      prompt: boolean,
      workspaceId: string = newWorkspaceId(),
    ): Promise<boolean> => {
      const operation = ++operationRef.current;
      const attachScope = scopeRef.current;
      intentRef.current = "attach";
      const isCurrent = (): boolean =>
        operation === operationRef.current &&
        attachScope === scopeRef.current &&
        intentRef.current === "attach";
      const wasDisconnected = (): boolean =>
        (intentRef.current as "attach" | "disconnect") === "disconnect";
      const granted = await ensurePermission(handle, "readwrite", prompt);
      if (!isCurrent()) return false;
      if (!granted) {
        toast.error("Folder access was not granted");
        return false;
      }
      const snapshot = await buildSnapshot(handle);
      if (!isCurrent()) return false;
      // Persist the id before announcing the attach. A reload must reuse the
      // same identity or the gateway cannot tell that pending guest edits
      // belong to this folder and would discard them. Do this before flipping
      // the connected state so a failed storage write never leaves the UI
      // claiming a folder the gateway was never told about.
      try {
        await set(storageKey(roomKey), handle);
        await set(idStorageKey(roomKey), workspaceId);
      } catch (error) {
        if (isCurrent()) {
          rootRef.current = null;
          rootScopeRef.current = null;
          savedRef.current = null;
          setRootName(null);
          setSavedName(null);
          setHostFolderConnected(false);
        }
        throw error;
      }
      if (!isCurrent()) {
        // A disconnect raced the persistence; make sure the cancelled attach
        // does not resurrect the saved handle on the next visit.
        if (wasDisconnected()) {
          await del(storageKey(roomKey)).catch(() => undefined);
          await del(idStorageKey(roomKey)).catch(() => undefined);
        }
        return false;
      }
      rootRef.current = handle;
      rootScopeRef.current = attachScope;
      savedRef.current = handle;
      setRootName(handle.name);
      setSavedName(handle.name);
      setHostFolderConnected(true);
      send("fs_bridge_attach", {
        connected: true,
        rootName: handle.name,
        workspaceId,
        snapshot,
      });
      return true;
    },
    [roomKey, send, setHostFolderConnected],
  );

  const connect = useCallback(async (): Promise<void> => {
    if (!isHost) return;
    if (!supportsFileSystemAccess()) {
      toast.error("Folder access needs a Chromium browser (Chrome or Edge)");
      return;
    }
    setBusy(true);
    try {
      const handle = await pickWorkspaceFolder();
      if (!handle) return;
      const ok = await attach(handle, true);
      if (ok) {
        toast.success(
          `Connected “${handle.name}” — guests edit the real files`,
        );
      }
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Could not read that folder",
      );
    } finally {
      setBusy(false);
    }
  }, [attach, isHost]);

  const reconnect = useCallback(async (): Promise<void> => {
    setBusy(true);
    try {
      const handle =
        savedRef.current ??
        ((await get(storageKey(roomKey))) as DirHandleLike | undefined);
      if (!handle) {
        toast.error("No saved folder is available to reconnect");
        return;
      }
      savedRef.current = handle;
      const workspaceId = (await get(idStorageKey(roomKey))) as
        string | undefined;
      const ok = await attach(handle, true, workspaceId ?? newWorkspaceId());
      if (ok) toast.success(`Reconnected “${handle.name}”`);
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Could not reconnect that folder",
      );
    } finally {
      setBusy(false);
    }
  }, [attach, roomKey]);

  const disconnect = useCallback(async (): Promise<void> => {
    operationRef.current += 1;
    intentRef.current = "disconnect";
    rootRef.current = null;
    rootScopeRef.current = null;
    savedRef.current = null;
    setRootName(null);
    setSavedName(null);
    setHostFolderConnected(false);
    await del(storageKey(roomKey));
    await del(idStorageKey(roomKey));
    send("fs_bridge_attach", { connected: false, rootName: "", snapshot: [] });
    toast.message(
      "Local folder disconnected — the workspace stays in the room",
    );
  }, [roomKey, send, setHostFolderConnected]);

  // Restore a previously granted folder (permission may have expired).
  useEffect(() => {
    if (!isHost || !supportsFileSystemAccess()) return;
    let cancelled = false;
    void (async () => {
      try {
        const stored = (await get(storageKey(roomKey))) as
          DirHandleLike | undefined;
        if (!stored || cancelled) return;
        const granted = await ensurePermission(stored, "readwrite", false);
        if (cancelled) return;
        savedRef.current = stored;
        if (!granted) {
          setSavedName(stored.name);
          return;
        }
        const workspaceId = (await get(idStorageKey(roomKey))) as
          string | undefined;
        await attach(stored, false, workspaceId ?? newWorkspaceId());
      } catch {
        // A stale IndexedDB handle should never break the room.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [attach, isHost, roomKey]);

  // Never let a folder handle cross a room/session boundary.
  useEffect(() => {
    operationRef.current += 1;
    intentRef.current = "disconnect";
    rootRef.current = null;
    rootScopeRef.current = null;
    savedRef.current = null;
    setRootName(null);
    setSavedName(null);
    setHostFolderConnected(false);
  }, [roomKey, sessionEpoch, setHostFolderConnected]);

  // A late attach finishing after unmount must not announce a bridge nobody
  // is listening for. Do not send a detach here (see note above).
  useEffect(
    () => () => {
      operationRef.current += 1;
      intentRef.current = "disconnect";
    },
    [],
  );

  // Do not announce a detach when this hook unmounts. A page reload unmounts
  // it before the gateway's debounced host-disk write has fired; sending
  // `connected: false` here made the gateway reset the workspace immediately
  // and discard the guest's last edits. The socket close already schedules a
  // 30s host-detach grace, so a reload can reattach and flush the pending
  // write, while a host that truly goes away still releases the workspace.

  // Answer disk requests from the gateway.
  useEffect(() => {
    if (!isHost) return;
    return fsRequestBus.on((request) => {
      if (rootScopeRef.current !== scopeRef.current) return;
      void serveFsRequest(rootRef.current, request, send);
    });
  }, [isHost, send]);

  return {
    supported: supportsFileSystemAccess(),
    connected: hostFolderConnected && rootName !== null,
    rootName,
    savedName,
    busy,
    connect,
    reconnect,
    disconnect,
  };
}

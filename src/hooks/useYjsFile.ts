"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type * as Y from "yjs";
import { useSession } from "@/components/providers/session-provider";
import { yjsBus } from "@/lib/buses";
import {
  acquireClientDoc,
  applyRemoteUpdate,
  encodeDiffFromVector,
  encodeFullState,
  encodeStateVector,
  releaseClientDoc,
} from "@/lib/yjs/client";
import { useRoomStore } from "@/stores/room.store";
import { useWorkspaceStore } from "@/stores/workspace.store";

export interface YjsFileHandle {
  doc: Y.Doc | null;
  text: Y.Text | null;
  synced: boolean;
}

interface DocState {
  fileId: string;
  doc: Y.Doc;
}

/**
 * Owns the client-side Y.Doc for the active file:
 *  - restores cached state after tab switches
 *  - streams local edits to the gateway
 *  - asks for a state diff on every (re)connect so nothing is lost
 *  - applies remote updates off the shared bus
 */
export function useYjsFile(
  fileId: string | null,
  canEdit: boolean,
): YjsFileHandle {
  const { send } = useSession();
  const status = useRoomStore((state) => state.status);
  const connection = useRoomStore((state) => state.connection);
  const [state, setState] = useState<DocState | null>(null);
  const [synced, setSynced] = useState(false);
  const warnedOversizeRef = useRef(false);
  const syncResponseRef = useRef(false);
  const workspaceRevision = useWorkspaceStore((state) => state.revision);

  useEffect(() => {
    if (!fileId) return;
    // A workspace reset replaces every gateway document (host folder attach or
    // reload), so a cached document must never be reused across revisions.
    const doc = acquireClientDoc(fileId);
    setState({ fileId, doc });
    setSynced(false);
    warnedOversizeRef.current = false;
    return () => {
      releaseClientDoc(fileId);
    };
  }, [fileId, workspaceRevision]);

  const doc = state && state.fileId === fileId ? state.doc : null;
  const text = useMemo(() => doc?.getText("content") ?? null, [doc]);

  // Local edits -> gateway.
  useEffect(() => {
    if (!doc || !fileId || !canEdit) return;
    const onUpdate = (update: Uint8Array, origin: unknown): void => {
      if (origin === "remote") return;
      if (update.length <= 2) return;
      try {
        send("yjs_update", { fileId, update: toBase64(update) });
      } catch (error) {
        reportOversize(error, warnedOversizeRef);
      }
    };
    doc.on("update", onUpdate);
    return () => doc.off("update", onUpdate);
  }, [canEdit, doc, fileId, send]);

  // Remote edits <- gateway.
  useEffect(() => {
    if (!doc || !fileId) return;
    return yjsBus.on((event) => {
      if (event.fileId !== fileId) return;
      applyRemoteUpdate(doc, event.update);
      setSynced(true);
      // A vector or a snapshot marks a reply to our sync request. Live diffs
      // are also delivered as yjs_sync, so they must not count as the reply.
      if (event.stateVector || event.kind === "snapshot") {
        syncResponseRef.current = true;
      }
      if (!canEdit) return;
      try {
        // Push only operations the server has not seen. This replaces the old
        // full-state resend on reconnect, which retransmitted the whole
        // document even when the client had no offline edits. Older gateways
        // that do not send a vector fall back to a full state.
        const outgoing = event.stateVector
          ? encodeDiffFromVector(doc, event.stateVector)
          : event.kind === "snapshot"
            ? encodeFullState(doc)
            : "";
        if (outgoing.length > 8) {
          send("yjs_update", { fileId, update: outgoing });
        }
      } catch (error) {
        reportOversize(error, warnedOversizeRef);
      }
    });
  }, [canEdit, doc, fileId, send]);

  // Full state + diff request on first open and after every reconnect.
  useEffect(() => {
    if (!doc || !fileId) return;
    if (status !== "admitted" || connection !== "open") return;
    // Ask for the authoritative diff first. The sync response carries the
    // server's state vector, and the yjsBus handler above then sends only the
    // client's unsynced operations. Read-only participants never send either.
    syncResponseRef.current = false;
    try {
      send("yjs_sync_request", { fileId, stateVector: encodeStateVector(doc) });
    } catch (error) {
      reportOversize(error, warnedOversizeRef);
      return;
    }
    // Gateways before the state-vector handshake answer with a plain diff.
    // They still need the client's offline edits, so fall back to one full
    // state if no vector/snapshot reply arrives. A late reply is harmless:
    // duplicate Yjs updates are idempotent.
    const fallback = setTimeout(() => {
      if (syncResponseRef.current || !canEdit) return;
      try {
        const full = encodeFullState(doc);
        if (full.length > 8) send("yjs_update", { fileId, update: full });
      } catch (error) {
        reportOversize(error, warnedOversizeRef);
      }
    }, 2000);
    return () => clearTimeout(fallback);
  }, [canEdit, doc, fileId, status, connection, send]);

  return { doc, text, synced };
}

/** Surfaces an oversized-document failure once instead of throwing inside a Yjs observer. */
function reportOversize(error: unknown, warned: { current: boolean }): void {
  const oversized =
    error instanceof Error && error.message.includes("too large");
  if (!oversized) return;
  if (!warned.current) {
    warned.current = true;
    toast.error("This file is too large to sync", {
      description:
        "Your edits are still local, but they cannot be shared until the file is smaller.",
    });
  }
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

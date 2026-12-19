import type {
  ClientPayloads,
  FileMeta,
  WorkspaceMode,
} from "@/lib/ws-protocol";
import { hasCapability } from "@/lib/acl";
import { languageFromPath } from "@/utils/language";
import {
  createFileIfAbsent,
  getFileById,
  getFileByPath,
  getParticipant,
  listFiles,
  removeFile,
  renameFiles,
  replaceFiles,
  updateRoom,
  upsertFile,
  withRoomLock,
} from "../../rooms/repository";
import { newId } from "../../rooms/tokens";
import type { ParticipantRecord, RoomRecord } from "../../rooms/types";
import { WsError } from "../../errors";
import { createLogger } from "../../logger";
import {
  clearFileSubscriptions,
  clearRoomFileSubscriptions,
  emit,
  sendToParticipant,
} from "../broadcast";
import type { SocketContext } from "../connection";
import { openFile, requireRoom } from "./code";
import {
  acceptFsResponse,
  createFsRequest,
  nextRequestId,
  publishFsResponse,
  type FsResponse,
} from "../../fs/pending";
import { clearRoomDocs, deleteDoc } from "../../yjs/store";
import { cancelWritebacks, flushPendingWritebacks, resumeWritebacks } from "../../fs/writeback";
import { forgetFile, clearRoomPresence } from "../presence-store";
import {
  moveWorkspacePath,
  workspaceMoveConflict,
  workspacePathConflict,
} from "@/lib/workspace-paths";

const log = createLogger({ scope: "fs" });
const MAX_FILES = 600;

async function hostRecord(room: RoomRecord): Promise<ParticipantRecord> {
  const host = await getParticipant(room.id, room.hostParticipantId);
  if (!host?.socketId) {
    throw new WsError(
      "FS_NOT_CONNECTED",
      "The host is offline or has not connected a folder",
    );
  }
  return host;
}

async function requestHost(
  room: RoomRecord,
  op: "read" | "write" | "delete" | "mkdir" | "create" | "rename",
  path: string,
  extra: { fileId?: string; toPath?: string; content?: string } = {},
  requesterSocketId: string | null = null,
): Promise<FsResponse> {
  const host = await hostRecord(room);
  const requestId = nextRequestId();
  const request = await createFsRequest(
    {
      roomId: room.id,
      requesterSocketId,
      targetSocketId: host.socketId as string,
      hostParticipantId: host.id,
      op,
    },
    requestId,
    8000,
  );
  sendToParticipant(room.id, host.id, "fs_request", {
    requestId,
    op,
    path,
    fileId: extra.fileId,
    toPath: extra.toPath,
    content: extra.content,
  });
  return request.response;
}

function requireWriteAccess(participant: ParticipantRecord): void {
  if (!hasCapability(participant, "file_write")) {
    throw new WsError("FORBIDDEN", "The host hasn't granted edit access");
  }
}

export async function handleFileOp(
  ctx: SocketContext,
  data: ClientPayloads["file_op"],
): Promise<void> {
  const { room, participant } = await requireRoom(ctx);

  if (data.op === "open") {
    await openFile(ctx, data);
    return;
  }

  requireWriteAccess(participant);
  const files = await listFiles(room.id);

  if (data.op === "create" || data.op === "mkdir") {
    if (files.length >= MAX_FILES)
      throw new WsError("CONFLICT", "Workspace file limit reached");
    const conflict = workspacePathConflict(files, data.path, {
      allowImplicitDirectory: data.op === "mkdir",
    });
    if (conflict) throw new WsError("CONFLICT", conflict);
    if (room.workspaceMode === "local-fs") {
      const ack = await requestHost(
        room,
        data.op === "mkdir" ? "mkdir" : "create",
        data.path,
        {},
        ctx.id,
      );
      if (!ack.ok)
        throw new WsError(
          "CONFLICT",
          ack.error ?? "The host could not create that entry",
        );
    }
    const kind = data.op === "mkdir" ? "dir" : "file";
    const meta: FileMeta = {
      fileId: newId("f"),
      path: data.path,
      kind,
      size: 0,
      mtime: Date.now(),
      lang: kind === "file" ? languageFromPath(data.path) : "plaintext",
    };
    // The pre-check against a stale `files` snapshot is not enough: two
    // concurrent creates of the same path must not both land. The Lua script
    // re-checks and writes atomically.
    const created = await createFileIfAbsent(room.id, meta);
    if (!created)
      throw new WsError(
        "CONFLICT",
        "That path was just created by someone else",
      );
    emit(room.id, "file_changed", { op: data.op, path: meta.path, meta }, {});
    log.info("entry created", {
      roomId: room.id,
      path: meta.path,
      op: data.op,
    });
    return;
  }

  const file = data.fileId
    ? await getFileById(room.id, data.fileId)
    : await getFileByPath(room.id, data.path);
  if (!file) throw new WsError("CONFLICT", "Entry not found");

  if (data.op === "rename" || data.op === "move") {
    const op = data.op;
    const toPath = data.toPath?.trim();
    if (!toPath)
      throw new WsError("INVALID_MESSAGE", "Missing destination path");
    if (toPath === file.path) return;
    const conflict = workspaceMoveConflict(files, file.path, toPath, file.kind);
    if (conflict) throw new WsError("CONFLICT", conflict);

    // Re-read the tree and mutate under the room lock: the `files` snapshot
    // above may be seconds old by the time the host confirms the disk rename.
    await withRoomLock(room.id, async () => {
      const current = await listFiles(room.id);
      const source = data.fileId
        ? current.find((entry) => entry.fileId === data.fileId)
        : current.find((entry) => entry.path === file.path);
      if (!source) throw new WsError("CONFLICT", "Entry no longer exists");
      if (toPath === source.path) return;
      const freshConflict = workspaceMoveConflict(
        current,
        source.path,
        toPath,
        source.kind,
      );
      if (freshConflict) throw new WsError("CONFLICT", freshConflict);

      if (room.workspaceMode === "local-fs") {
        const ack = await requestHost(
          room,
          "rename",
          source.path,
          { toPath },
          ctx.id,
        );
        if (!ack.ok)
          throw new WsError(
            "CONFLICT",
            ack.error ?? "The host could not rename that entry",
          );
      }

      const affected = current.filter(
        (entry) =>
          entry.path === source.path ||
          (source.kind === "dir" &&
            entry.path.startsWith(`${source.path}/`)),
      );
      const movedEntries = affected.map((entry) => {
        const nextPath = moveWorkspacePath(entry.path, source.path, toPath);
        const moved: FileMeta = {
          ...entry,
          path: nextPath,
          lang:
            entry.kind === "file" ? languageFromPath(nextPath) : "plaintext",
          mtime: Date.now(),
        };
        return { from: entry.path, file: moved };
      });
      const applied = await renameFiles(room.id, movedEntries);
      if (!applied) {
        // Another gateway took the destination after the host renamed the
        // disk entry. Put the host tree back so metadata and disk stay in
        // step, then report the conflict to the user.
        if (room.workspaceMode === "local-fs") {
          await requestHost(
            room,
            "rename",
            toPath,
            { toPath: source.path },
            null,
          ).catch(() => null);
        }
        throw new WsError(
          "CONFLICT",
          "That path was just taken by someone else",
        );
      }
      const moved = movedEntries.find(
        (entry) => entry.from === source.path,
      )?.file;
      if (!moved)
        throw new WsError("INTERNAL", "Could not move workspace entry");
      emit(
        room.id,
        "file_changed",
        { op, path: source.path, toPath, meta: moved },
        {},
      );
    });
    return;
  }

  if (data.op === "delete") {
    // Resolve the target and remove every affected entry under the room lock.
    // A directory listing fetched before the host round-trip can miss files
    // created inside the directory while the delete was in flight.
    await withRoomLock(room.id, async () => {
      const current = await listFiles(room.id);
      const target = data.fileId
        ? current.find((entry) => entry.fileId === data.fileId)
        : current.find((entry) => entry.path === file.path);
      if (!target) return;
      if (room.workspaceMode === "local-fs") {
        const ack = await requestHost(room, "delete", target.path, {}, ctx.id);
        if (!ack.ok)
          throw new WsError(
            "CONFLICT",
            ack.error ?? "The host could not delete that entry",
          );
      }
      const doomed =
        target.kind === "dir"
          ? current.filter(
              (entry) =>
                entry.path === target.path ||
                entry.path.startsWith(`${target.path}/`),
            )
          : [target];
      for (const entry of doomed) {
        clearFileSubscriptions(room.id, entry.fileId);
        forgetFile(room.id, entry.fileId);
        if (entry.kind === "file") await deleteDoc(room.id, entry.fileId);
        await removeFile(room.id, entry.path);
      }
      emit(
        room.id,
        "file_changed",
        { op: "delete", path: target.path },
        {},
      );
    });
    return;
  }

  throw new WsError("INVALID_MESSAGE", "Unsupported file operation");
}

/**
 * Drops a local-fs workspace when its host is gone and returns the room to a
 * virtual workspace. Host-backed content cannot be served by anyone else, so
 * leaving guests pointed at it only produces permanent FS timeouts.
 */
export async function detachLocalWorkspace(room: RoomRecord): Promise<void> {
  clearRoomFileSubscriptions(room.id);
  const previous = await listFiles(room.id);
  try {
    // Suspend new writebacks and drain ones already sent to the host before
    // dropping the documents they belong to.
    await cancelWritebacks(room.id);
    await clearRoomDocs(room.id);
    clearRoomPresence(room.id);
    await replaceFiles(room.id, []);
    await updateRoom(room.id, {
      workspaceMode: "virtual",
      rootName: null,
      workspaceId: null,
    });
    emit(
      room.id,
      "workspace_reset",
      { files: [], rootName: null, mode: "virtual" },
      {},
    );
    log.info("workspace detached without host", {
      roomId: room.id,
      removedEntries: previous.length,
    });
  } finally {
    resumeWritebacks(room.id);
  }
}

export async function handleBridgeAttach(
  ctx: SocketContext,
  data: ClientPayloads["fs_bridge_attach"],
): Promise<void> {
  const { room, participant } = await requireRoom(ctx);
  if (room.hostParticipantId !== participant.id) {
    throw new WsError("FORBIDDEN", "Only the host can connect a local folder");
  }

  if (!data.connected) {
    clearRoomFileSubscriptions(room.id);
    const previous = await listFiles(room.id);
    const nextMode: WorkspaceMode = "virtual";
    try {
      await cancelWritebacks(room.id);
      await updateRoom(room.id, {
        workspaceMode: nextMode,
        rootName: null,
        workspaceId: null,
      });
      await clearRoomDocs(room.id);
      clearRoomPresence(room.id);
      await replaceFiles(room.id, []);
      emit(
        room.id,
        "workspace_reset",
        {
          files: [],
          rootName: null,
          mode: nextMode,
        },
        {},
      );
      log.info("workspace detached", {
        roomId: room.id,
        removedEntries: previous.length,
      });
    } finally {
      resumeWritebacks(room.id);
    }
    return;
  }

  const snapshot = data.snapshot.slice(0, MAX_FILES);
  const rootName = data.rootName.slice(0, 120) || "Local folder";
  const workspaceId = data.workspaceId ?? null;
  const sameWorkspace =
    room.workspaceMode === "local-fs" &&
    (room.workspaceId && workspaceId
      ? room.workspaceId === workspaceId
      : room.rootName === rootName);
  // A folder attach starts a new workspace generation. Fresh file ids keep
  // stale clients from merging their previous Yjs history into the documents
  // that are about to be seeded from disk (which would duplicate file text).
  const nextFiles: FileMeta[] = snapshot.map((entry) => {
    return {
      fileId: newId("f"),
      path: entry.path,
      kind: entry.kind,
      size: entry.size,
      mtime: entry.mtime,
      lang: entry.kind === "file" ? languageFromPath(entry.path) : "plaintext",
    };
  });

  try {
    if (sameWorkspace) {
      const failures = await flushPendingWritebacks(room.id);
      if (failures.length > 0) {
        throw new WsError(
          "FS_TIMEOUT",
          "Could not save pending edits before reconnecting the folder",
        );
      }
    }
    // Invalidate any writeback queued while the flush above ran, and wait for
    // requests already sent to the host before replacing the workspace.
    await cancelWritebacks(room.id);

    // Disk becomes the source of truth: invalidate subscriptions, drop cached
    // Yjs docs, and reseed lazily.
    clearRoomFileSubscriptions(room.id);
    clearRoomPresence(room.id);
    await clearRoomDocs(room.id);
    await replaceFiles(room.id, nextFiles);
    await updateRoom(room.id, {
      workspaceMode: "local-fs",
      rootName,
      workspaceId,
    });

    emit(
      room.id,
      "workspace_reset",
      { files: nextFiles, rootName: data.rootName, mode: "local-fs" },
      {},
    );
    log.info("workspace attached", {
      roomId: room.id,
      files: nextFiles.length,
    });
  } finally {
    resumeWritebacks(room.id);
  }
}

export async function handleFsFileContent(
  ctx: SocketContext,
  data: ClientPayloads["fs_file_content"],
): Promise<void> {
  const { room, participant } = await requireRoom(ctx);
  if (room.hostParticipantId !== participant.id) {
    throw new WsError(
      "FORBIDDEN",
      "Only the host may answer filesystem requests",
    );
  }
  const response: FsResponse = {
    ok: true,
    content: data.content,
    mtime: data.mtime,
  };
  const accepted = await acceptFsResponse(
    data.requestId,
    room.id,
    participant.id,
    ctx.id,
    response,
  );
  if (!accepted) {
    log.warn("unmatched read response", { requestId: data.requestId });
    return;
  }
  publishFsResponse(room.id, data.requestId, response);
  const file = await getFileById(room.id, data.fileId);
  if (file) {
    await upsertFile(room.id, {
      ...file,
      // Sizes are reported in bytes; string .length would misreport every
      // multibyte (non-ASCII) file.
      size: Buffer.byteLength(data.content, "utf8"),
      mtime: data.mtime,
    });
  }
}

export async function handleFsAck(
  ctx: SocketContext,
  data: ClientPayloads["fs_ack"],
): Promise<void> {
  const { room, participant } = await requireRoom(ctx);
  if (room.hostParticipantId !== participant.id) {
    throw new WsError(
      "FORBIDDEN",
      "Only the host may answer filesystem requests",
    );
  }
  const response: FsResponse = {
    ok: data.ok,
    error: data.error,
  };
  const accepted = await acceptFsResponse(
    data.requestId,
    room.id,
    participant.id,
    ctx.id,
    response,
  );
  if (!accepted) {
    log.warn("unmatched fs ack", { requestId: data.requestId });
    return;
  }
  publishFsResponse(room.id, data.requestId, response);

  if (data.ok && data.fileId) {
    const file = await getFileById(room.id, data.fileId);
    if (file) await upsertFile(room.id, { ...file, mtime: Date.now() });
  }
}

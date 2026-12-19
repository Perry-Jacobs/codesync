import {
  MAX_YJS_PAYLOAD_CHARS,
  MAX_YJS_UPDATE_BYTES,
  type ClientPayloads,
} from "@/lib/ws-protocol";
import { hasCapability } from "@/lib/acl";
import {
  getFileById,
  getFileByPath,
  getParticipant,
  getRoom,
  updateParticipant,
} from "../../rooms/repository";
import type { FileMeta } from "@/lib/ws-protocol";
import type { ParticipantRecord, RoomRecord } from "../../rooms/types";
import { toWireParticipant } from "../../rooms/types";
import { WsError } from "../../errors";
import {
  emit,
  fileSubscribers,
  sendToParticipant,
  subscribeFile,
  unsubscribeFile,
} from "../broadcast";
import type { SocketContext } from "../connection";
import {
  acquireDoc,
  applyDocSnapshot,
  applyUpdate,
  deleteDoc,
  discardDoc,
  encodeDiff,
  encodeSnapshot,
  encodeVector,
  flushDoc,
  loadDocSnapshot,
  seedDoc,
} from "../../yjs/store";
import { getRedis, keys } from "@/lib/redis";
import { createFsRequest, nextRequestId } from "../../fs/pending";
import { scheduleWriteback } from "../../fs/writeback";
import { createLogger } from "../../logger";
import { presenceForFile, recordPresence } from "../presence-store";

const log = createLogger({ scope: "presence" });

interface SessionContext {
  room: RoomRecord;
  participant: ParticipantRecord;
}

/** Async guard so two sockets opening the same cold file don't race the seed. */
const fileLocks = new Map<string, Promise<unknown>>();

async function withFileLock<T>(
  key: string,
  task: () => Promise<T>,
): Promise<T> {
  const previous = fileLocks.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  fileLocks.set(key, tail);
  try {
    return await run;
  } finally {
    if (fileLocks.get(key) === tail) fileLocks.delete(key);
  }
}

export async function requireRoom(ctx: SocketContext): Promise<SessionContext> {
  if (!ctx.roomId || !ctx.participant)
    throw new WsError("UNAUTHENTICATED", "Join a room first");
  const room = await getRoom(ctx.roomId);
  if (!room) throw new WsError("ROOM_NOT_FOUND", "Room no longer exists");
  if (room.status === "ended")
    throw new WsError("ROOM_ENDED", "The session has ended");
  const participant = await getParticipant(room.id, ctx.participant.id);
  if (!participant || participant.state !== "ADMITTED")
    throw new WsError("NOT_ADMITTED", "You are not admitted to this room");
  if (participant.socketId !== ctx.id)
    throw new WsError("FORBIDDEN", "This connection is no longer authorized");
  ctx.participant = participant;
  return { room, participant };
}

async function resolveFile(
  roomId: string,
  fileId: string | undefined,
  path: string,
): Promise<FileMeta> {
  const file = fileId
    ? await getFileById(roomId, fileId)
    : await getFileByPath(roomId, path);
  if (file && file.kind === "file") return file;
  // A host reload replaces every file id. If an open request for the previous
  // id arrives after the replacement, resolve the same path to the new entry
  // instead of surfacing a stale-workspace error.
  const byPath = path ? await getFileByPath(roomId, path) : null;
  if (byPath && byPath.kind === "file") return byPath;
  throw new WsError("CONFLICT", "File not found in this workspace");
}

async function seedFromDisk(
  room: RoomRecord,
  file: FileMeta,
  ctx: SocketContext,
): Promise<void> {
  const host = await getParticipant(room.id, room.hostParticipantId);
  if (!host?.socketId) {
    throw new WsError(
      "FS_NOT_CONNECTED",
      "The host has not connected a local folder",
    );
  }
  const requestId = nextRequestId();
  const request = await createFsRequest(
    {
      roomId: room.id,
      requesterSocketId: ctx.id,
      targetSocketId: host.socketId,
      hostParticipantId: host.id,
      op: "read",
    },
    requestId,
    8000,
  );
  sendToParticipant(room.id, host.id, "fs_request", {
    requestId,
    op: "read",
    fileId: file.fileId,
    path: file.path,
  });
  const result = await request.response;
  if (!result.ok || typeof result.content !== "string") {
    throw new WsError(
      "FS_TIMEOUT",
      result.error ?? "Could not read the file from the host",
    );
  }
  await seedDoc(room.id, file.fileId, result.content, ctx.id);
}

async function deliverSnapshot(
  ctx: SocketContext,
  room: RoomRecord,
  file: FileMeta,
): Promise<void> {
  const snapshot = encodeSnapshot(room.id, file.fileId);
  if (!snapshot) throw new WsError("INTERNAL", "Document unavailable");
  const update = Buffer.from(snapshot).toString("base64");
  if (update.length > MAX_YJS_PAYLOAD_CHARS) {
    throw new WsError(
      "PAYLOAD_TOO_LARGE",
      "This file is too large to sync; reduce its size before opening it",
    );
  }
  ctx.send("yjs_sync", {
    fileId: file.fileId,
    update,
    kind: "snapshot",
    stateVector: encodeStateVectorBase64(room.id, file.fileId),
  });
}

/**
 * Sends the last known cursor, selection and viewport of every other editor in
 * this file. Without it a late joiner sees no collaborator cursor until that
 * collaborator happens to move again.
 */
function replayFilePresence(
  ctx: SocketContext,
  room: RoomRecord,
  fileId: string,
): void {
  for (const presence of presenceForFile(
    room.id,
    fileId,
    ctx.participant?.id ?? "",
  )) {
    if (presence.cursor) {
      ctx.send("cursor", {
        participantId: presence.participantId,
        fileId,
        line: presence.cursor.line,
        column: presence.cursor.column,
        topLine: presence.cursor.topLine,
      });
    }
    if (presence.selection) {
      ctx.send("selection", {
        participantId: presence.participantId,
        fileId,
        ranges: presence.selection,
      });
    }
    if (presence.viewport !== undefined) {
      ctx.send("viewport", {
        participantId: presence.participantId,
        fileId,
        topLine: presence.viewport,
      });
    }
  }
}

/**
 * Acquire a document and, for a cold local-fs file, seed it from the host's
 * disk. A failed read must not leave an empty document behind: otherwise the
 * next open sees `created === false` and serves empty content forever.
 */
const SEED_LOCK_TTL_MS = 15_000;
const SEED_WAIT_MS = 12_000;

async function releaseSeedLock(
  redis: ReturnType<typeof getRedis>,
  lockKey: string,
  token: string,
): Promise<void> {
  try {
    await redis.eval(
      `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end`,
      1,
      lockKey,
      token,
    );
  } catch {
    // The lock has a TTL; a failed release only delays the next attempt.
  }
}

async function acquireSeededDoc(
  room: RoomRecord,
  file: FileMeta,
  ctx: SocketContext,
): Promise<void> {
  const { created } = await acquireDoc(room.id, file.fileId, ctx.id);
  if (!created || room.workspaceMode !== "local-fs") return;

  // The in-process lock only serializes sockets on this gateway. Two gateways
  // can both see a cold document, read the same disk file, and seed two Yjs
  // histories with different client ids, which duplicates the text when the
  // snapshots merge. A short Redis lock elects one seeder; the others wait for
  // its published snapshot.
  const redis = getRedis();
  const lockKey = keys.seedLock(room.id, file.fileId);
  const token = crypto.randomUUID();
  const deadline = Date.now() + SEED_WAIT_MS;
  let seeded = false;
  try {
    for (;;) {
      const existing = await loadDocSnapshot(room.id, file.fileId);
      if (existing) {
        applyDocSnapshot(room.id, file.fileId, existing);
        return;
      }
      const acquired = await redis.set(
        lockKey,
        token,
        "PX",
        SEED_LOCK_TTL_MS,
        "NX",
      );
      if (acquired) {
        try {
          // The previous holder may have published between the check and SET.
          const raced = await loadDocSnapshot(room.id, file.fileId);
          if (raced) {
            applyDocSnapshot(room.id, file.fileId, raced);
            return;
          }
          await seedFromDisk(room, file, ctx);
          await flushDoc(room.id, file.fileId);
          seeded = true;
          return;
        } catch (error) {
          // Only delete the snapshot when this gateway still owns the seed
          // lock and nobody published a valid snapshot in the meantime. A
          // seed timeout or an expired lock must not erase another gateway's
          // already-seeded document.
          try {
            const existing = await loadDocSnapshot(room.id, file.fileId);
            if (existing) {
              applyDocSnapshot(room.id, file.fileId, existing);
            } else {
              const owner = await redis.get(lockKey);
              if (owner === token) await deleteDoc(room.id, file.fileId);
            }
          } catch {
            // Best effort: the lock TTL and the next open recover.
          }
          throw error;
        } finally {
          await releaseSeedLock(redis, lockKey, token);
        }
      }
      if (Date.now() >= deadline) {
        throw new WsError(
          "FS_NOT_CONNECTED",
          "Timed out waiting for the host to load this document",
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } catch (error) {
    // Never leave an empty in-memory document behind as if it were seeded; a
    // later open would otherwise see created === false and serve empty text.
    if (!seeded) discardDoc(room.id, file.fileId);
    throw error;
  }
}

export async function openFile(
  ctx: SocketContext,
  data: Pick<ClientPayloads["file_op"], "fileId" | "path">,
): Promise<void> {
  const { room } = await requireRoom(ctx);
  // Opening a file is a read operation. Read-only participants may follow the
  // document; writes remain gated by handleYjsUpdate.
  const file = await resolveFile(room.id, data.fileId, data.path);
  const createdSubscription = subscribeFile(ctx, file.fileId);

  try {
    let delivered = false;
    await withFileLock(`${room.id}:${file.fileId}`, async () => {
      // Re-read under the lock: a workspace reset can replace the file after
      // the initial lookup and before the lock is acquired.
      const current = await getFileById(room.id, file.fileId);
      if (!current || current.kind !== "file") return;
      delivered = true;
      await acquireSeededDoc(room, current, ctx);
      await deliverSnapshot(ctx, room, current);
    });
    if (!delivered) {
      if (createdSubscription) unsubscribeFile(ctx, file.fileId);
      return;
    }
  } catch (error) {
    if (createdSubscription) unsubscribeFile(ctx, file.fileId);
    throw error;
  }
  replayFilePresence(ctx, room, file.fileId);
}

function encodeStateVectorBase64(
  roomId: string,
  fileId: string,
): string | undefined {
  const vector = encodeVector(roomId, fileId);
  return vector ? Buffer.from(vector).toString("base64") : undefined;
}

export async function handleFileSyncRequest(
  ctx: SocketContext,
  data: ClientPayloads["yjs_sync_request"],
): Promise<void> {
  const { room } = await requireRoom(ctx);
  // Read-only participants can request the current document for a file they
  // opened. They never reach the write path below.
  const file = await getFileById(room.id, data.fileId);
  // A workspace replacement gives files fresh ids; ignore a sync request that
  // raced the reset instead of showing the user a stale-file error.
  if (!file || file.kind !== "file") return;
  const createdSubscription = subscribeFile(ctx, file.fileId);

  try {
    let applied = false;
    await withFileLock(`${room.id}:${file.fileId}`, async () => {
      // A reset can remove the file between the lookup above and lock
      // acquisition; never seed or serve a document for a stale file id.
      const current = await getFileById(room.id, file.fileId);
      if (!current || current.kind !== "file") return;
      applied = true;
      await acquireSeededDoc(room, current, ctx);
      const stateVector = data.stateVector
        ? new Uint8Array(Buffer.from(data.stateVector, "base64"))
        : undefined;
      const update = encodeDiff(room.id, current.fileId, stateVector);
      if (!update) throw new WsError("INTERNAL", "Document unavailable");
      const encoded = Buffer.from(update).toString("base64");
      if (encoded.length > MAX_YJS_PAYLOAD_CHARS) {
        throw new WsError(
          "PAYLOAD_TOO_LARGE",
          "This file is too large to sync; reduce its size before opening it",
        );
      }
      ctx.send("yjs_sync", {
        fileId: current.fileId,
        update: encoded,
        kind: stateVector ? "diff" : "snapshot",
        stateVector: encodeStateVectorBase64(room.id, current.fileId),
      });
    });
    if (!applied) {
      if (createdSubscription) unsubscribeFile(ctx, file.fileId);
      return;
    }
  } catch (error) {
    if (createdSubscription) unsubscribeFile(ctx, file.fileId);
    throw error;
  }
  replayFilePresence(ctx, room, file.fileId);
}

export async function handleYjsUpdate(
  ctx: SocketContext,
  data: ClientPayloads["yjs_update"],
): Promise<void> {
  const { room, participant } = await requireRoom(ctx);
  if (!hasCapability(participant, "edit_code")) {
    throw new WsError("FORBIDDEN", "The host hasn't granted edit access");
  }
  const file = await getFileById(room.id, data.fileId);
  // An update already in flight when the host replaced the workspace is
  // stale; the client is about to receive the new file ids.
  if (!file || file.kind !== "file") return;
  const createdSubscription = subscribeFile(ctx, file.fileId);
  let applied = false;

  try {
    await withFileLock(`${room.id}:${file.fileId}`, async () => {
      // A reset can remove the file between the lookup above and lock
      // acquisition; never seed or apply an update to a stale file id.
      const current = await getFileById(room.id, file.fileId);
      if (!current || current.kind !== "file") return;
      // A local-fs document must be seeded from the host's disk before any
      // client update is applied. Otherwise a cold update can replace the
      // original file with an empty Yjs document.
      await acquireSeededDoc(room, current, ctx);
      const bytes = Buffer.from(data.update, "base64");
      if (bytes.length === 0)
        throw new WsError("INVALID_MESSAGE", "Empty update");
      if (bytes.length > MAX_YJS_UPDATE_BYTES)
        throw new WsError("PAYLOAD_TOO_LARGE", "Update too large");

      const updated = applyUpdate(
        room.id,
        current.fileId,
        new Uint8Array(bytes),
        ctx.id,
      );
      if (!updated) throw new WsError("CONFLICT", "Update rejected");
      applied = true;
    });
  } catch (error) {
    if (createdSubscription) unsubscribeFile(ctx, file.fileId);
    throw error;
  }
  if (!applied) {
    if (createdSubscription) unsubscribeFile(ctx, file.fileId);
    return;
  }

  emit(
    room.id,
    "yjs_sync",
    { fileId: file.fileId, update: data.update, kind: "diff" },
    {
      fileId: data.fileId,
      exceptSocketId: ctx.id,
    },
  );
  markTyping(ctx);
  if (room.workspaceMode === "local-fs")
    scheduleWriteback(room.id, file.fileId);
}

const typingTimers = new Map<string, ReturnType<typeof setTimeout>>();
const typingStartedAt = new Map<string, number>();

/**
 * Persists the typing flag through Redis and broadcasts the fresh record.
 * Building the payload from the socket's cached participant would broadcast a
 * stale snapshot (and a second gateway would never see the flag at all).
 */
async function broadcastTyping(
  ctx: SocketContext,
  typing: boolean,
): Promise<void> {
  const participant = ctx.participant;
  const roomId = ctx.roomId;
  if (!participant || !roomId) return;
  const next = await updateParticipant(
    roomId,
    participant.id,
    { typing },
    { requireSocketId: ctx.id },
  );
  if (!next) return;
  ctx.participant = next;
  emit(roomId, "participant_updated", { participant: toWireParticipant(next) });
}

function markTyping(ctx: SocketContext): void {
  const participant = ctx.participant;
  if (!participant) return;
  const now = Date.now();
  const last = typingStartedAt.get(participant.id) ?? 0;
  if (now - last > 1500 && !participant.typing) {
    typingStartedAt.set(participant.id, now);
    void broadcastTyping(ctx, true);
  }
  const existing = typingTimers.get(participant.id);
  if (existing) clearTimeout(existing);
  typingTimers.set(
    participant.id,
    setTimeout(() => {
      typingTimers.delete(participant.id);
      typingStartedAt.delete(participant.id);
      if (!ctx.participant || ctx.participant.id !== participant.id) return;
      ctx.participant.typing = false;
      void broadcastTyping(ctx, false);
    }, 2600),
  );
}

export async function handleCursorMove(
  ctx: SocketContext,
  data: ClientPayloads["cursor_move"],
): Promise<void> {
  const { room, participant } = await requireRoom(ctx);
  // Presence is an editing affordance. Read-only viewers should not advertise
  // a cursor, selection or viewport that editors would then see.
  if (!hasCapability(participant, "edit_code")) return;
  const file = await getFileById(room.id, data.fileId);
  // Stale presence from the previous workspace generation is harmless.
  if (!file || file.kind !== "file") return;
  subscribeFile(ctx, data.fileId);
  recordPresence(room.id, participant.id, data.fileId, {
    kind: "cursor",
    line: data.line,
    column: data.column,
    topLine: data.topLine,
  });
  log.debug("cursor received", {
    participantId: participant.id,
    canEdit: participant.canEdit,
    role: participant.role,
    fileId: data.fileId,
    line: data.line,
    subscribers: fileSubscribers(room.id, data.fileId)
      .map((socket) => socket.id)
      .join(","),
  });
  emit(
    room.id,
    "cursor",
    {
      participantId: participant.id,
      fileId: data.fileId,
      line: data.line,
      column: data.column,
      topLine: data.topLine,
    },
    { fileId: data.fileId, exceptSocketId: ctx.id },
  );
}

export async function handleSelectionChange(
  ctx: SocketContext,
  data: ClientPayloads["selection_change"],
): Promise<void> {
  const { room, participant } = await requireRoom(ctx);
  if (!hasCapability(participant, "edit_code")) return;
  const file = await getFileById(room.id, data.fileId);
  // Stale presence from the previous workspace generation is harmless.
  if (!file || file.kind !== "file") return;
  subscribeFile(ctx, data.fileId);
  recordPresence(room.id, participant.id, data.fileId, {
    kind: "selection",
    ranges: data.ranges,
  });
  emit(
    room.id,
    "selection",
    { participantId: participant.id, fileId: data.fileId, ranges: data.ranges },
    { fileId: data.fileId, exceptSocketId: ctx.id },
  );
}

export async function handleViewportChange(
  ctx: SocketContext,
  data: ClientPayloads["viewport_change"],
): Promise<void> {
  const { room, participant } = await requireRoom(ctx);
  if (!hasCapability(participant, "edit_code")) return;
  const file = await getFileById(room.id, data.fileId);
  // Stale presence from the previous workspace generation is harmless.
  if (!file || file.kind !== "file") return;
  subscribeFile(ctx, file.fileId);
  recordPresence(room.id, participant.id, file.fileId, {
    kind: "viewport",
    topLine: data.topLine,
  });
  emit(
    room.id,
    "viewport",
    {
      participantId: participant.id,
      fileId: data.fileId,
      topLine: data.topLine,
    },
    { fileId: data.fileId, exceptSocketId: ctx.id },
  );
}

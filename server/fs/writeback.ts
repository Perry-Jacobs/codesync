import {
  getParticipant,
  getFileById,
  getRoom,
  listFiles,
} from "../rooms/repository";
import { sendToParticipant } from "../ws/broadcast";
import { readPlainText } from "../yjs/store";
import { createLogger } from "../logger";
import { createFsRequest, nextRequestId } from "./pending";

const log = createLogger({ scope: "writeback" });
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const fileWriteQueues = new Map<string, Promise<unknown>>();
/** Bumped whenever a room's workspace is detached or replaced. */
const workspaceEpochs = new Map<string, number>();
/** Rooms whose workspace is mid-reset and must not start new disk writes. */
const suspendedRooms = new Set<string>();
const DEBOUNCE_MS = 1200;
const MAX_CONTENT = 400_000;

function workspaceEpoch(roomId: string): number {
  return workspaceEpochs.get(roomId) ?? 0;
}

function bumpWorkspaceEpoch(roomId: string): void {
  workspaceEpochs.set(roomId, workspaceEpoch(roomId) + 1);
}

function workspaceChanged(): WriteNowResult {
  return {
    ok: false,
    path: "",
    error: "The local workspace changed",
  };
}

export interface WorkspaceWriteFailure {
  path: string;
  error: string;
}

export interface WorkspaceFlushResult {
  status: "success" | "partial" | "empty" | "failed";
  total: number;
  saved: number;
  failed: number;
  /** Local files with no loaded document; intentionally left untouched. */
  skipped: number;
  failures: WorkspaceWriteFailure[];
}

/** Debounced "guest typed -> host writes to disk" bridge. */
export function scheduleWriteback(
  roomId: string,
  fileId: string,
  delay = DEBOUNCE_MS,
): void {
  if (suspendedRooms.has(roomId)) return;
  const key = `${roomId}:${fileId}`;
  if (timers.has(key)) return;
  const timer = setTimeout(() => {
    timers.delete(key);
    // writeNow resolves with a failure result instead of rejecting, so a
    // fire-and-forget timer can never surface an unhandled rejection.
    void writeNow(roomId, fileId);
  }, delay);
  timer.unref?.();
  timers.set(key, timer);
}

interface WriteNowResult {
  ok: boolean;
  path: string;
  error?: string;
}

async function writeFileNow(
  roomId: string,
  fileId: string,
  epoch: number,
): Promise<WriteNowResult> {
  if (suspendedRooms.has(roomId) || workspaceEpoch(roomId) !== epoch) {
    return { ...workspaceChanged(), path: fileId };
  }
  const room = await getRoom(roomId);
  if (!room || room.workspaceMode !== "local-fs" || room.status === "ended") {
    return {
      ok: false,
      path: fileId,
      error: "The local workspace is no longer available",
    };
  }

  const file = await getFileById(roomId, fileId);
  if (!file)
    return { ok: false, path: fileId, error: "The file no longer exists" };

  const content = readPlainText(roomId, fileId);
  if (content === null) {
    return {
      ok: false,
      path: file.path,
      error: "The file has no loaded content",
    };
  }
  if (content.length > MAX_CONTENT) {
    log.warn("file too large to write back", {
      roomId,
      fileId,
      size: content.length,
    });
    return {
      ok: false,
      path: file.path,
      error: "The file is too large to save",
    };
  }

  const host = await getParticipant(roomId, room.hostParticipantId);
  if (!host?.socketId) {
    return {
      ok: false,
      path: file.path,
      error: "The host folder is disconnected",
    };
  }
  // Last gate before the write leaves the gateway: a workspace reset that
  // completed while this task was queued or fetching state must not write an
  // old edit into the newly attached folder.
  if (suspendedRooms.has(roomId) || workspaceEpoch(roomId) !== epoch) {
    return { ...workspaceChanged(), path: file.path };
  }

  const requestId = nextRequestId();
  const request = await createFsRequest(
    {
      roomId,
      requesterSocketId: null,
      targetSocketId: host.socketId,
      hostParticipantId: host.id,
      op: "write",
    },
    requestId,
    6000,
  );
  if (suspendedRooms.has(roomId) || workspaceEpoch(roomId) !== epoch) {
    return { ...workspaceChanged(), path: file.path };
  }
  sendToParticipant(room.id, host.id, "fs_request", {
    requestId,
    op: "write",
    fileId,
    path: file.path,
    content,
  });
  const result = await request.response;
  if (!result.ok) {
    const error = result.error ?? "The host did not confirm the disk write";
    log.warn("disk write failed", { roomId, fileId, error });
    return { ok: false, path: file.path, error };
  }
  return { ok: true, path: file.path };
}

/** Prevents a manual save and debounced writeback from racing on one path. */
function writeNow(roomId: string, fileId: string): Promise<WriteNowResult> {
  const key = `${roomId}:${fileId}`;
  const epoch = workspaceEpoch(roomId);
  const previous = fileWriteQueues.get(key) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async (): Promise<WriteNowResult> => {
      if (suspendedRooms.has(roomId) || workspaceEpoch(roomId) !== epoch) {
        return { ...workspaceChanged(), path: fileId };
      }
      try {
        return await writeFileNow(roomId, fileId, epoch);
      } catch (error) {
        log.warn("disk write failed", {
          roomId,
          fileId,
          error: String(error),
        });
        return {
          ok: false,
          path: fileId,
          error:
            error instanceof Error ? error.message : "The disk write failed",
        };
      }
    });
  const queued = next.finally(() => {
    if (fileWriteQueues.get(key) === queued) fileWriteQueues.delete(key);
  });
  fileWriteQueues.set(key, queued);
  return next;
}

/** Writes every currently loaded document to the host's disk. */
export async function flushWorkspaceToDisk(
  roomId: string,
): Promise<WorkspaceFlushResult> {
  const room = await getRoom(roomId);
  if (!room || room.workspaceMode !== "local-fs" || room.status === "ended") {
    return {
      status: "failed",
      total: 0,
      saved: 0,
      failed: 0,
      skipped: 0,
      failures: [],
    };
  }

  const files = await listFiles(roomId);
  const fileCount = files.filter((file) => file.kind === "file").length;
  const loadedFiles = files.filter(
    (file) =>
      file.kind === "file" && readPlainText(roomId, file.fileId) !== null,
  );
  if (loadedFiles.length === 0) {
    return {
      status: "empty",
      total: 0,
      saved: 0,
      failed: 0,
      skipped: fileCount,
      failures: [],
    };
  }

  const results = await Promise.all(
    loadedFiles.map((file) => writeNow(roomId, file.fileId)),
  );
  const failures = results
    .filter((result) => !result.ok)
    .map((result) => ({
      path: result.path,
      error: result.error ?? "Unknown error",
    }));
  const saved = results.length - failures.length;
  const status =
    failures.length === 0 ? "success" : saved > 0 ? "partial" : "failed";
  return {
    status,
    total: results.length,
    saved,
    failed: failures.length,
    skipped: fileCount - loadedFiles.length,
    failures,
  };
}

export function flushWritebacks(roomId: string): void {
  for (const [key, timer] of timers) {
    if (!key.startsWith(`${roomId}:`)) continue;
    clearTimeout(timer);
    timers.delete(key);
    const fileId = key.slice(roomId.length + 1);
    void writeNow(roomId, fileId);
  }
}

/**
 * Flushes only the debounced writes that are still pending or in flight.
 * Used when a host reloads and reattaches the same folder before its 750ms
 * debounce fired; replacing the workspace without this loses those edits.
 */
export async function flushPendingWritebacks(
  roomId: string,
): Promise<WorkspaceWriteFailure[]> {
  const fileIds = new Set<string>();
  const prefix = `${roomId}:`;
  for (const [key, timer] of timers) {
    if (!key.startsWith(prefix)) continue;
    clearTimeout(timer);
    timers.delete(key);
    fileIds.add(key.slice(prefix.length));
  }
  for (const key of fileWriteQueues.keys()) {
    if (key.startsWith(prefix)) fileIds.add(key.slice(prefix.length));
  }
  if (fileIds.size === 0) return [];
  const results = await Promise.all(
    [...fileIds].map((fileId) => writeNow(roomId, fileId)),
  );
  return results
    .filter((result) => !result.ok)
    .map((result) => ({
      path: result.path,
      error: result.error ?? "Unknown error",
    }));
}

/**
 * Aborts debounced and queued writebacks for a room whose workspace is being
 * detached or replaced, then drains any write already sent to the host before
 * the caller clears documents or swaps folders. The room stays suspended
 * until `resumeWritebacks` is called once the replacement has landed.
 */
export async function cancelWritebacks(roomId: string): Promise<void> {
  suspendedRooms.add(roomId);
  bumpWorkspaceEpoch(roomId);
  const prefix = `${roomId}:`;
  for (const [key, timer] of timers) {
    if (!key.startsWith(prefix)) continue;
    clearTimeout(timer);
    timers.delete(key);
  }
  const inFlight: Promise<unknown>[] = [];
  for (const [key, queue] of fileWriteQueues) {
    if (key.startsWith(prefix)) inFlight.push(queue);
  }
  if (inFlight.length > 0) await Promise.allSettled(inFlight);
}

/** Re-enables writebacks after a workspace reset has completed or failed. */
export function resumeWritebacks(roomId: string): void {
  suspendedRooms.delete(roomId);
}

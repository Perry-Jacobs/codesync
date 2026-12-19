import * as Y from "yjs";
import { getEnv } from "@/lib/env";
import { getRedis, keys } from "@/lib/redis";
import { createLogger } from "../logger";

const log = createLogger({ scope: "yjs" });
const MAX_LIVE_DOCS = 64;
const PERSIST_DEBOUNCE_MS = 1500;

interface DocEntry {
  doc: Y.Doc;
  refs: Set<string>;
  dirty: boolean;
  created: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  lastUsed: number;
  /** Failed CAS attempts for the current dirty state; drives the retry cap. */
  persistAttempts: number;
  /** Set when the document is removed; queued persists must then bail out. */
  deleted: boolean;
}

const docs = new Map<string, DocEntry>();
const acquiring = new Map<string, Promise<DocEntry>>();
/** Serializes snapshot writes and deletes per document key. */
const persistQueues = new Map<string, Promise<void>>();

const docKey = (roomId: string, fileId: string) => `${roomId}:${fileId}`;

function enqueuePersist(key: string, task: () => Promise<void>): Promise<void> {
  const previous = persistQueues.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  persistQueues.set(key, tail);
  void tail.finally(() => {
    if (persistQueues.get(key) === tail) persistQueues.delete(key);
  });
  return run;
}

function textOf(doc: Y.Doc): Y.Text {
  return doc.getText("content");
}

async function loadSnapshot(
  roomId: string,
  fileId: string,
): Promise<Uint8Array | null> {
  const raw = await getRedis().getBuffer(keys.doc(roomId, fileId));
  return raw ? new Uint8Array(raw) : null;
}

function evictIfNeeded(protectKey?: string): void {
  if (docs.size <= MAX_LIVE_DOCS) return;
  const candidates = [...docs.entries()]
    // Never evict the entry currently being acquired, and never drop a dirty
    // document before its persist succeeds: a fire-and-forget write could be
    // lost if the process exits between eviction and completion. Dirty
    // documents keep their retry timer and become evictable once persisted.
    .filter(
      ([key, entry]) =>
        key !== protectKey && entry.refs.size === 0 && !entry.dirty,
    )
    .sort((a, b) => a[1].lastUsed - b[1].lastUsed);
  while (docs.size > MAX_LIVE_DOCS && candidates.length > 0) {
    const next = candidates.shift();
    if (!next) break;
    const [key, entry] = next;
    if (docs.get(key) !== entry || entry.refs.size > 0 || entry.dirty) {
      continue;
    }
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    docs.delete(key);
  }
}

export interface AcquireResult {
  doc: Y.Doc;
  created: boolean;
}

export async function acquireDoc(
  roomId: string,
  fileId: string,
  socketId: string,
): Promise<AcquireResult> {
  const key = docKey(roomId, fileId);
  const existing = docs.get(key);
  if (existing) {
    existing.refs.add(socketId);
    existing.lastUsed = Date.now();
    return { doc: existing.doc, created: false };
  }

  let pending = acquiring.get(key);
  if (!pending) {
    pending = (async () => {
      const doc = new Y.Doc();
      const snapshot = await loadSnapshot(roomId, fileId);
      if (snapshot) Y.applyUpdate(doc, snapshot, "redis");
      const entry: DocEntry = {
        doc,
        refs: new Set(),
        dirty: false,
        created: snapshot === null,
        timer: null,
        lastUsed: Date.now(),
        persistAttempts: 0,
        deleted: false,
      };
      docs.set(key, entry);
      evictIfNeeded(key);
      return entry;
    })();
    acquiring.set(key, pending);
  }

  try {
    const entry = await pending;
    entry.refs.add(socketId);
    entry.lastUsed = Date.now();
    const created = entry.created;
    entry.created = false;
    return { doc: entry.doc, created };
  } finally {
    if (acquiring.get(key) === pending) acquiring.delete(key);
  }
}

export function releaseDoc(
  roomId: string,
  fileId: string,
  socketId: string,
): void {
  const entry = docs.get(docKey(roomId, fileId));
  if (!entry) return;
  entry.refs.delete(socketId);
  entry.lastUsed = Date.now();
  if (entry.refs.size === 0) {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    void persist(roomId, fileId, entry);
  }
}

export function getDoc(roomId: string, fileId: string): Y.Doc | null {
  return docs.get(docKey(roomId, fileId))?.doc ?? null;
}

export async function loadDocSnapshot(
  roomId: string,
  fileId: string,
): Promise<Uint8Array | null> {
  return loadSnapshot(roomId, fileId);
}

/** Applies a snapshot produced by another gateway without marking it dirty. */
export function applyDocSnapshot(
  roomId: string,
  fileId: string,
  snapshot: Uint8Array,
): boolean {
  const entry = docs.get(docKey(roomId, fileId));
  if (!entry) return false;
  try {
    Y.applyUpdate(entry.doc, snapshot, "redis");
    entry.lastUsed = Date.now();
    return true;
  } catch (error) {
    log.warn("rejected snapshot", { roomId, fileId, error: String(error) });
    return false;
  }
}

/** Drops a local entry without touching the Redis snapshot owned by others. */
export function discardDoc(roomId: string, fileId: string): void {
  const key = docKey(roomId, fileId);
  const entry = docs.get(key);
  if (entry) {
    entry.deleted = true;
    if (entry.timer) clearTimeout(entry.timer);
  }
  docs.delete(key);
}

/** Drops every in-memory document for a room without persisting or deleting. */
export function discardRoomDocs(roomId: string): void {
  const prefix = `${roomId}:`;
  for (const [key, entry] of docs) {
    if (!key.startsWith(prefix)) continue;
    entry.deleted = true;
    if (entry.timer) clearTimeout(entry.timer);
    docs.delete(key);
  }
}

export function applyUpdate(
  roomId: string,
  fileId: string,
  update: Uint8Array,
  origin: string,
): boolean {
  const entry = docs.get(docKey(roomId, fileId));
  if (!entry) return false;
  try {
    Y.applyUpdate(entry.doc, update, origin);
  } catch (error) {
    log.warn("rejected update", { roomId, fileId, error: String(error) });
    return false;
  }
  entry.lastUsed = Date.now();
  markDirty(roomId, fileId, entry);
  return true;
}

export function encodeSnapshot(
  roomId: string,
  fileId: string,
): Uint8Array | null {
  const entry = docs.get(docKey(roomId, fileId));
  return entry ? Y.encodeStateAsUpdate(entry.doc) : null;
}

export function encodeVector(
  roomId: string,
  fileId: string,
): Uint8Array | null {
  const entry = docs.get(docKey(roomId, fileId));
  if (!entry) return null;
  return Y.encodeStateVector(entry.doc);
}

export function encodeDiff(
  roomId: string,
  fileId: string,
  stateVector?: Uint8Array,
): Uint8Array | null {
  const entry = docs.get(docKey(roomId, fileId));
  if (!entry) return null;
  return stateVector && stateVector.length > 0
    ? Y.encodeStateAsUpdate(entry.doc, stateVector)
    : Y.encodeStateAsUpdate(entry.doc);
}

/** Seeds a brand new doc (virtual workspace or first read from the host disk). */
export async function seedDoc(
  roomId: string,
  fileId: string,
  content: string,
  socketId: string,
): Promise<Y.Doc> {
  const { doc } = await acquireDoc(roomId, fileId, socketId);
  const text = textOf(doc);
  if (text.length === 0 && content.length > 0) {
    doc.transact(() => text.insert(0, content), "seed");
    const entry = docs.get(docKey(roomId, fileId));
    if (entry) markDirty(roomId, fileId, entry);
  }
  return doc;
}

export function replaceDocContent(
  roomId: string,
  fileId: string,
  content: string,
): void {
  const entry = docs.get(docKey(roomId, fileId));
  if (!entry) return;
  const text = textOf(entry.doc);
  entry.doc.transact(() => {
    if (text.length > 0) text.delete(0, text.length);
    if (content.length > 0) text.insert(0, content);
  }, "disk-sync");
  markDirty(roomId, fileId, entry);
}

/** Plain text snapshot used by the host filesystem bridge when writing to disk. */
export function readPlainText(roomId: string, fileId: string): string | null {
  const entry = docs.get(docKey(roomId, fileId));
  return entry ? textOf(entry.doc).toString() : null;
}

function markDirty(roomId: string, fileId: string, entry: DocEntry): void {
  if (entry.deleted) return;
  entry.dirty = true;
  // A document that exhausted its retry budget gets a fresh chance when new
  // edits arrive; otherwise it would stay dirty in memory forever.
  if (entry.persistAttempts >= MAX_PERSIST_ATTEMPTS) entry.persistAttempts = 0;
  if (entry.timer) return;
  const key = docKey(roomId, fileId);
  entry.timer = setTimeout(() => {
    entry.timer = null;
    void persistKey(key, roomId, fileId, entry);
  }, PERSIST_DEBOUNCE_MS);
  entry.timer.unref?.();
}

const MAX_PERSIST_ATTEMPTS = 5;
const PERSIST_RETRY_MS = 2_000;

function persistKey(
  key: string,
  roomId: string,
  fileId: string,
  entry: DocEntry,
): Promise<void> {
  return enqueuePersist(key, () => persistNow(roomId, fileId, entry));
}

async function persistNow(
  roomId: string,
  fileId: string,
  entry: DocEntry,
): Promise<void> {
  const key = docKey(roomId, fileId);
  if (entry.deleted || docs.get(key) !== entry || !entry.dirty) return;
  entry.dirty = false;
  try {
    const localSnapshot = Buffer.from(Y.encodeStateAsUpdate(entry.doc));
    const redisKey = keys.doc(roomId, fileId);
    const ttl = getEnv().roomTtlSeconds;

    // Merge the local Yjs state with the latest Redis snapshot, then use an
    // atomic compare-and-set. Concurrent gateway instances may both write, but
    // a stale snapshot can no longer overwrite a newer CRDT update.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      // The entry may have been deleted or replaced while this persist was
      // waiting in the queue or on Redis.
      if (entry.deleted || docs.get(key) !== entry) return;
      const current = await getRedis().getBuffer(redisKey);
      if (entry.deleted || docs.get(key) !== entry) return;
      let merged = localSnapshot;
      if (current) {
        const mergedDoc = new Y.Doc();
        Y.applyUpdate(mergedDoc, new Uint8Array(current), "redis");
        Y.applyUpdate(mergedDoc, localSnapshot, "local");
        merged = Buffer.from(Y.encodeStateAsUpdate(mergedDoc));
      }
      if (entry.deleted || docs.get(key) !== entry) return;
      const result = await getRedis().eval(
        `
          local current = redis.call('GET', KEYS[1])
          local expected = ARGV[1]
          if (current or '') ~= expected then return 0 end
          redis.call('SET', KEYS[1], ARGV[2], 'EX', tonumber(ARGV[3]))
          return 1
        `,
        1,
        redisKey,
        current?.toString("base64") ?? "",
        merged.toString("base64"),
        ttl,
      );
      if (Number(result) === 1) {
        await getRedis()
          .multi()
          // Document keys are created after the room, so add them to the room's
          // tracked-key set to keep their TTL aligned with active rooms.
          .sadd(keys.roomKeys(roomId), redisKey)
          .expire(keys.roomKeys(roomId), ttl)
          .exec();
        entry.persistAttempts = 0;
        return;
      }
    }
    throw new Error("snapshot changed too frequently to persist");
  } catch (error) {
    if (entry.deleted) return;
    entry.dirty = true;
    entry.persistAttempts += 1;
    log.error("snapshot failed", {
      roomId,
      fileId,
      attempt: entry.persistAttempts,
      error: String(error),
    });
    // A failed persist must not strand a dirty document. Re-arm a retry while
    // attempts remain, otherwise a doc with no refs and no timer would keep
    // its edits only in memory until the gateway restarts.
    if (entry.persistAttempts < MAX_PERSIST_ATTEMPTS && !entry.timer) {
      entry.timer = setTimeout(() => {
        entry.timer = null;
        void persistKey(key, roomId, fileId, entry);
      }, PERSIST_RETRY_MS);
      entry.timer.unref?.();
    }
  }
}

function persist(
  roomId: string,
  fileId: string,
  entry: DocEntry,
): Promise<void> {
  return persistKey(docKey(roomId, fileId), roomId, fileId, entry);
}

async function flushKey(key: string): Promise<void> {
  const entry = docs.get(key);
  if (!entry) return;
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  const separator = key.indexOf(":");
  const roomId = key.slice(0, separator);
  const fileId = key.slice(separator + 1);
  await persist(roomId, fileId, entry);
}

export async function flushDoc(roomId: string, fileId: string): Promise<void> {
  await flushKey(docKey(roomId, fileId));
}

export async function flushAll(): Promise<void> {
  await Promise.allSettled([...docs.keys()].map(flushKey));
}

export async function deleteDoc(roomId: string, fileId: string): Promise<void> {
  const key = docKey(roomId, fileId);
  const entry = docs.get(key);
  if (entry) {
    entry.deleted = true;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
  }
  docs.delete(key);
  // Queue the delete behind any in-flight persist for this key so a stale
  // write cannot recreate the snapshot after it was removed.
  await enqueuePersist(key, async () => {
    await getRedis().del(keys.doc(roomId, fileId));
  });
}

export async function clearRoomDocs(roomId: string): Promise<void> {
  const prefix = `${roomId}:`;
  const removed: Array<{ key: string; fileId: string }> = [];
  for (const [key, entry] of docs) {
    if (!key.startsWith(prefix)) continue;
    entry.deleted = true;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    docs.delete(key);
    removed.push({ key, fileId: key.slice(prefix.length) });
  }
  await Promise.allSettled(
    removed.map(({ key, fileId }) =>
      enqueuePersist(key, async () => {
        await getRedis().del(keys.doc(roomId, fileId));
      }),
    ),
  );
  const redis = getRedis();
  let cursor = "0";
  do {
    const [next, found] = await redis.scan(
      cursor,
      "MATCH",
      keys.doc(roomId, "*"),
      "COUNT",
      200,
    );
    cursor = next;
    if (found.length > 0) await redis.del(...found);
  } while (cursor !== "0");
}

export function liveDocCount(): number {
  return docs.size;
}

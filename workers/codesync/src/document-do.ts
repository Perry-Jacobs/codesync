import * as Y from "yjs";
import { base64ToBytes, bytesToBase64, isValidBase64 } from "./crypto";
import {
  MAX_CONTENT_CHARS,
  MAX_YJS_PAYLOAD_CHARS,
  MAX_YJS_UPDATE_BYTES,
} from "./protocol";

const SNAPSHOT_KEY = "yjs-snapshot";
const SEEDED_KEY = "yjs-seeded";
const LOG_PREFIX = "yjs-log:";
/** A keystroke appends its small update; full snapshots happen periodically. */
const COMPACT_EVERY = 32;
const COMPACT_BYTES = 1_000_000;

interface ApplyBody {
  update?: string;
}

interface ApplyBatchBody {
  updates?: string[];
}

const MAX_BATCH_UPDATES = 50;

interface SeedBody {
  content?: string;
}

export class DocumentDurableObject {
  private operation: Promise<unknown> = Promise.resolve();
  // Durable Objects stay resident between requests, so keep the decoded Y.Doc
  // instead of re-reading and re-decoding the snapshot for every keystroke.
  // The persisted snapshot remains the source of truth after eviction.
  private doc: Y.Doc | null = null;
  private logCount = 0;
  private logBytes = 0;

  constructor(private readonly state: DurableObjectState) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (request.method === "POST" && url.pathname === "/apply-batch") {
        const body = (await request.json()) as ApplyBatchBody;
        if (
          !Array.isArray(body.updates) ||
          body.updates.length === 0 ||
          body.updates.length > MAX_BATCH_UPDATES ||
          body.updates.some(
            (update) =>
              typeof update !== "string" ||
              update.length === 0 ||
              update.length > MAX_YJS_PAYLOAD_CHARS,
          )
        ) {
          return jsonError(400, "INVALID_MESSAGE", "Invalid Yjs update batch");
        }
        const decoded: Uint8Array[] = [];
        for (const update of body.updates) {
          if (!isValidBase64(update)) {
            return jsonError(
              400,
              "INVALID_MESSAGE",
              "Invalid base64 Yjs update",
            );
          }
          const bytes = base64ToBytes(update);
          if (!isValidUpdate(bytes)) {
            return jsonError(400, "INVALID_MESSAGE", "Malformed Yjs update");
          }
          decoded.push(bytes);
        }
        const total = decoded.reduce((sum, update) => sum + update.length, 0);
        if (total > MAX_YJS_UPDATE_BYTES) {
          return jsonError(413, "PAYLOAD_TOO_LARGE", "Update batch too large");
        }
        return this.enqueue(async () => {
          const doc = await this.load();
          const stored: Record<string, ArrayBuffer> = {};
          let logCount = this.logCount;
          let logBytes = this.logBytes;
          try {
            for (const bytes of decoded) {
              Y.applyUpdate(doc, bytes, "codesync");
              const value = toArrayBuffer(bytes);
              stored[logKey()] = value;
              logCount += 1;
              logBytes += value.byteLength;
            }
          } catch {
            this.discardLoadedDoc();
            return jsonError(400, "INVALID_MESSAGE", "Malformed Yjs update");
          }
          if (doc.getText("content").length > MAX_CONTENT_CHARS) {
            this.discardLoadedDoc();
            return jsonError(413, "PAYLOAD_TOO_LARGE", "Document is too large");
          }
          try {
            await this.state.storage.put({ ...stored, [SEEDED_KEY]: true });
          } catch (error) {
            // Never leave updates applied only in memory: reload from storage.
            this.discardLoadedDoc();
            throw error;
          }
          this.logCount = logCount;
          this.logBytes = logBytes;
          if (
            this.logCount >= COMPACT_EVERY ||
            this.logBytes >= COMPACT_BYTES
          ) {
            await this.persist(doc);
          }
          return json({ ok: true, applied: decoded.length });
        });
      }

      if (request.method === "POST" && url.pathname === "/apply") {
        const body = (await request.json()) as ApplyBody;
        if (typeof body.update !== "string" || body.update.length === 0) {
          return jsonError(400, "INVALID_MESSAGE", "Missing Yjs update");
        }
        if (body.update.length > MAX_YJS_PAYLOAD_CHARS) {
          return jsonError(413, "PAYLOAD_TOO_LARGE", "Update too large");
        }
        if (!isValidBase64(body.update)) {
          return jsonError(400, "INVALID_MESSAGE", "Invalid base64 Yjs update");
        }
        const bytes = base64ToBytes(body.update);
        if (bytes.length > MAX_YJS_UPDATE_BYTES) {
          return jsonError(413, "PAYLOAD_TOO_LARGE", "Update too large");
        }
        if (!isValidUpdate(bytes)) {
          return jsonError(400, "INVALID_MESSAGE", "Malformed Yjs update");
        }
        return this.enqueue(async () => {
          const doc = await this.load();
          try {
            Y.applyUpdate(doc, bytes, "codesync");
          } catch {
            this.discardLoadedDoc();
            return jsonError(400, "INVALID_MESSAGE", "Malformed Yjs update");
          }
          if (doc.getText("content").length > MAX_CONTENT_CHARS) {
            this.discardLoadedDoc();
            return jsonError(413, "PAYLOAD_TOO_LARGE", "Document is too large");
          }
          const stored = toArrayBuffer(bytes);
          const logCount = this.logCount + 1;
          const logBytes = this.logBytes + stored.byteLength;
          try {
            // The Y.Doc is now authoritative even if it was never seeded. Without
            // this flag a later /seed could re-insert stale disk content over an
            // edit that arrived on a cold document. One atomic write also keeps
            // the per-keystroke cost proportional to the update, not the document.
            await this.state.storage.put({
              [logKey()]: stored,
              [SEEDED_KEY]: true,
            });
          } catch (error) {
            this.discardLoadedDoc();
            throw error;
          }
          this.logCount = logCount;
          this.logBytes = logBytes;
          if (
            this.logCount >= COMPACT_EVERY ||
            this.logBytes >= COMPACT_BYTES
          ) {
            await this.persist(doc);
          }
          return json({ ok: true });
        });
      }

      if (request.method === "POST" && url.pathname === "/seed") {
        const body = (await request.json()) as SeedBody;
        if (typeof body.content !== "string") {
          return jsonError(400, "INVALID_MESSAGE", "Missing document content");
        }
        if (body.content.length > MAX_CONTENT_CHARS) {
          return jsonError(413, "PAYLOAD_TOO_LARGE", "Document is too large");
        }
        const content = body.content;
        return this.enqueue(async () => {
          const doc = await this.load();
          // Seeding is a one-time operation. Once a document has been seeded,
          // ignore further seed payloads: the live Y.Doc may have been edited
          // down to zero characters on purpose and must not be resurrected
          // from the host's disk. Documents written before SEEDED_KEY existed
          // have no flag, so non-empty content also counts as already seeded.
          const alreadySeeded =
            (await this.state.storage.get<boolean>(SEEDED_KEY)) === true ||
            doc.getText("content").length > 0;
          if (alreadySeeded) {
            await this.state.storage.put(SEEDED_KEY, true);
            return json({ ok: true, seeded: true });
          }
          const text = doc.getText("content");
          if (text.length === 0 && content.length > 0) {
            doc.transact(() => text.insert(0, content), "seed");
            await this.persist(doc);
          }
          // An empty file that came from disk is still seeded; without this
          // flag a 0-byte file would look permanently cold and be re-read on
          // every update.
          await this.state.storage.put(SEEDED_KEY, true);
          return json({ ok: true, seeded: doc.getText("content").length > 0 });
        });
      }

      if (request.method === "GET" && url.pathname === "/status") {
        return this.enqueue(async () => {
          // Fast path: once the seeded flag is durable, avoid replaying the
          // snapshot and log just to answer status for every cold-file check.
          if ((await this.state.storage.get<boolean>(SEEDED_KEY)) === true) {
            return json({ seeded: true });
          }
          const doc = await this.load();
          // Same migration rule as /text: a pre-flag document that already has
          // text must not be re-read from the host and seeded over itself.
          const seeded = doc.getText("content").length > 0;
          if (seeded) await this.state.storage.put(SEEDED_KEY, true);
          return json({ seeded });
        });
      }

      if (request.method === "GET" && url.pathname === "/snapshot") {
        return this.enqueue(async () => {
          const doc = await this.load();
          return json({
            update: bytesToBase64(Y.encodeStateAsUpdate(doc)),
            stateVector: bytesToBase64(Y.encodeStateVector(doc)),
          });
        });
      }

      if (request.method === "GET" && url.pathname === "/diff") {
        const encodedVector = url.searchParams.get("stateVector");
        if (
          encodedVector &&
          (encodedVector.length > MAX_YJS_PAYLOAD_CHARS ||
            !isValidBase64(encodedVector))
        ) {
          return jsonError(400, "INVALID_MESSAGE", "Invalid state vector");
        }
        let vector: Uint8Array | undefined;
        if (encodedVector) {
          try {
            vector = base64ToBytes(encodedVector);
          } catch {
            return jsonError(400, "INVALID_MESSAGE", "Invalid state vector");
          }
        }
        return this.enqueue(async () => {
          const doc = await this.load();
          let update: Uint8Array;
          try {
            update = Y.encodeStateAsUpdate(
              doc,
              vector?.length ? vector : undefined,
            );
          } catch {
            return jsonError(400, "INVALID_MESSAGE", "Invalid state vector");
          }
          return json({
            update: bytesToBase64(update),
            kind: vector?.length ? "diff" : "snapshot",
            stateVector: bytesToBase64(Y.encodeStateVector(doc)),
          });
        });
      }

      if (request.method === "GET" && url.pathname === "/text") {
        return this.enqueue(async () => {
          const doc = await this.load();
          // Pre-migration documents have no flag. Non-empty text proves they
          // were seeded, so a save must still write them; an empty text without
          // the flag stays unseeded and is skipped rather than truncating disk.
          const seeded =
            (await this.state.storage.get<boolean>(SEEDED_KEY)) === true ||
            doc.getText("content").length > 0;
          return json({ content: doc.getText("content").toString(), seeded });
        });
      }

      if (request.method === "DELETE") {
        return this.enqueue(async () => {
          await this.deleteLogs();
          await this.state.storage.delete(SNAPSHOT_KEY);
          await this.state.storage.delete(SEEDED_KEY);
          this.doc = null;
          return json({ ok: true });
        });
      }

      return jsonError(404, "NOT_FOUND", "Document endpoint not found");
    } catch {
      return jsonError(500, "INTERNAL", "Document operation failed");
    }
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operation.then(operation, operation);
    this.operation = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async load(): Promise<Y.Doc> {
    if (this.doc) return this.doc;
    const doc = new Y.Doc();
    this.logCount = 0;
    this.logBytes = 0;
    const stored = await this.state.storage.get<ArrayBuffer>(SNAPSHOT_KEY);
    if (stored) Y.applyUpdate(doc, new Uint8Array(stored));
    const logs = await this.state.storage.list<ArrayBuffer>({
      prefix: LOG_PREFIX,
    });
    for (const value of logs.values()) {
      Y.applyUpdate(doc, new Uint8Array(value));
      this.logCount += 1;
      this.logBytes += value.byteLength;
    }
    this.doc = doc;
    return doc;
  }

  private discardLoadedDoc(): void {
    this.doc = null;
    this.logCount = 0;
    this.logBytes = 0;
  }

  private async persist(doc: Y.Doc): Promise<void> {
    const snapshot = Y.encodeStateAsUpdate(doc);
    await this.state.storage.put(SNAPSHOT_KEY, toArrayBuffer(snapshot));
    // The snapshot now contains every logged update, so the log is redundant.
    // Deleting it after writing the snapshot makes a crash between the two
    // steps harmless: replaying already-applied Yjs updates is idempotent.
    await this.deleteLogs();
  }

  private async deleteLogs(): Promise<void> {
    const logs = await this.state.storage.list<ArrayBuffer>({
      prefix: LOG_PREFIX,
    });
    const keys = [...logs.keys()];
    // Durable Object storage limits batch deletes; compact in bounded chunks.
    for (let index = 0; index < keys.length; index += 128) {
      await this.state.storage.delete(keys.slice(index, index + 128));
    }
    this.logCount = 0;
    this.logBytes = 0;
  }
}

function isValidUpdate(bytes: Uint8Array): boolean {
  try {
    Y.decodeUpdate(bytes);
    return true;
  } catch {
    return false;
  }
}

function logKey(): string {
  // Zero-padded time keeps the prefix sortable; Yjs updates commute, so the
  // UUID suffix only needs to make keys unique inside one millisecond.
  return `${LOG_PREFIX}${Date.now().toString().padStart(13, "0")}-${crypto.randomUUID()}`;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function jsonError(status: number, code: string, message: string): Response {
  return json({ error: message, code }, status);
}

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseClientMessage as parseNode } from "./ws-schemas";
import { MAX_MESSAGE_BYTES } from "./ws-protocol";
import { parseClientMessage as parseWorker } from "../../workers/codesync/src/validation";

const envelope = { v: 1, id: "m_1", ts: 1 };
const roomKey = `zk-${"a".repeat(18)}`;
const fileId = `f_${"a".repeat(10)}`;

const cases: Array<{ name: string; raw: string }> = [
  {
    name: "join_room",
    raw: JSON.stringify({
      ...envelope,
      type: "join_room",
      data: {
        roomKey,
        displayName: "Host",
        media: { mic: false, cam: false },
        client: { supportsFs: true, appVersion: "1.0.0" },
      },
    }),
  },
  {
    name: "yjs_update",
    raw: JSON.stringify({
      ...envelope,
      type: "yjs_update",
      data: { fileId, update: "AAAA" },
    }),
  },
  {
    name: "yjs_sync_request",
    raw: JSON.stringify({
      ...envelope,
      type: "yjs_sync_request",
      data: { fileId },
    }),
  },
  {
    name: "host_action",
    raw: JSON.stringify({
      ...envelope,
      type: "host_action",
      data: { action: "admit_all" },
    }),
  },
  {
    name: "bad protocol version",
    raw: JSON.stringify({ ...envelope, v: 2, type: "leave_room", data: {} }),
  },
  {
    name: "bad room key",
    raw: JSON.stringify({
      ...envelope,
      type: "join_room",
      data: {
        roomKey: "not-a-key",
        displayName: "Host",
        media: { mic: false, cam: false },
        client: { supportsFs: true, appVersion: "1.0.0" },
      },
    }),
  },
  {
    name: "short yjs update",
    raw: JSON.stringify({
      ...envelope,
      type: "yjs_update",
      data: { fileId, update: "AA" },
    }),
  },
  {
    name: "yjs update with invalid base64 characters",
    raw: JSON.stringify({
      ...envelope,
      type: "yjs_update",
      data: { fileId, update: "!!!!" },
    }),
  },
  {
    name: "yjs update with invalid base64 padding length",
    raw: JSON.stringify({
      ...envelope,
      type: "yjs_update",
      data: { fileId, update: "AAAAA" },
    }),
  },
  {
    name: "yjs sync request with invalid state vector",
    raw: JSON.stringify({
      ...envelope,
      type: "yjs_sync_request",
      data: { fileId, stateVector: "%%%%" },
    }),
  },
  {
    name: "yjs sync request with an empty state vector",
    raw: JSON.stringify({
      ...envelope,
      type: "yjs_sync_request",
      data: { fileId, stateVector: "" },
    }),
  },
  {
    name: "unknown type",
    raw: JSON.stringify({ ...envelope, type: "nope", data: {} }),
  },
  { name: "malformed json", raw: "{" },
  { name: "oversized frame", raw: "x".repeat(MAX_MESSAGE_BYTES + 1) },
];

test("Node and Worker client-message parsers agree", () => {
  for (const entry of cases) {
    const node = parseNode(entry.raw);
    const worker = parseWorker(entry.raw);
    assert.equal(worker.ok, node.ok, entry.name);
    if (!node.ok && !worker.ok) {
      assert.equal(worker.code, node.code, entry.name);
      continue;
    }
    if (node.ok && worker.ok) {
      assert.equal(worker.message.type, node.message.type, entry.name);
    }
  }
});

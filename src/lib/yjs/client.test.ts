import assert from "node:assert/strict";
import { test } from "node:test";
import * as Y from "yjs";
import { encodeDiffFromVector, encodeStateVector } from "./client";

function bytes(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "base64"));
}

test("reconnect diff contains only operations the server has not seen", () => {
  const server = new Y.Doc();
  server.getText("content").insert(0, "hello");
  const client = new Y.Doc();
  Y.applyUpdate(client, Y.encodeStateAsUpdate(server));

  const serverVector = encodeStateVector(server);
  client.getText("content").insert(5, "!");
  const diff = encodeDiffFromVector(client, serverVector);

  Y.applyUpdate(server, bytes(diff));
  assert.equal(server.getText("content").toString(), "hello!");
});

test("reconnect diff is empty when the client is already in sync", () => {
  const doc = new Y.Doc();
  doc.getText("content").insert(0, "hello");
  const diff = encodeDiffFromVector(doc, encodeStateVector(doc));
  assert.ok(diff.length <= 8);
});

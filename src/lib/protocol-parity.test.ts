import assert from "node:assert/strict";
import { test } from "node:test";
import * as nodeProtocol from "./ws-protocol";
import * as workerProtocol from "../../workers/codesync/src/protocol";

// The gateway and the Worker each carry their own copy of the wire contract.
// These limits must move together; a mismatch lets one backend accept frames
// that the other rejects at the socket boundary.
test("Node and Worker wire limits stay identical", () => {
  assert.equal(workerProtocol.PROTOCOL_VERSION, nodeProtocol.PROTOCOL_VERSION);
  assert.equal(
    workerProtocol.MAX_MESSAGE_BYTES,
    nodeProtocol.MAX_MESSAGE_BYTES,
  );
  assert.equal(
    workerProtocol.MAX_CONTENT_CHARS,
    nodeProtocol.MAX_CONTENT_CHARS,
  );
  assert.equal(
    workerProtocol.MAX_YJS_PAYLOAD_CHARS,
    nodeProtocol.MAX_YJS_PAYLOAD_CHARS,
  );
  assert.equal(
    workerProtocol.MAX_YJS_UPDATE_BYTES,
    nodeProtocol.MAX_YJS_UPDATE_BYTES,
  );
  assert.deepEqual(workerProtocol.WS_CLOSE, nodeProtocol.WS_CLOSE);
});

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
type Expect<T extends true> = T;

// Compile-time checks: adding a client or server message to only one side of
// the contract fails `tsc` here instead of at runtime in the other backend.
export type _ClientTypesMatch = Expect<
  Equal<nodeProtocol.ClientType, workerProtocol.ClientType>
>;
export type _ServerTypesMatch = Expect<
  Equal<nodeProtocol.ServerType, workerProtocol.ServerType>
>;

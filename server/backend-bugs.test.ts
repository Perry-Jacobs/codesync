import assert from "node:assert/strict";
import test from "node:test";

import { quotaErrorMessage, quotaLimit, QuotaLimiter } from "./rate-limit";
import { reconnectRejection } from "./ws/reconnect-policy";
import { forwardedClientIp } from "./client-ip";
import { assignedRole } from "./ws/role";
import { WsError } from "./errors";

test("reconnect restores only an admitted participant in an open room", () => {
  assert.equal(reconnectRejection("open", "ADMITTED"), null);
});

test("reconnect does not bypass manual admission", () => {
  assert.deepEqual(reconnectRejection("open", "WAITING"), {
    code: "NOT_ADMITTED",
    message: "This participant is waiting for host approval",
  });
});

test("reconnect does not enter a locked room", () => {
  assert.deepEqual(reconnectRejection("locked", "ADMITTED"), {
    code: "ROOM_LOCKED",
    message: "The host locked this session",
  });
});

test("reconnect does not resurrect a departed or denied participant", () => {
  for (const state of ["LEFT", "REMOVED", "DENIED"] as const) {
    assert.equal(reconnectRejection("open", state)?.code, "FORBIDDEN");
  }
  assert.equal(reconnectRejection("open", null)?.code, "FORBIDDEN");
});

test("quota errors use the configured limit and hide the wire type", () => {
  assert.equal(quotaLimit("chat_send"), 5);
  assert.equal(
    quotaErrorMessage("chat_send"),
    "Slow down — you can send 5 chat messages at a time",
  );
  assert.equal(quotaErrorMessage("chat_send").includes("chat_send"), false);
});

test("quota limiter rejects messages beyond the configured limit", () => {
  const limiter = new QuotaLimiter();
  for (let index = 0; index < 5; index += 1) {
    assert.equal(limiter.check("chat_send"), true);
  }
  assert.equal(limiter.check("chat_send"), false);
});

test("forwarded client IP skips only the configured trusted proxies", () => {
  assert.equal(forwardedClientIp("203.0.113.9, 10.0.0.1", 1), "10.0.0.1");
  assert.equal(
    forwardedClientIp(["203.0.113.9, 10.0.0.1", "10.0.0.2"], 2),
    "10.0.0.1",
  );
  // A truncated header was supplied by the client; callers must fall back.
  assert.equal(forwardedClientIp("203.0.113.9", 2), null);
  assert.equal(forwardedClientIp("203.0.113.9", 0), null);
  assert.equal(forwardedClientIp(undefined, 1), null);
  assert.equal(forwardedClientIp(" , ", 1), null);
});

test("assigned roles default to VIEWER and reject unknown values", () => {
  assert.equal(assignedRole(undefined), "VIEWER");
  assert.equal(assignedRole({}), "VIEWER");
  assert.equal(assignedRole({ role: null }), "VIEWER");
  assert.equal(assignedRole({ role: "EDITOR" }), "EDITOR");
  assert.equal(assignedRole({ role: "CO_HOST" }), "CO_HOST");
  for (const role of ["HOST", "GUEST", "ADMIN", 1, true] as const) {
    assert.throws(
      () => assignedRole({ role }),
      (error: unknown) =>
        error instanceof WsError &&
        error.code === "INVALID_MESSAGE" &&
        error.message === "Invalid role",
    );
  }
});

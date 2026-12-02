/**
 * Regression: a guest edit must survive an immediate host folder reload.
 *
 * The host's 750ms debounced disk write used to be cancelled when the reloaded
 * page reattached the folder, so the guest's last keystrokes disappeared from
 * both the editors and the host's disk. This drives the real Worker protocol:
 *
 *   guest edit -> host reattach (same folder id) -> pending write flushed
 *   -> workspace reset -> guest reopens the file and still sees the edit.
 *
 * Run against a local Worker:
 *   SMOKE_APP_URL=http://127.0.0.1:8787 \
 *   SMOKE_WS_URL=ws://127.0.0.1:8787/ws \
 *   npm run ws:host-reload-smoke
 */
import * as Y from "yjs";

import { createSmokeHarness } from "./lib/ws-smoke-harness";

const harness = createSmokeHarness({
  appUrl: process.env.SMOKE_APP_URL ?? "http://127.0.0.1:8787",
  wsUrl: process.env.SMOKE_WS_URL ?? "ws://127.0.0.1:8787/ws",
  idPrefix: "host-reload",
  timeoutMs: 10_000,
  autoApplyYjs: true,
  appVersion: "host-reload-smoke",
});
const { Peer, check, joinPayload, createRoom, waitForText } = harness;

const RACE = `RACE-${Date.now()}`;

async function main(): Promise<void> {
  console.log("\n[1] host and guest join, host attaches a local folder");
  const room = await createRoom("Reload Host");
  const host = await Peer.connect("host", room.roomKey);
  host.send(
    "join_room",
    joinPayload(room.roomKey, "Reload Host", room.hostToken),
  );
  const hostState = await host.waitFor("room_state");
  await host.waitFor("admitted");

  const guest = await Peer.connect("guest", room.roomKey);
  const guestDoc = new Y.Doc();
  guest.docs.add(guestDoc);
  guest.send("join_room", joinPayload(room.roomKey, "Reload Guest"));
  const guestState = await guest.waitFor("room_state");
  await guest.waitFor("admitted");
  check(guestState.data.self.role === "VIEWER", "guest starts as VIEWER");

  // A second guest follows the file so the test can observe when the first
  // guest's update is durable and broadcast (the sender is excluded).
  const observer = await Peer.connect("observer", room.roomKey);
  observer.send("join_room", joinPayload(room.roomKey, "Reload Observer"));
  await observer.waitFor("room_state");
  await observer.waitFor("admitted");

  host.send("host_action", {
    action: "grant_edit",
    targetId: guestState.data.self.id,
  });
  await guest.waitFor(
    "permission_changed",
    (message) => message.data.canEdit === true,
  );
  check(true, "host grants the guest edit access");

  const workspaceId = `ws-reload-${Date.now()}`;
  const mtime = Date.now();
  const snapshot = [
    { path: "index.html", kind: "file" as const, size: 5, mtime },
  ];
  host.send("fs_bridge_attach", {
    connected: true,
    rootName: "Codesync Test",
    workspaceId,
    snapshot,
  });
  const firstReset = await host.waitFor(
    "workspace_reset",
    (message) => message.data.rootName === "Codesync Test",
  );
  const firstFile = firstReset.data.files.find(
    (file) => file.path === "index.html",
  );
  if (!firstFile) throw new Error("index.html missing from first reset");
  check(true, "host folder attached with a fresh workspace generation");

  console.log("\n[2] guest opens the file and edits it");
  const disk = new Map<string, string>([["index.html", "base\n"]]);
  guest.send("file_op", {
    op: "open",
    fileId: firstFile.fileId,
    path: firstFile.path,
  });
  const read = await host.waitFor(
    "fs_request",
    (message) =>
      message.data.op === "read" && message.data.fileId === firstFile.fileId,
  );
  host.send("fs_file_content", {
    requestId: read.data.requestId,
    fileId: firstFile.fileId,
    content: disk.get("index.html") ?? "",
    mtime,
  });
  await guest.waitFor(
    "yjs_sync",
    (message) => message.data.fileId === firstFile.fileId,
  );
  check(
    (await waitForText(guestDoc, ["base"])).includes("base"),
    "guest received the disk contents",
  );
  // Open only after the document is seeded, otherwise this would race a
  // second host read that the test does not answer.
  observer.send("file_op", {
    op: "open",
    fileId: firstFile.fileId,
    path: firstFile.path,
  });
  await observer.waitFor(
    "yjs_sync",
    (message) => message.data.fileId === firstFile.fileId,
  );

  const guestText = guestDoc.getText("content");
  guestText.insert(guestText.length, `${RACE}\n`);
  guest.send("yjs_update", {
    fileId: firstFile.fileId,
    update: Buffer.from(Y.encodeStateAsUpdate(guestDoc)).toString("base64"),
  });
  await observer.waitFor("yjs_sync", (message) => {
    if (message.data.fileId !== firstFile.fileId) return false;
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Buffer.from(message.data.update, "base64"));
    return doc.getText("content").toString().includes(RACE);
  });
  check(true, "guest edit is durable and broadcast before the reload");

  console.log("\n[3] host reloads and reattaches the same folder immediately");
  // Reattach well inside the 750ms write debounce, like a page reload.
  host.send("fs_bridge_attach", {
    connected: true,
    rootName: "Codesync Test",
    workspaceId,
    snapshot,
  });
  const write = await host.waitFor(
    "fs_request",
    (message) =>
      message.data.op === "write" &&
      message.data.path === "index.html" &&
      (message.data.content ?? "").includes(RACE),
  );
  check(
    (write.data.content ?? "").includes(RACE),
    "pending guest edit is written to the host disk before the reset",
  );
  disk.set("index.html", write.data.content ?? "");
  host.send("fs_ack", {
    requestId: write.data.requestId,
    ok: true,
    fileId: write.data.fileId,
    path: write.data.path,
  });

  const secondReset = await host.waitFor(
    "workspace_reset",
    (message) =>
      message.data.rootName === "Codesync Test" &&
      message.data.files.some(
        (file) =>
          file.path === "index.html" && file.fileId !== firstFile.fileId,
      ),
  );
  await guest.waitFor(
    "workspace_reset",
    (message) =>
      message.data.rootName === "Codesync Test" &&
      message.data.files.some(
        (file) =>
          file.path === "index.html" && file.fileId !== firstFile.fileId,
      ),
  );
  const secondFile = secondReset.data.files.find(
    (file) => file.path === "index.html",
  );
  if (!secondFile) throw new Error("index.html missing from second reset");
  check(
    secondFile.fileId !== firstFile.fileId,
    "reattach starts a new workspace generation",
  );
  check(
    (disk.get("index.html") ?? "").includes(RACE),
    "host disk keeps the guest edit after the reload",
  );

  console.log("\n[4] guest reopens the reloaded workspace");
  const reopenedDoc = new Y.Doc();
  guest.docs.add(reopenedDoc);
  guest.send("file_op", {
    op: "open",
    fileId: secondFile.fileId,
    path: secondFile.path,
  });
  const reread = await host.waitFor(
    "fs_request",
    (message) =>
      message.data.op === "read" && message.data.fileId === secondFile.fileId,
  );
  host.send("fs_file_content", {
    requestId: reread.data.requestId,
    fileId: secondFile.fileId,
    content: disk.get("index.html") ?? "",
    mtime,
  });
  await guest.waitFor(
    "yjs_sync",
    (message) => message.data.fileId === secondFile.fileId,
  );
  const reopened = await waitForText(reopenedDoc, [RACE]);
  check(reopened.includes(RACE), "guest still sees the edit after the reload");

  check(
    !host.messages.some((message) => message.type === "error"),
    "no error frames reached the host",
  );
  check(
    !guest.messages.some((message) => message.type === "error"),
    "no error frames reached the guest",
  );
  check(hostState.data.self.role === "HOST", "host identity stable");

  host.close();
  guest.close();
  observer.close();
}

main()
  .then(() => {
    if (harness.failures > 0) {
      console.error(`\n${harness.failures} check(s) failed`);
      process.exit(1);
    }
    console.log("\nAll host-reload checks passed");
    process.exit(0);
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });

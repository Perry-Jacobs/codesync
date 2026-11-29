import * as Y from "yjs";
import { createSmokeHarness } from "./lib/ws-smoke-harness";

const harness = createSmokeHarness({
  appUrl: process.env.SMOKE_APP_URL ?? "http://localhost:3000",
  wsUrl: process.env.SMOKE_WS_URL ?? "ws://localhost:3000/ws",
  idPrefix: "two",
  timeoutMs: 8000,
  autoApplyYjs: true,
  appVersion: "two-guest-smoke",
});
const { Peer, check, joinPayload, createRoom, waitForText } = harness;

async function main(): Promise<void> {
  console.log("\n[1] host + two guests join");
  const room = await createRoom("Two Guest Host");
  const host = await Peer.connect("host", room.roomKey);
  const hostDoc = new Y.Doc();
  host.docs.add(hostDoc);
  host.send(
    "join_room",
    joinPayload(room.roomKey, "Two Guest Host", room.hostToken),
  );
  const hostState = await host.waitFor("room_state");
  const hostAdmitted = await host.waitFor("admitted");
  check(hostState.data.self.role === "HOST", "host is HOST");
  check(
    hostAdmitted.data.self.id === hostState.data.self.id,
    "host identity stable",
  );

  const guestA = await Peer.connect("guest-a", room.roomKey);
  const aDoc = new Y.Doc();
  guestA.docs.add(aDoc);
  guestA.send("join_room", joinPayload(room.roomKey, "Guest A"));
  const aState = await guestA.waitFor("room_state");
  const aAdmitted = await guestA.waitFor("admitted");
  check(aState.data.self.role === "VIEWER", "guest A is VIEWER");
  check(aState.data.participants.length === 2, "guest A sees host and itself");

  const guestB = await Peer.connect("guest-b", room.roomKey);
  const bDoc = new Y.Doc();
  guestB.docs.add(bDoc);
  guestB.send("join_room", joinPayload(room.roomKey, "Guest B"));
  const bState = await guestB.waitFor("room_state");
  const bAdmitted = await guestB.waitFor("admitted");
  check(
    bState.data.participants.length === 3,
    "guest B sees all three participants",
  );
  const aId = aState.data.self.id;
  const bId = bState.data.self.id;
  await host.waitFor(
    "participant_joined",
    (m) => m.data.participant.id === bId,
  );
  check(true, "host received both guest join events");

  console.log("\n[2] file creation and snapshot fan-out");
  host.send("file_op", { op: "create", path: "shared.md" });
  const created = await host.waitFor(
    "file_changed",
    (m) => m.data.path === "shared.md",
  );
  const file = created.data.meta;
  if (!file) throw new Error("shared.md metadata missing");
  await guestA.waitFor(
    "file_changed",
    (m) => m.data.meta?.fileId === file.fileId,
  );
  await guestB.waitFor(
    "file_changed",
    (m) => m.data.meta?.fileId === file.fileId,
  );
  check(true, "both guests received the new file");

  host.send("file_op", { op: "open", fileId: file.fileId, path: file.path });
  await host.waitFor("yjs_sync", (m) => m.data.fileId === file.fileId);
  hostDoc.getText("content").insert(0, "Host seed\n");
  host.send("yjs_update", {
    fileId: file.fileId,
    update: Buffer.from(Y.encodeStateAsUpdate(hostDoc)).toString("base64"),
  });
  await waitForText(hostDoc, ["Host seed"]);

  guestA.send("file_op", { op: "open", fileId: file.fileId, path: file.path });
  guestB.send("file_op", { op: "open", fileId: file.fileId, path: file.path });
  await guestA.waitFor("yjs_sync", (m) => m.data.fileId === file.fileId);
  await guestB.waitFor("yjs_sync", (m) => m.data.fileId === file.fileId);
  check(
    (await waitForText(aDoc, ["Host seed"])).includes("Host seed"),
    "guest A applied snapshot",
  );
  check(
    (await waitForText(bDoc, ["Host seed"])).includes("Host seed"),
    "guest B applied snapshot",
  );

  console.log("\n[3] permissions for both guests");
  host.send("host_action", { action: "grant_edit", targetId: aId });
  host.send("host_action", { action: "grant_edit", targetId: bId });
  const aGrant = await guestA.waitFor("permission_changed");
  const bGrant = await guestB.waitFor("permission_changed");
  check(aGrant.data.canEdit && bGrant.data.canEdit, "both guests can edit");

  console.log("\n[4] three-way concurrent Yjs convergence");
  const edits: Array<[InstanceType<typeof Peer>, Y.Doc, string]> = [
    [host, hostDoc, "Host edit\n"],
    [guestA, aDoc, "Guest A edit\n"],
    [guestB, bDoc, "Guest B edit\n"],
  ];
  for (const [peer, doc, marker] of edits) {
    const text = doc.getText("content");
    text.insert(text.length, marker);
    peer.send("yjs_update", {
      fileId: file.fileId,
      update: Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64"),
    });
  }
  const allMarkers = ["Host edit", "Guest A edit", "Guest B edit"];
  const [hostText, aText, bText] = await Promise.all([
    waitForText(hostDoc, allMarkers),
    waitForText(aDoc, allMarkers),
    waitForText(bDoc, allMarkers),
  ]);
  check(
    hostText === aText && aText === bText,
    "all three documents converged identically",
  );
  check(
    allMarkers.every((m) => hostText.includes(m)),
    "converged text contains all three edits",
  );

  console.log("\n[5] revoke one editor, keep the other");
  host.send("host_action", { action: "revoke_edit", targetId: aId });
  await guestA.waitFor("permission_changed", (m) => m.data.canEdit === false);
  aDoc
    .getText("content")
    .insert(aDoc.getText("content").length, "A must fail\n");
  guestA.send("yjs_update", {
    fileId: file.fileId,
    update: Buffer.from(Y.encodeStateAsUpdate(aDoc)).toString("base64"),
  });
  const forbidden = await guestA.waitFor("error");
  check(forbidden.data.code === "FORBIDDEN", "revoked guest A cannot write");
  bDoc
    .getText("content")
    .insert(bDoc.getText("content").length, "B still edits\n");
  guestB.send("yjs_update", {
    fileId: file.fileId,
    update: Buffer.from(Y.encodeStateAsUpdate(bDoc)).toString("base64"),
  });
  check(
    (await waitForText(hostDoc, ["B still edits"])).includes("B still edits"),
    "guest B still writes after A is revoked",
  );

  console.log("\n[6] presence, media, chat, WebRTC relay");
  guestB.send("cursor_move", { fileId: file.fileId, line: 1, column: 2 });
  const cursor = await host.waitFor("cursor");
  check(
    cursor.data.participantId === bId,
    "host received editor guest B cursor",
  );
  guestA.send("media_state", { mic: true, cam: true, screen: false });
  const micDenied = await guestA.waitFor(
    "error",
    (m) => m.data.code === "FORBIDDEN",
  );
  const mediaMuted = await host.waitFor(
    "participant_updated",
    (m) => m.data.participant.id === aId && m.data.participant.cam,
  );
  check(
    micDenied.data.code === "FORBIDDEN" && !mediaMuted.data.participant.mic,
    "viewer camera updates but mic is denied until speak is granted",
  );
  host.send("host_action", { action: "grant_speak", targetId: aId });
  await guestA.waitFor("permission_changed", (m) => m.data.canSpeak === true);
  guestA.send("media_state", { mic: true, cam: true, screen: false });
  const media = await host.waitFor(
    "participant_updated",
    (m) => m.data.participant.id === aId && m.data.participant.mic,
  );
  check(
    media.data.participant.mic,
    "host received guest A mic after speak grant",
  );
  guestB.send("chat_send", {
    body: "hello from B",
    clientMsgId: "two-guest-chat",
  });
  const [chatHost, chatA] = await Promise.all([
    host.waitFor("chat_message", (m) => m.data.message.body === "hello from B"),
    guestA.waitFor(
      "chat_message",
      (m) => m.data.message.body === "hello from B",
    ),
  ]);
  check(
    chatHost.data.message.body === chatA.data.message.body,
    "chat reached host and guest A",
  );
  guestA.send("webrtc_signal", {
    targetId: bId,
    signal: { type: "offer", sdp: "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\n" },
  });
  const signal = await guestB.waitFor("webrtc_signal");
  check(signal.data.fromId === aId, "guest B received guest A WebRTC offer");

  console.log("\n[7] guest reconnect preserves identity and revocation");
  const aToken = aAdmitted.data.reconnectToken;
  guestA.close();
  await new Promise((resolve) => setTimeout(resolve, 250));
  const aReconnect = await Peer.connect("guest-a-reconnect", room.roomKey);
  const aReconnectDoc = new Y.Doc();
  aReconnect.docs.add(aReconnectDoc);
  aReconnect.send(
    "join_room",
    joinPayload(room.roomKey, "Guest A", undefined, aToken),
  );
  const aRejoinState = await aReconnect.waitFor("room_state");
  const aRejoin = await aReconnect.waitFor("admitted");
  check(
    aRejoinState.data.self.id === aId,
    "guest A reconnected as the same participant",
  );
  check(
    aRejoin.data.self.canEdit === false,
    "revoked edit permission survived reconnect",
  );
  aReconnect.send("file_op", {
    op: "open",
    fileId: file.fileId,
    path: file.path,
  });
  await aReconnect.waitFor("yjs_sync", (m) => m.data.fileId === file.fileId);
  check(
    (await waitForText(aReconnectDoc, ["B still edits"])).includes(
      "B still edits",
    ),
    "reconnected guest A receives latest snapshot",
  );

  console.log("\n[8] kick guest B and reject the old credential");
  const bToken = bAdmitted.data.reconnectToken;
  host.send("host_action", { action: "kick", targetId: bId });
  await guestB.waitFor("kicked");
  const left = await aReconnect.waitFor(
    "participant_left",
    (m) => m.data.participantId === bId && m.data.reason === "kicked",
  );
  check(left.data.reason === "kicked", "guest A saw guest B kicked");
  const bReconnect = await Peer.connect("guest-b-reconnect", room.roomKey);
  bReconnect.send(
    "join_room",
    joinPayload(room.roomKey, "Guest B", undefined, bToken),
  );
  const bRejected = await bReconnect.waitFor("error");
  check(
    bRejected.data.code === "FORBIDDEN",
    "kicked guest B cannot reuse the old token",
  );

  console.log("\n[9] end session");
  host.send("host_action", { action: "end_session" });
  await host.waitFor("room_ended");
  const endedA = await aReconnect.waitFor("room_ended");
  check(
    endedA.data.reason === "host_ended",
    "remaining guest was told the session ended",
  );
  const lookup = await fetch(`${harness.appUrl}/api/rooms/${room.roomKey}`, {
    signal: AbortSignal.timeout(8000),
  });
  check(lookup.status === 410, "ended key lookup returns 410");

  host.close();
  aReconnect.close();
  bReconnect.close();
  console.log(
    harness.failures === 0
      ? "\nAll host + two-guest checks passed.\n"
      : `\n${harness.failures} check(s) failed.\n`,
  );
  process.exit(harness.failures === 0 ? 0 : 1);
}

main().catch((error: unknown) => {
  console.error("\nTwo-guest smoke crashed:", error);
  process.exit(1);
});

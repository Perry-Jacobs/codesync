import assert from "node:assert/strict";
import { test } from "node:test";
import { RoomDurableObject } from "./room-do";

const STATE_KEY = "room-state";
const PENDING_WRITES_KEY = "pending-host-writes";
const HOST_DETACH_KEY = "host-detach-at";

class FakeStorage {
  readonly values = new Map<string, unknown>();
  alarm: number | null = null;

  async get<T>(key: string): Promise<T | undefined> {
    return this.values.get(key) as T | undefined;
  }

  async put(key: string, value: unknown): Promise<void> {
    this.values.set(key, value);
  }

  async delete(key: string): Promise<boolean> {
    return this.values.delete(key);
  }

  async deleteAll(): Promise<void> {
    this.values.clear();
  }

  async transaction<T>(
    run: (txn: {
      get: <V>(key: string) => Promise<V | undefined>;
      put: (key: string, value: unknown) => Promise<void>;
    }) => Promise<T>,
  ): Promise<T> {
    return run({
      get: async <V>(key: string) => this.values.get(key) as V | undefined,
      put: async (key: string, value: unknown) => {
        this.values.set(key, value);
      },
    });
  }

  async getAlarm(): Promise<number | null> {
    return this.alarm;
  }

  async setAlarm(at: number): Promise<void> {
    this.alarm = at;
  }

  async deleteAlarm(): Promise<void> {
    this.alarm = null;
  }
}

function state(overrides: Record<string, unknown> = {}) {
  const now = Date.now();
  const { room: roomOverrides, ...rest } = overrides;
  return {
    room: {
      id: "room_1",
      key: `zk-${"a".repeat(18)}`,
      title: "Test",
      status: "open",
      admitMode: "auto",
      hostParticipantId: "p_host",
      allowGuestScreenShare: false,
      maxParticipants: 8,
      workspaceMode: "virtual",
      rootName: null,
      createdAt: now,
      lastActivityAt: now,
      ...(roomOverrides as object | undefined),
    },
    participants: {
      p_host: {
        id: "p_host",
        name: "Host",
        role: "HOST",
        color: "#fff",
        state: "ADMITTED",
        canEdit: true,
        canSpeak: true,
        mic: false,
        cam: false,
        screen: false,
        handRaised: false,
        typing: false,
        joinedAt: now,
        socketId: null,
        lastSeenAt: now,
      },
    },
    waiting: [],
    chat: [],
    files: [],
    hostCredential: null,
    reconnectCredentials: {},
    pendingFs: {},
    ...rest,
  };
}

function makeRoom(
  webSockets: Array<{
    deserializeAttachment(): unknown;
    close: () => void;
  }> = [],
) {
  const storage = new FakeStorage();
  const ctx = {
    storage,
    getWebSockets: () => webSockets,
    acceptWebSocket: () => undefined,
  };
  const room = new RoomDurableObject(
    ctx as unknown as DurableObjectState,
    { ROOM_TTL_SECONDS: "3600" } as unknown as never,
  );
  return { room, storage };
}

test("failed alarm host writes stay pending and retry", async () => {
  const { room, storage } = makeRoom();
  const entry = { actorId: "p_host", fileId: "f_aaaaaaaaaa", path: "a.md" };
  await storage.put(PENDING_WRITES_KEY, [entry]);
  let attempts = 0;
  (room as unknown as { flushHostWrite: unknown }).flushHostWrite =
    async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("host offline");
    };

  await room.alarm();
  assert.equal(attempts, 1);
  assert.deepEqual(await storage.get(PENDING_WRITES_KEY), [entry]);
  assert.ok(storage.alarm !== null, "retry alarm was armed");

  await room.alarm();
  assert.equal(attempts, 2);
  assert.equal(await storage.get(PENDING_WRITES_KEY), undefined);
});

test("host reattach flushes pending writes before replacing the workspace", async () => {
  const now = Date.now();
  const { room, storage } = makeRoom();
  const base = state({
    room: {
      hostParticipantId: "p_host",
      workspaceMode: "local-fs",
      rootName: "project",
      workspaceId: "ws-1",
    },
    files: [
      {
        fileId: "f_old",
        path: "a.md",
        kind: "file",
        size: 1,
        mtime: now,
        lang: "markdown",
      },
    ],
  });
  await storage.put(STATE_KEY, base);
  await storage.put(PENDING_WRITES_KEY, [
    { actorId: "p_host", fileId: "f_old", path: "a.md" },
  ]);

  const order: string[] = [];
  (room as unknown as { flushHostWrite: unknown }).flushHostWrite =
    async () => {
      order.push("flush");
    };
  (room as unknown as { documentRequest: unknown }).documentRequest =
    async () => {
      order.push("delete-doc");
      return {};
    };
  (room as unknown as { broadcast: unknown }).broadcast = async () => {
    order.push("broadcast");
  };

  await (
    room as unknown as {
      handleBridgeAttach: (
        actor: typeof base.participants.p_host,
        data: {
          connected: boolean;
          rootName: string;
          workspaceId: string;
          snapshot: Array<{
            path: string;
            kind: "file" | "dir";
            size: number;
            mtime: number;
          }>;
        },
      ) => Promise<void>;
    }
  ).handleBridgeAttach(base.participants.p_host, {
    connected: true,
    rootName: "project",
    workspaceId: "ws-1",
    snapshot: [{ path: "a.md", kind: "file", size: 1, mtime: now }],
  });

  assert.equal(order[0], "flush", "pending write is flushed before replace");
  assert.equal(await storage.get(PENDING_WRITES_KEY), undefined);
  const next = (await storage.get(STATE_KEY)) as {
    room: { workspaceId?: string | null };
  };
  assert.equal(next.room.workspaceId, "ws-1");
});

test("host reattach to a different folder discards its pending writes", async () => {
  const now = Date.now();
  const { room, storage } = makeRoom();
  const base = state({
    room: {
      hostParticipantId: "p_host",
      workspaceMode: "local-fs",
      rootName: "project",
      workspaceId: "ws-1",
    },
    files: [
      {
        fileId: "f_old",
        path: "a.md",
        kind: "file",
        size: 1,
        mtime: now,
        lang: "markdown",
      },
    ],
  });
  await storage.put(STATE_KEY, base);
  await storage.put(PENDING_WRITES_KEY, [
    { actorId: "p_host", fileId: "f_old", path: "a.md" },
  ]);

  let flushes = 0;
  (room as unknown as { flushHostWrite: unknown }).flushHostWrite =
    async () => {
      flushes += 1;
    };
  (room as unknown as { documentRequest: unknown }).documentRequest =
    async () => ({});
  (room as unknown as { broadcast: unknown }).broadcast = async () => undefined;

  await (
    room as unknown as {
      handleBridgeAttach: (
        actor: typeof base.participants.p_host,
        data: {
          connected: boolean;
          rootName: string;
          workspaceId: string;
          snapshot: Array<{
            path: string;
            kind: "file" | "dir";
            size: number;
            mtime: number;
          }>;
        },
      ) => Promise<void>;
    }
  ).handleBridgeAttach(base.participants.p_host, {
    connected: true,
    rootName: "project",
    workspaceId: "ws-2",
    snapshot: [{ path: "a.md", kind: "file", size: 1, mtime: now }],
  });

  assert.equal(flushes, 0);
  assert.equal(await storage.get(PENDING_WRITES_KEY), undefined);
});

test("ended room keeps a tombstone, then purges", async () => {
  const now = Date.now();
  const { room, storage } = makeRoom();
  await storage.put(
    STATE_KEY,
    state({ room: { status: "ended", lastActivityAt: now - 61_000 } }),
  );
  await room.alarm();
  assert.equal(await storage.get(STATE_KEY), undefined);

  const recent = makeRoom();
  await recent.storage.put(
    STATE_KEY,
    state({ room: { status: "ended", lastActivityAt: now } }),
  );
  await recent.room.alarm();
  assert.ok(await recent.storage.get(STATE_KEY), "recent tombstone survives");
  assert.ok((recent.storage.alarm ?? 0) >= now + 59_000);
});

test("expired host detach resets a local-fs workspace", async () => {
  const { room, storage } = makeRoom();
  await storage.put(
    STATE_KEY,
    state({ room: { workspaceMode: "local-fs", rootName: "project" } }),
  );
  await storage.put(HOST_DETACH_KEY, Date.now() - 1);
  let reset = 0;
  (
    room as unknown as { resetWorkspaceToVirtual: unknown }
  ).resetWorkspaceToVirtual = async () => {
    reset += 1;
  };

  await room.alarm();
  assert.equal(reset, 1);
  assert.equal(await storage.get(HOST_DETACH_KEY), undefined);
});

test("message accounting preserves the auth deadline", async () => {
  let closed = 0;
  const deadline = Date.now() + 60_000;
  let stored: Record<string, unknown> | null = {
    socketId: "s_1",
    authDeadline: deadline,
    files: [],
    messageCount: 0,
    rateStartedAt: 0,
    chatCount: 0,
    chatWindowStart: 0,
  };
  const socket = {
    deserializeAttachment: () => stored,
    serializeAttachment: (value: Record<string, unknown>) => {
      stored = value;
    },
    send: () => undefined,
    close: () => {
      closed += 1;
    },
  };
  const { room } = makeRoom([socket]);
  await room.webSocketMessage(
    socket as unknown as WebSocket,
    JSON.stringify({
      v: 1,
      id: "m_1",
      type: "ping",
      ts: Date.now(),
      data: { t: Date.now() },
    }),
  );
  assert.equal(stored?.authDeadline, deadline);
  await room.alarm();
  assert.equal(closed, 0, "an unexpired auth deadline must not close early");
});

test("alarm closes sockets past their auth deadline", async () => {
  let closed = 0;
  const socket = {
    deserializeAttachment: () => ({
      socketId: "s_1",
      authDeadline: Date.now() - 1,
      files: [],
      messageCount: 0,
      rateStartedAt: 0,
      chatCount: 0,
      chatWindowStart: 0,
    }),
    close: () => {
      closed += 1;
    },
  };
  const { room } = makeRoom([socket]);
  await room.alarm();
  assert.equal(closed, 1);
});

test("admit_all reports a partial result instead of failing", async () => {
  const now = Date.now();
  const { room, storage } = makeRoom();
  const base = state({ room: { maxParticipants: 3 } });
  base.participants.p_host.socketId = "s_host";
  base.participants.p_live = {
    ...base.participants.p_host,
    id: "p_live",
    name: "Live",
    socketId: "s_live",
  };
  base.participants.p_wait1 = {
    ...base.participants.p_host,
    id: "p_wait1",
    name: "Wait One",
    role: "VIEWER",
    state: "WAITING",
    canEdit: false,
    canSpeak: false,
    socketId: "s_wait1",
  };
  base.participants.p_wait2 = {
    ...base.participants.p_wait1,
    id: "p_wait2",
    name: "Wait Two",
    socketId: "s_wait2",
  };
  base.waiting = ["p_wait1", "p_wait2"];
  base.participants.p_host.lastSeenAt = now;
  await storage.put(STATE_KEY, base);

  const sent: Array<{ type: string; data: unknown }> = [];
  (room as unknown as Record<string, unknown>).sendToParticipant = (
    _id: string,
    type: string,
    data: unknown,
  ) => {
    sent.push({ type, data });
  };
  await (
    room as unknown as {
      handleHostAction: (
        actor: typeof base.participants.p_host,
        data: { action: "admit_all" },
      ) => Promise<void>;
    }
  ).handleHostAction(base.participants.p_host, { action: "admit_all" });

  const report = sent.find((entry) => entry.type === "host_action");
  assert.ok(report, "partial result was sent to the host");
  assert.deepEqual(report.data, {
    action: "admit_all",
    actorId: "p_host",
    payload: { admitted: 1, remaining: 1 },
  });
});

test("set_role rejects unknown roles and defaults a missing role to VIEWER", async () => {
  const { room, storage } = makeRoom();
  const base = state();
  base.participants.p_editor = {
    ...base.participants.p_host,
    id: "p_editor",
    name: "Editor",
    role: "EDITOR",
    socketId: "s_editor",
  };
  await storage.put(STATE_KEY, base);
  (room as unknown as { broadcast: unknown }).broadcast = async () => undefined;

  const hostAction = (data: Record<string, unknown>) =>
    (
      room as unknown as {
        handleHostAction: (
          actor: typeof base.participants.p_host,
          data: Record<string, unknown>,
        ) => Promise<void>;
      }
    ).handleHostAction(base.participants.p_host, data);

  await assert.rejects(
    hostAction({
      action: "set_role",
      targetId: "p_editor",
      payload: { role: "OWNER" },
    }),
    (error: unknown) =>
      error instanceof Error &&
      (error as { code?: string }).code === "INVALID_MESSAGE" &&
      error.message === "Invalid role",
  );
  const unchanged = (await storage.get(STATE_KEY)) as typeof base;
  assert.equal(unchanged.participants.p_editor.role, "EDITOR");

  await hostAction({ action: "set_role", targetId: "p_editor" });
  const updated = (await storage.get(STATE_KEY)) as typeof base;
  assert.equal(updated.participants.p_editor.role, "VIEWER");
  assert.equal(updated.participants.p_editor.canEdit, false);
});

test("request_speak is ignored when enabled is false", async () => {
  const { room, storage } = makeRoom();
  const base = state();
  base.participants.p_guest = {
    ...base.participants.p_host,
    id: "p_guest",
    name: "Guest",
    role: "VIEWER",
    canEdit: false,
    canSpeak: false,
    socketId: "s_guest",
  };
  await storage.put(STATE_KEY, base);

  const sent: string[] = [];
  let stored: Record<string, unknown> = {
    socketId: "s_guest",
    participantId: "p_guest",
    files: [],
    messageCount: 0,
    rateStartedAt: Date.now(),
    chatCount: 0,
    chatWindowStart: 0,
    authDeadline: Date.now() + 60_000,
  };
  const socket = {
    deserializeAttachment: () => stored,
    serializeAttachment: (value: Record<string, unknown>) => {
      stored = value;
    },
    send: (value: string) => sent.push(value),
    close: () => undefined,
  };
  let requests = 0;
  (
    room as unknown as { sendPermissionRequests: unknown }
  ).sendPermissionRequests = async () => {
    requests += 1;
  };

  const message = (enabled: boolean) =>
    JSON.stringify({
      v: 1,
      id: `m_${enabled}`,
      type: "request_speak",
      ts: Date.now(),
      data: { enabled },
    });
  await room.webSocketMessage(socket as unknown as WebSocket, message(false));
  assert.equal(requests, 0);
  await room.webSocketMessage(socket as unknown as WebSocket, message(true));
  assert.equal(requests, 1);
});

test("invalid workspace snapshots leave the current workspace untouched", async () => {
  const now = Date.now();
  const { room, storage } = makeRoom();
  const file = {
    fileId: "f_old",
    path: "a.md",
    kind: "file" as const,
    size: 1,
    mtime: now,
    lang: "markdown",
  };
  const base = state({
    room: {
      workspaceMode: "local-fs",
      rootName: "project",
      workspaceId: "ws-1",
    },
    files: [file],
  });
  await storage.put(STATE_KEY, base);

  await assert.rejects(
    (
      room as unknown as {
        handleBridgeAttach: (
          actor: typeof base.participants.p_host,
          data: Record<string, unknown>,
        ) => Promise<void>;
      }
    ).handleBridgeAttach(base.participants.p_host, {
      connected: true,
      rootName: "other",
      workspaceId: "ws-2",
      snapshot: [
        { path: "dup.md", kind: "file", size: 1, mtime: now },
        { path: "dup.md", kind: "file", size: 1, mtime: now },
      ],
    }),
    (error: unknown) =>
      error instanceof Error && (error as { code?: string }).code === "INVALID_MESSAGE",
  );
  const after = (await storage.get(STATE_KEY)) as typeof base;
  assert.equal(after.room.workspaceId, "ws-1");
  assert.deepEqual(after.files, [file]);
});

test("transfer_host requires detaching a local folder first", async () => {
  const { room, storage } = makeRoom();
  const base = state({
    room: { workspaceMode: "local-fs", rootName: "project" },
  });
  base.participants.p_guest = {
    ...base.participants.p_host,
    id: "p_guest",
    name: "Guest",
    role: "VIEWER",
    socketId: "s_guest",
  };
  await storage.put(STATE_KEY, base);

  await assert.rejects(
    (
      room as unknown as {
        handleHostAction: (
          actor: typeof base.participants.p_host,
          data: Record<string, unknown>,
        ) => Promise<void>;
      }
    ).handleHostAction(base.participants.p_host, {
      action: "transfer_host",
      targetId: "p_guest",
    }),
    (error: unknown) =>
      error instanceof Error &&
      (error as { code?: string }).code === "CONFLICT" &&
      error.message.includes("Disconnect the local folder"),
  );
  const after = (await storage.get(STATE_KEY)) as typeof base;
  assert.equal(after.room.hostParticipantId, "p_host");
});

test("cold document seed shares one host read and clears its dedupe entry", async () => {
  const now = Date.now();
  const { room, storage } = makeRoom();
  const file = {
    fileId: "f_aaaaaaaaaa",
    path: "a.md",
    kind: "file" as const,
    size: 0,
    mtime: now,
    lang: "markdown",
  };
  const base = state({
    room: { workspaceMode: "local-fs", rootName: "project" },
    files: [file],
  });
  await storage.put(STATE_KEY, base);

  let seeded = false;
  let statusChecks = 0;
  let hostReads = 0;
  let seedWrites = 0;
  let failRead = false;
  let release: (() => void) | null = null;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  (
    room as unknown as {
      documentRequest: (
        fileId: string,
        method: string,
        pathname: string,
      ) => Promise<unknown>;
    }
  ).documentRequest = async (_fileId, _method, pathname) => {
    if (pathname === "/status") {
      statusChecks += 1;
      return { seeded };
    }
    if (pathname === "/seed") {
      seedWrites += 1;
      seeded = true;
      return { ok: true };
    }
    return {};
  };
  (room as unknown as { requestHost: unknown }).requestHost = async () => {
    hostReads += 1;
    if (failRead) return { ok: false, error: "host offline" };
    if (!seeded && statusChecks === 1) await gate;
    return { ok: true, content: "disk content", mtime: 123 };
  };
  const seedCold = (
    room as unknown as {
      seedColdDocument: (entry: typeof file, requester: string) => Promise<void>;
    }
  ).seedColdDocument.bind(room);

  const first = seedCold(file, "p_host");
  const second = seedCold(file, "p_host");
  for (let tick = 0; tick < 10 && hostReads === 0; tick += 1) {
    await Promise.resolve();
  }
  assert.equal(hostReads, 1, "concurrent seed calls share one host read");
  assert.equal(
    (room as unknown as { pendingSeeds: Map<string, unknown> }).pendingSeeds
      .size,
    1,
  );
  release!();
  await Promise.all([first, second]);
  assert.equal(statusChecks, 1);
  assert.equal(hostReads, 1);
  assert.equal(seedWrites, 1);
  assert.equal(
    (room as unknown as { pendingSeeds: Map<string, unknown> }).pendingSeeds
      .size,
    0,
  );

  seeded = false;
  failRead = true;
  await assert.rejects(seedCold(file, "p_host"));
  assert.equal(
    (room as unknown as { pendingSeeds: Map<string, unknown> }).pendingSeeds
      .size,
    0,
    "a failed seed must not leave a cached promise behind",
  );
  failRead = false;
  await seedCold(file, "p_host");
  assert.equal(hostReads, 3, "retry after failure reads the host again");
  assert.equal(seedWrites, 2);
});

test("purging an ended room closes sockets and settles pending fs responses", async () => {
  const now = Date.now();
  const closed: number[] = [];
  const socket = {
    deserializeAttachment: () => ({
      socketId: "s_1",
      participantId: "p_1",
    }),
    serializeAttachment: () => undefined,
    send: () => undefined,
    close: (code: number) => {
      closed.push(code);
    },
  };
  const { room, storage } = makeRoom([socket]);
  await storage.put(
    STATE_KEY,
    state({
      room: { status: "ended", lastActivityAt: now - 61_000 },
    }),
  );
  let resolved: unknown = null;
  const pendingResponses = (
    room as unknown as {
      pendingResponses: Map<
        string,
        { resolve: (value: unknown) => void; timer: ReturnType<typeof setTimeout> }
      >;
    }
  ).pendingResponses;
  const timer = setTimeout(() => undefined, 60_000);
  pendingResponses.set("req_1", {
    resolve: (value) => {
      resolved = value;
    },
    timer,
  });
  (room as unknown as { documentRequest: unknown }).documentRequest =
    async () => ({});

  await room.alarm();
  assert.deepEqual(closed, [4010]);
  assert.deepEqual(resolved, {
    ok: false,
    error: "This session has expired",
  });
  assert.equal(pendingResponses.size, 0);
  assert.equal(await storage.get(STATE_KEY), undefined);
});

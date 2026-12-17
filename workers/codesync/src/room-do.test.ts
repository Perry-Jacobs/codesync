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
      ...(overrides.room as object),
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
    ...overrides,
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

import { WebSocket } from "ws";
import * as Y from "yjs";
import type { ServerMessage, ServerType } from "@/lib/ws-protocol";

type Waiter = {
  type: ServerType;
  predicate: (message: ServerMessage) => boolean;
  resolve: (message: ServerMessage) => void;
  timer: ReturnType<typeof setTimeout>;
};

export type SmokeHarnessOptions = {
  appUrl: string;
  wsUrl: string;
  idPrefix: string;
  timeoutMs?: number;
  autoApplyYjs?: boolean;
  appVersion?: string;
};

export function createSmokeHarness(options: SmokeHarnessOptions) {
  const timeoutMs = options.timeoutMs ?? 6000;
  let failures = 0;

  function check(condition: unknown, label: string): void {
    if (condition) {
      console.log(`  ✓ ${label}`);
    } else {
      failures += 1;
      console.error(`  ✗ ${label}`);
    }
  }

  class Peer {
    readonly messages: ServerMessage[] = [];
    readonly waiters: Waiter[] = [];
    readonly docs = new Set<Y.Doc>();

    constructor(
      readonly label: string,
      readonly socket: WebSocket,
    ) {
      socket.on("message", (raw: WebSocket.RawData) => {
        const message = JSON.parse(raw.toString()) as ServerMessage;
        this.messages.push(message);
        if (options.autoApplyYjs && message.type === "yjs_sync") {
          for (const doc of this.docs) {
            Y.applyUpdate(doc, Buffer.from(message.data.update, "base64"));
          }
        }
        for (const waiter of [...this.waiters]) {
          if (waiter.type !== message.type || !waiter.predicate(message))
            continue;
          clearTimeout(waiter.timer);
          this.waiters.splice(this.waiters.indexOf(waiter), 1);
          waiter.resolve(message);
        }
      });
    }

    static async connect(label: string, roomKey: string): Promise<Peer> {
      // The Node gateway routes by the join message, while the Worker routes
      // by ?room= before the socket reaches the room Durable Object.
      const endpoint = new URL(options.wsUrl);
      endpoint.searchParams.set("room", roomKey);
      const socket = new WebSocket(endpoint, {
        origin: new URL(options.appUrl).origin,
      });
      const peer = new Peer(label, socket);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          socket.terminate();
          reject(
            new Error(`${label}: timed out connecting to ${options.wsUrl}`),
          );
        }, timeoutMs);
        socket.once("open", () => {
          clearTimeout(timer);
          resolve();
        });
        socket.once("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
      });
      return peer;
    }

    send(type: string, data: unknown): void {
      this.socket.send(
        JSON.stringify({
          v: 1,
          id: `${options.idPrefix}_${Math.random().toString(36).slice(2)}`,
          type,
          ts: Date.now(),
          data,
        }),
      );
    }

    waitFor<T extends ServerType>(
      type: T,
      predicate: (
        message: Extract<ServerMessage, { type: T }>,
      ) => boolean = () => true,
      waitMs = timeoutMs,
    ): Promise<Extract<ServerMessage, { type: T }>> {
      const existing = this.messages.find(
        (message) => message.type === type && predicate(message as never),
      );
      if (existing) {
        this.messages.splice(this.messages.indexOf(existing), 1);
        return Promise.resolve(existing as Extract<ServerMessage, { type: T }>);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.waiters.splice(
            this.waiters.findIndex((entry) => entry.timer === timer),
            1,
          );
          reject(new Error(`${this.label}: timed out waiting for ${type}`));
        }, waitMs);
        this.waiters.push({
          type,
          predicate: predicate as never,
          resolve: resolve as never,
          timer,
        });
      });
    }

    close(): void {
      this.socket.close();
    }
  }

  function joinPayload(
    roomKey: string,
    displayName: string,
    hostToken?: string,
    reconnectToken?: string,
  ) {
    return {
      roomKey,
      displayName,
      hostToken,
      reconnectToken,
      media: { mic: false, cam: false },
      client: {
        supportsFs: false,
        appVersion: options.appVersion ?? "smoke",
      },
    };
  }

  function documentFor(content: string): { doc: Y.Doc; update: string } {
    const doc = new Y.Doc();
    doc.getText("content").insert(0, content);
    const update = Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64");
    return { doc, update };
  }

  async function createRoom(
    hostName: string,
    admitMode: "auto" | "manual" = "auto",
    title = "Smoke session",
  ) {
    const response = await fetch(`${options.appUrl}/api/rooms`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hostName, title, admitMode }),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok)
      throw new Error(
        `create room failed: ${response.status} ${await response.text()}`,
      );
    return (await response.json()) as {
      roomKey: string;
      hostToken: string;
      roomId: string;
    };
  }

  async function waitForText(
    doc: Y.Doc,
    required: string[],
    waitMs = 5000,
  ): Promise<string> {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      const text = doc.getText("content").toString();
      if (required.every((part) => text.includes(part))) return text;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return doc.getText("content").toString();
  }

  return {
    appUrl: options.appUrl,
    wsUrl: options.wsUrl,
    check,
    get failures() {
      return failures;
    },
    Peer,
    joinPayload,
    documentFor,
    createRoom,
    waitForText,
  };
}

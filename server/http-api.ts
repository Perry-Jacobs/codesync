import type { IncomingMessage } from "node:http";
import { createHmac } from "node:crypto";
import {
  createRoomSchema,
  type CreateRoomResponse,
  type RoomInfoResponse,
} from "@/lib/api-types";
import { getEnv } from "@/lib/env";
import { getRedis } from "@/lib/redis";
import { bumpRedisCounter } from "./rate-limit";
import { createRoom } from "./rooms/repository";
import { roomInfoByKey } from "./rooms/info";

const NO_STORE_HEADERS = {
  "cache-control": "no-store, max-age=0, must-revalidate",
  pragma: "no-cache",
} as const;

export async function handleLegacyHttpApi(
  request: IncomingMessage,
): Promise<Response | null> {
  const url = new URL(request.url ?? "/", "http://localhost");
  const path = url.pathname;

  if (path === "/api/health" && request.method === "GET") {
    const env = getEnv();
    return json({
      ok: true,
      version: "0.1.0",
      durableObjects: false,
      turn: Boolean(env.TURN_SERVER.trim()),
    });
  }
  if (path === "/api/rtc/config" && request.method === "GET") {
    return json(rtcConfig());
  }
  if (path === "/api/rooms" && request.method === "GET") {
    const key = url.searchParams.get("key")?.trim();
    if (!key) return apiError(400, "BAD_REQUEST", "Missing key");
    return roomInfoResponse(key);
  }
  if (path === "/api/rooms" && request.method === "POST") {
    return createRoomResponse(request);
  }
  if (path.startsWith("/api/rooms/") && request.method === "GET") {
    const key = decodeURIComponent(path.slice("/api/rooms/".length));
    if (!key) return apiError(400, "BAD_REQUEST", "Missing key");
    return roomInfoResponse(key);
  }
  return null;
}

async function createRoomResponse(request: IncomingMessage): Promise<Response> {
  let body: unknown;
  try {
    body = JSON.parse(await readBody(request));
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      return apiError(413, "PAYLOAD_TOO_LARGE", "Request body is too large");
    }
    return apiError(400, "BAD_REQUEST", "Expected a JSON body");
  }
  const parsed = createRoomSchema.safeParse(body);
  if (!parsed.success) {
    return apiError(400, "BAD_REQUEST", "Invalid room details");
  }

  const env = getEnv();
  const identity = clientIdentity(request, env.TRUST_PROXY_HEADERS === "true");
  const counterKey = `http:room-create:${identity}`;
  const count = await bumpRedisCounter(
    getRedis(),
    counterKey,
    env.ROOM_CREATE_WINDOW_SECONDS,
  );
  if (count > env.ROOM_CREATE_LIMIT) {
    const retryAfter = Math.max(1, await getRedis().ttl(counterKey));
    return apiError(
      429,
      "RATE_LIMITED",
      `Session creation limit reached. Try again in ${formatRetryAfter(retryAfter)}.`,
      { "retry-after": String(retryAfter) },
    );
  }

  const created = await createRoom(parsed.data);
  const response: CreateRoomResponse = {
    roomKey: created.room.key,
    roomId: created.room.id,
    hostToken: created.hostToken,
    hostName: created.host.name,
    title: created.room.title,
    joinUrl: `${env.NEXT_PUBLIC_APP_URL.replace(/\/$/, "")}/join/${created.room.key}`,
  };
  return json(response, 201);
}

async function roomInfoResponse(key: string): Promise<Response> {
  const info = await roomInfoByKey(key);
  if (info === null) {
    return apiError(404, "NOT_FOUND", "No session exists for that key");
  }
  if (info === "ended") {
    return apiError(410, "GONE", "The host ended this session");
  }
  return json(info satisfies RoomInfoResponse);
}

function rtcConfig(): { iceServers: RTCIceServer[]; maxBitrateKbps: number } {
  const env = getEnv();
  const iceServers: RTCIceServer[] = [];
  if (env.stunServers.length > 0) iceServers.push({ urls: env.stunServers });
  if (env.TURN_SERVER) {
    // Time-limited HMAC credentials (coTURN use-auth-secret style) keep the
    // TURN password out of the client bundle; static credentials remain
    // supported for simple deployments.
    if (env.TURN_SECRET) {
      const ttl = 3_600;
      const username = `${Math.floor(Date.now() / 1000) + ttl}:codesync`;
      iceServers.push({
        urls: env.TURN_SERVER,
        username,
        credential: createHmac("sha1", env.TURN_SECRET)
          .update(username)
          .digest("base64"),
      });
    } else {
      iceServers.push({
        urls: env.TURN_SERVER,
        username: env.TURN_USERNAME || undefined,
        credential: env.TURN_PASSWORD || undefined,
      });
    }
  }
  return { iceServers, maxBitrateKbps: 900 };
}

function clientIdentity(request: IncomingMessage, trustProxy: boolean): string {
  let networkIdentity = request.socket.remoteAddress ?? "unknown";
  if (trustProxy && getEnv().TRUST_PROXY_HOPS > 0) {
    const forwarded = request.headers["x-forwarded-for"];
    const list = Array.isArray(forwarded) ? forwarded.join(",") : forwarded;
    if (list) {
      // The client supplies the leftmost entries; each trusted proxy appends
      // the address it actually saw. Skip exactly the trusted hop count so a
      // spoofed prefix cannot rotate the rate-limit bucket.
      const parts = list
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean);
      if (parts.length > 0) {
        const index = Math.max(0, parts.length - getEnv().TRUST_PROXY_HOPS);
        networkIdentity = parts[index];
      }
    }
  }
  // Limit by network identity only. A client-controlled id must not be able
  // to mint a fresh bucket on every request.
  return `network:${networkIdentity}`;
}

function formatRetryAfter(seconds: number): string {
  if (seconds < 60) return `${seconds} second${seconds === 1 ? "" : "s"}`;
  const minutes = Math.ceil(seconds / 60);
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

class BodyTooLargeError extends Error {}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 16 * 1024)
      throw new BodyTooLargeError("Request body is too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function apiError(
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
): Response {
  return json({ error: message, code }, status, headers);
}

function json(
  value: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...NO_STORE_HEADERS,
      ...extraHeaders,
    },
  });
}

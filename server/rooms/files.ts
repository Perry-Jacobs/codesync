import { getEnv } from "@/lib/env";
import { getRedis, keys } from "@/lib/redis";
import type Redis from "ioredis";
import type { FileMeta } from "@/lib/ws-protocol";

function parseFile(raw: string): FileMeta | null {
  try {
    return JSON.parse(raw) as FileMeta;
  } catch {
    return null;
  }
}

export async function listFiles(roomId: string): Promise<FileMeta[]> {
  const raw = await getRedis().hgetall(keys.files(roomId));
  return Object.values(raw)
    .map(parseFile)
    .filter((file): file is FileMeta => file !== null)
    .sort((a, b) => a.path.localeCompare(b.path));
}

export async function getFileByPath(
  roomId: string,
  path: string,
): Promise<FileMeta | null> {
  const raw = await getRedis().hget(keys.files(roomId), path);
  return raw ? parseFile(raw) : null;
}

/**
 * The file list is on the hot path — every cursor, selection and document
 * update resolves a fileId. A fileId→path index hash keeps the lookup at two
 * HGETs instead of loading and sorting every entry. The index is written in
 * the same transaction as the file entry, and a miss falls back to the legacy
 * full scan so pre-index rooms keep working.
 */
export async function getFileById(
  roomId: string,
  fileId: string,
): Promise<FileMeta | null> {
  const redis = getRedis();
  const path = await redis.hget(keys.fileIndex(roomId), fileId);
  if (path) {
    const raw = await redis.hget(keys.files(roomId), path);
    const file = raw ? parseFile(raw) : null;
    if (file && file.fileId === fileId) return file;
  }
  const files = await listFiles(roomId);
  return files.find((file) => file.fileId === fileId) ?? null;
}

/** Keeps the fileId→path index and its room-key TTL tracking in step. */
function withIndexOps(
  multi: ReturnType<Redis["multi"]>,
  roomId: string,
): void {
  const ttl = getEnv().roomTtlSeconds;
  multi
    .sadd(keys.roomKeys(roomId), keys.fileIndex(roomId))
    .expire(keys.roomKeys(roomId), ttl)
    .expire(keys.fileIndex(roomId), ttl);
}

export async function upsertFile(
  roomId: string,
  file: FileMeta,
): Promise<void> {
  await getRedis()
    .multi()
    .hset(keys.files(roomId), file.path, JSON.stringify(file))
    .hset(keys.fileIndex(roomId), file.fileId, file.path)
    .expire(keys.files(roomId), getEnv().roomTtlSeconds)
    .expire(keys.fileIndex(roomId), getEnv().roomTtlSeconds)
    .sadd(keys.roomKeys(roomId), keys.fileIndex(roomId))
    .expire(keys.roomKeys(roomId), getEnv().roomTtlSeconds)
    .exec();
}

/**
 * Creates a file entry only if no entry occupies that path yet. The conflict
 * check and the write run in one Lua script so two concurrent creates of the
 * same path cannot both succeed.
 */
export async function createFileIfAbsent(
  roomId: string,
  file: FileMeta,
): Promise<boolean> {
  const result = await getRedis().eval(
    `
      if redis.call('HEXISTS', KEYS[1], ARGV[1]) == 1 then return 0 end
      redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
      redis.call('HSET', KEYS[2], ARGV[3], ARGV[1])
      redis.call('EXPIRE', KEYS[1], tonumber(ARGV[4]))
      redis.call('EXPIRE', KEYS[2], tonumber(ARGV[4]))
      redis.call('SADD', KEYS[3], KEYS[2])
      redis.call('EXPIRE', KEYS[3], tonumber(ARGV[4]))
      return 1
    `,
    3,
    keys.files(roomId),
    keys.fileIndex(roomId),
    keys.roomKeys(roomId),
    file.path,
    JSON.stringify(file),
    file.fileId,
    getEnv().roomTtlSeconds,
  );
  return Number(result) === 1;
}

export async function replaceFiles(
  roomId: string,
  files: FileMeta[],
): Promise<void> {
  const redis = getRedis();
  const multi = redis.multi();
  multi.del(keys.files(roomId));
  multi.del(keys.fileIndex(roomId));
  if (files.length > 0) {
    const payload: Record<string, string> = {};
    const index: Record<string, string> = {};
    for (const file of files) {
      payload[file.path] = JSON.stringify(file);
      index[file.fileId] = file.path;
    }
    multi.hset(keys.files(roomId), payload);
    multi.hset(keys.fileIndex(roomId), index);
  }
  multi.expire(keys.files(roomId), getEnv().roomTtlSeconds);
  multi.expire(keys.fileIndex(roomId), getEnv().roomTtlSeconds);
  withIndexOps(multi, roomId);
  await multi.exec();
}

export async function removeFile(
  roomId: string,
  path: string,
): Promise<boolean> {
  const result = await getRedis().eval(
    `
      local raw = redis.call('HGET', KEYS[1], ARGV[1])
      if not raw then return 0 end
      redis.call('HDEL', KEYS[1], ARGV[1])
      local ok, file = pcall(cjson.decode, raw)
      if ok and type(file) == 'table' and file.fileId then
        redis.call('HDEL', KEYS[2], file.fileId)
      end
      return 1
    `,
    2,
    keys.files(roomId),
    keys.fileIndex(roomId),
    path,
  );
  return Number(result) === 1;
}

export async function renameFile(
  roomId: string,
  from: string,
  to: string,
  file: FileMeta,
): Promise<boolean> {
  return renameFiles(roomId, [{ from, file: { ...file, path: to } }]);
}

/**
 * Atomically updates every metadata path involved in a directory move. The
 * destination-conflict check runs inside the same script so two gateways
 * cannot both move different entries onto the same path and silently overwrite
 * one of them.
 */
export async function renameFiles(
  roomId: string,
  moves: Array<{ from: string; file: FileMeta }>,
): Promise<boolean> {
  if (moves.length === 0) return true;
  const args: string[] = [getEnv().roomTtlSeconds.toString(), String(moves.length)];
  for (const { from, file } of moves) {
    args.push(from, file.path, JSON.stringify(file), file.fileId);
  }
  const result = await getRedis().eval(
    `
      local ttl = tonumber(ARGV[1])
      local count = tonumber(ARGV[2])
      local offset = 3
      local sources = {}
      for i = 1, count do
        sources[ARGV[offset]] = true
        offset = offset + 4
      end
      local destinations = {}
      offset = 3
      for i = 1, count do
        local from = ARGV[offset]
        local to = ARGV[offset + 1]
        offset = offset + 4
        if destinations[to] then return 0 end
        destinations[to] = true
        if redis.call('HEXISTS', KEYS[1], to) == 1 and not sources[to] then
          return 0
        end
      end
      offset = 3
      for i = 1, count do
        local from = ARGV[offset]
        local to = ARGV[offset + 1]
        local json = ARGV[offset + 2]
        local fileId = ARGV[offset + 3]
        offset = offset + 4
        redis.call('HDEL', KEYS[1], from)
        redis.call('HSET', KEYS[1], to, json)
        redis.call('HSET', KEYS[2], fileId, to)
      end
      redis.call('EXPIRE', KEYS[1], ttl)
      redis.call('EXPIRE', KEYS[2], ttl)
      redis.call('SADD', KEYS[3], KEYS[2])
      redis.call('EXPIRE', KEYS[3], ttl)
      return 1
    `,
    3,
    keys.files(roomId),
    keys.fileIndex(roomId),
    keys.roomKeys(roomId),
    ...args,
  );
  return Number(result) === 1;
}

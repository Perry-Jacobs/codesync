import assert from "node:assert/strict";
import { test } from "node:test";
import * as Y from "yjs";
import { DocumentDurableObject } from "./document-do";

class MemoryStorage {
  readonly entries = new Map<string, unknown>();

  async get<T>(key: string): Promise<T | undefined> {
    return this.entries.get(key) as T | undefined;
  }

  async put(
    key: string | Record<string, unknown>,
    value?: unknown,
  ): Promise<void> {
    if (typeof key === "string") {
      this.entries.set(key, value);
      return;
    }
    for (const [entryKey, entryValue] of Object.entries(key)) {
      this.entries.set(entryKey, entryValue);
    }
  }

  async delete(key: string | string[]): Promise<void> {
    for (const entryKey of Array.isArray(key) ? key : [key]) {
      this.entries.delete(entryKey);
    }
  }

  async list<T>(options: { prefix?: string } = {}): Promise<Map<string, T>> {
    const result = new Map<string, T>();
    for (const [key, value] of this.entries) {
      if (!options.prefix || key.startsWith(options.prefix)) {
        result.set(key, value as T);
      }
    }
    return result;
  }
}

function document(storage: MemoryStorage): DocumentDurableObject {
  return new DocumentDurableObject({ storage } as never);
}

async function post(
  target: DocumentDurableObject,
  path: string,
  body: unknown,
): Promise<Response> {
  return target.fetch(
    new Request(`https://document.test${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

async function get(
  target: DocumentDurableObject,
  path: string,
): Promise<Response> {
  return target.fetch(new Request(`https://document.test${path}`));
}

function bytes(base64: string): Uint8Array {
  return new Uint8Array(Buffer.from(base64, "base64"));
}

test("document append log survives reload and compacts", async () => {
  const storage = new MemoryStorage();
  const first = document(storage);
  await post(first, "/seed", { content: "hello" });

  const snapshot = (await (await get(first, "/snapshot")).json()) as {
    update: string;
  };
  const client = new Y.Doc();
  Y.applyUpdate(client, bytes(snapshot.update));
  const text = client.getText("content");

  for (let index = 0; index < 40; index += 1) {
    text.insert(text.length, "x");
    const update = Buffer.from(Y.encodeStateAsUpdate(client)).toString(
      "base64",
    );
    const response = await post(first, "/apply", { update });
    assert.equal(response.status, 200);
  }

  const expected = `hello${"x".repeat(40)}`;
  const live = (await (await get(first, "/text")).json()) as {
    content: string;
  };
  assert.equal(live.content, expected);

  // 40 updates cross the 32-entry threshold, so the log must have compacted.
  const logs = [...storage.entries.keys()].filter((key) =>
    key.startsWith("yjs-log:"),
  );
  assert.ok(logs.length < 32, `expected a compacted log, found ${logs.length}`);
  assert.ok(storage.entries.has("yjs-snapshot"));

  const reloaded = document(storage);
  const after = (await (await get(reloaded, "/text")).json()) as {
    content: string;
  };
  assert.equal(after.content, expected);
});

test("batch applies multiple updates in one durable write", async () => {
  const storage = new MemoryStorage();
  const target = document(storage);
  await post(target, "/seed", { content: "hello" });

  const snapshot = (await (await get(target, "/snapshot")).json()) as {
    update: string;
  };
  const client = new Y.Doc();
  Y.applyUpdate(client, bytes(snapshot.update));
  const text = client.getText("content");
  const updates: string[] = [];
  for (const value of [" ", "w", "o", "r", "l", "d"]) {
    text.insert(text.length, value);
    updates.push(Buffer.from(Y.encodeStateAsUpdate(client)).toString("base64"));
  }

  const response = await post(target, "/apply-batch", { updates });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, applied: 6 });

  const reloaded = document(storage);
  const after = (await (await get(reloaded, "/text")).json()) as {
    content: string;
  };
  assert.equal(after.content, "hello world");
});

test("batch rejects an empty update list", async () => {
  const target = document(new MemoryStorage());
  const response = await post(target, "/apply-batch", { updates: [] });
  assert.equal(response.status, 400);
});
test("seeding an emptied document does not resurrect host content", async () => {
  const storage = new MemoryStorage();
  const target = document(storage);
  await post(target, "/seed", { content: "hello" });

  const snapshot = (await (await get(target, "/snapshot")).json()) as {
    update: string;
  };
  const client = new Y.Doc();
  Y.applyUpdate(client, bytes(snapshot.update));
  client.getText("content").delete(0, 5);
  await post(target, "/apply", {
    update: Buffer.from(Y.encodeStateAsUpdate(client)).toString("base64"),
  });

  await post(target, "/seed", { content: "hello" });
  const text = (await (await get(target, "/text")).json()) as {
    content: string;
  };
  assert.equal(text.content, "");
});

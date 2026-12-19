import assert from "node:assert/strict";
import test from "node:test";
import {
  moveWorkspacePath as moveNodeWorkspacePath,
  workspaceMoveConflict as nodeWorkspaceMoveConflict,
  workspacePathConflict as nodeWorkspacePathConflict,
  type WorkspacePathEntry,
} from "./workspace-paths";
import {
  moveWorkspacePath as moveWorkerWorkspacePath,
  workspaceMoveConflict,
  workspacePathConflict,
} from "../../workers/codesync/src/workspace-paths";
import {
  buildFileTree,
  canMoveEntryToDirectory,
  directoryPaths,
} from "./file-tree";
import type { FileMeta } from "./ws-protocol";
import type { DirHandleLike } from "./fs/types";
import { renameEntry } from "./fs/hostFs";

interface MockDirNode {
  name: string;
  dirs: Map<string, MockDirNode>;
  files: Map<string, string>;
}

function mockDir(name: string): MockDirNode {
  return { name, dirs: new Map(), files: new Map() };
}

function mockFileHandle(
  node: MockDirNode,
  name: string,
): FileSystemFileHandle {
  return {
    kind: "file",
    name,
    async getFile() {
      return new File([node.files.get(name) ?? ""], name);
    },
    async createWritable() {
      let pending = "";
      return {
        async write(data: string | ArrayBuffer | ArrayBufferView) {
          pending +=
            typeof data === "string"
              ? data
              : new TextDecoder().decode(
                  data instanceof ArrayBuffer
                    ? data
                    : data.buffer.slice(
                        data.byteOffset,
                        data.byteOffset + data.byteLength,
                      ),
                );
        },
        async close() {
          node.files.set(name, pending);
        },
        async abort() {},
      };
    },
  } as unknown as FileSystemFileHandle;
}

function mockDirHandle(node: MockDirNode): DirHandleLike {
  return {
    kind: "directory",
    name: node.name,
    async *values() {
      for (const name of node.files.keys()) {
        yield mockFileHandle(node, name) as unknown as FileSystemHandle;
      }
      for (const child of node.dirs.values()) {
        yield mockDirHandle(child) as unknown as FileSystemHandle;
      }
    },
    async getFileHandle(name, options) {
      if (!node.files.has(name)) {
        if (!options?.create) throw new Error("NotFoundError");
        node.files.set(name, "");
      }
      return mockFileHandle(node, name);
    },
    async getDirectoryHandle(name, options) {
      let child = node.dirs.get(name);
      if (!child) {
        if (!options?.create) throw new Error("NotFoundError");
        child = mockDir(name);
        node.dirs.set(name, child);
      }
      return mockDirHandle(child);
    },
    async removeEntry(name, options) {
      if (node.files.delete(name)) return;
      const child = node.dirs.get(name);
      if (!child) throw new Error("NotFoundError");
      if (!options?.recursive && (child.files.size > 0 || child.dirs.size > 0)) {
        throw new Error("Directory is not empty");
      }
      node.dirs.delete(name);
    },
  };
}

const files: WorkspacePathEntry[] = [
  { path: "src/index.ts", kind: "file" },
  { path: "src/components/App.tsx", kind: "file" },
  { path: "README.md", kind: "file" },
];

test("file tree includes implicit and explicit folders for expansion", () => {
  const files: FileMeta[] = [
    {
      fileId: "file-a",
      path: "src/components/App.tsx",
      kind: "file",
      size: 0,
      mtime: 0,
      lang: "typescript",
    },
    {
      fileId: "dir-empty",
      path: "empty",
      kind: "dir",
      size: 0,
      mtime: 0,
      lang: "plaintext",
    },
  ];

  assert.deepEqual([...directoryPaths(buildFileTree(files))].sort(), [
    "empty",
    "src",
    "src/components",
  ]);
});

test("file creation rejects implicit directories and file parents", () => {
  assert.match(
    workspacePathConflict(files, "src", { allowImplicitDirectory: false }) ??
      "",
    /already contains/,
  );
  assert.match(
    workspacePathConflict(files, "README.md/child.ts") ?? "",
    /file already exists/,
  );
  assert.equal(workspacePathConflict(files, "src/new.ts"), null);
});

test("mkdir can formalize an implicit directory, but not a file", () => {
  assert.equal(
    workspacePathConflict(files, "src", { allowImplicitDirectory: true }),
    null,
  );
  assert.match(
    workspacePathConflict(files, "README.md", {
      allowImplicitDirectory: true,
    }) ?? "",
    /already exists/,
  );
});

test("file tree allows moving entries to ancestors but rejects self and descendants", () => {
  assert.equal(canMoveEntryToDirectory("src/components/App.tsx", "src"), true);
  assert.equal(canMoveEntryToDirectory("src/components", ""), true);
  assert.equal(
    canMoveEntryToDirectory("src/components", "src/components"),
    false,
  );
  assert.equal(canMoveEntryToDirectory("src", "src/nested"), false);
  assert.equal(canMoveEntryToDirectory("", "src"), false);
});

test("directory moves reject descendants and destination collisions", () => {
  assert.match(
    workspaceMoveConflict(files, "src", "src/nested", "dir") ?? "",
    /inside itself/,
  );
  assert.match(
    workspaceMoveConflict(files, "src", "README.md", "dir") ?? "",
    /already exists/,
  );
  assert.match(
    workspaceMoveConflict(files, "src/components", "src", "dir") ?? "",
    /ancestor/,
  );
});

test("moves can target a new path inside an existing directory", () => {
  const entries: WorkspacePathEntry[] = [
    ...files,
    { path: "archive", kind: "dir" },
    { path: "archive/notes.txt", kind: "file" },
  ];
  assert.equal(
    workspaceMoveConflict(entries, "src", "archive/src", "dir"),
    null,
  );
  assert.equal(
    workspaceMoveConflict(entries, "README.md", "archive/README.md", "file"),
    null,
  );
});

test("moving an entry ignores its own subtree while checking external conflicts", () => {
  const entries: WorkspacePathEntry[] = [
    { path: "old", kind: "dir" },
    { path: "old/a.ts", kind: "file" },
  ];
  assert.equal(workspaceMoveConflict(entries, "old", "new", "dir"), null);
});

test("path rewriting moves descendants without matching sibling prefixes", () => {
  const paths = ["src", "src/index.ts", "src-old/index.ts", "README.md"];
  const expected = [
    "archive/src",
    "archive/src/index.ts",
    "src-old/index.ts",
    "README.md",
  ];
  assert.deepEqual(
    paths.map((path) => moveNodeWorkspacePath(path, "src", "archive/src")),
    expected,
  );
  assert.deepEqual(
    paths.map((path) => moveWorkerWorkspacePath(path, "src", "archive/src")),
    expected,
  );
});

test("Node and Worker workspace path rules stay equivalent", () => {
  const scenarios: Array<{
    entries: WorkspacePathEntry[];
    from: string;
    to: string;
    kind: WorkspacePathEntry["kind"];
  }> = [
    { entries: files, from: "src", to: "src/nested", kind: "dir" },
    { entries: files, from: "src", to: "README.md", kind: "dir" },
    {
      entries: [...files, { path: "archive", kind: "dir" }],
      from: "src",
      to: "archive/src",
      kind: "dir",
    },
    {
      entries: [...files, { path: "archive/src/index.ts", kind: "file" }],
      from: "src",
      to: "archive/src",
      kind: "dir",
    },
  ];

  for (const scenario of scenarios) {
    assert.equal(
      nodeWorkspaceMoveConflict(
        scenario.entries,
        scenario.from,
        scenario.to,
        scenario.kind,
      ),
      workspaceMoveConflict(
        scenario.entries,
        scenario.from,
        scenario.to,
        scenario.kind,
      ),
    );
  }
  assert.equal(
    nodeWorkspacePathConflict(files, "src/new.ts"),
    workspacePathConflict(files, "src/new.ts"),
  );
  assert.equal(
    moveNodeWorkspacePath("src/index.ts", "src", "lib"),
    moveWorkerWorkspacePath("src/index.ts", "src", "lib"),
  );
});

test("host folder moves reject moving a directory into itself or its subtree", async () => {
  const root = mockDir("");
  root.dirs.set("src", mockDir("src"));
  root.dirs.get("src")!.dirs.set("nested", mockDir("nested"));

  for (const to of ["src", "src/nested", "src/nested/deeper"]) {
    await assert.rejects(
      renameEntry(mockDirHandle(root), "src", to),
      /Cannot move a folder into itself/,
    );
  }
});

test("host folder moves recreate directories and files at the destination", async () => {
  const root = mockDir("");
  const source = mockDir("docs");
  source.files.set("a.txt", "hello");
  const sub = mockDir("sub");
  sub.files.set("b.txt", "world");
  source.dirs.set("sub", sub);
  root.dirs.set("docs", source);
  root.dirs.set("archive", mockDir("archive"));

  await renameEntry(mockDirHandle(root), "docs", "archive/docs");

  assert.equal(root.dirs.has("docs"), false);
  const archive = root.dirs.get("archive");
  assert.ok(archive);
  const moved = archive.dirs.get("docs");
  assert.ok(moved);
  assert.equal(moved.files.get("a.txt"), "hello");
  assert.equal(moved.dirs.get("sub")?.files.get("b.txt"), "world");
});

test("host folder copies enforce entry and depth limits and clean up", async () => {
  const root = mockDir("");
  const big = mockDir("big");
  for (let index = 0; index < 601; index += 1) {
    big.files.set(`f${index}.txt`, "x");
  }
  root.dirs.set("big", big);
  await assert.rejects(
    renameEntry(mockDirHandle(root), "big", "big-copy"),
    /too many entries/,
  );
  assert.equal(root.dirs.has("big"), true);
  assert.equal(root.dirs.has("big-copy"), false);

  const deepRoot = mockDir("");
  const deep = mockDir("deep");
  let current = deep;
  for (let depth = 0; depth < 11; depth += 1) {
    const next = mockDir(`d${depth}`);
    current.dirs.set(next.name, next);
    current = next;
  }
  deepRoot.dirs.set("deep", deep);
  await assert.rejects(
    renameEntry(mockDirHandle(deepRoot), "deep", "deep-copy"),
    /nested too deeply/,
  );
  assert.equal(deepRoot.dirs.has("deep"), true);
  assert.equal(deepRoot.dirs.has("deep-copy"), false);
});

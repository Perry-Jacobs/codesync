import assert from "node:assert/strict";
import test from "node:test";
import { resolveWirePosition } from "./remote-cursor-position";

test("resolveWirePosition maps zero-based wire points inside the model", () => {
  const maxColumn = (): number => 6;
  assert.deepEqual(resolveWirePosition({ line: 0, column: 0 }, 3, maxColumn), {
    lineNumber: 1,
    column: 1,
    clamped: false,
  });
  assert.deepEqual(resolveWirePosition({ line: 2, column: 5 }, 3, maxColumn), {
    lineNumber: 3,
    column: 6,
    clamped: false,
  });
});

test("resolveWirePosition clamps points that arrive before the text update", () => {
  // A cursor at column 10 arrives while the line still only has two chars.
  const passThrough = (): number => 3;
  const early = resolveWirePosition({ line: 0, column: 10 }, 1, passThrough);
  assert.equal(early.lineNumber, 1);
  assert.equal(early.column, 3);
  assert.equal(early.clamped, true);

  // Once the Yjs update lands, resolving the same raw point reaches column 11.
  const caughtUp = resolveWirePosition({ line: 0, column: 10 }, 1, () => 12);
  assert.equal(caughtUp.lineNumber, 1);
  assert.equal(caughtUp.column, 11);
  assert.equal(caughtUp.clamped, false);
});

test("resolveWirePosition clamps lines that do not exist yet but stays recoverable", () => {
  const early = resolveWirePosition({ line: 1, column: 4 }, 1, () => 3);
  assert.deepEqual(early, {
    lineNumber: 1,
    column: 3,
    clamped: true,
  });

  const caughtUp = resolveWirePosition(
    { line: 1, column: 4 },
    2,
    (lineNumber) => (lineNumber === 1 ? 3 : 8),
  );
  assert.deepEqual(caughtUp, {
    lineNumber: 2,
    column: 5,
    clamped: false,
  });
});

test("resolveWirePosition handles invalid and negative inputs", () => {
  assert.deepEqual(
    resolveWirePosition({ line: -3, column: -1 }, 1, () => 4),
    {
      lineNumber: 1,
      column: 1,
      clamped: true,
    },
  );
  assert.equal(resolveWirePosition({ line: 0, column: 0 }, 0, () => 1).lineNumber, 1);
});

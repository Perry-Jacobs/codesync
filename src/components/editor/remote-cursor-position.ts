/**
 * Maps a wire position (zero-based line/column) onto a model that may still be
 * behind the sender's document. Presence messages are broadcast without waiting
 * for batched Yjs updates, so a cursor can legitimately point past the end of
 * the local text for a few milliseconds. Callers must keep the raw wire
 * position and re-resolve it after the model catches up.
 */
export interface WirePoint {
  line: number;
  column: number;
}

export interface ResolvedWirePoint {
  lineNumber: number;
  column: number;
  /** True when the raw point did not fit the model and was clamped. */
  clamped: boolean;
}

export function resolveWirePosition(
  point: WirePoint,
  lineCount: number,
  getLineMaxColumn: (lineNumber: number) => number,
): ResolvedWirePoint {
  const safeLineCount = Math.max(1, Math.trunc(lineCount) || 1);
  const rawLine = Number.isFinite(point.line) ? Math.trunc(point.line) : 0;
  const rawColumn = Number.isFinite(point.column)
    ? Math.trunc(point.column)
    : 0;
  const targetLine = rawLine + 1;
  const targetColumn = rawColumn + 1;
  const lineNumber = Math.min(Math.max(1, targetLine), safeLineCount);
  const maxColumn = Math.max(
    1,
    Math.trunc(getLineMaxColumn(lineNumber)) || 1,
  );
  const column = Math.min(Math.max(1, targetColumn), maxColumn);
  return {
    lineNumber,
    column,
    clamped: lineNumber !== targetLine || column !== targetColumn,
  };
}

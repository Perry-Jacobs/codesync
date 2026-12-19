"use client";

import type * as Monaco from "monaco-editor";
import type { CodeRange } from "@/lib/ws-protocol";
import { hashString } from "@/lib/utils";
import { safeParticipantColor } from "@/utils/color";
import { resolveWirePosition } from "./remote-cursor-position";

export interface RemoteParticipantCursor {
  participantId: string;
  name: string;
  color: string;
  /** Zero-based line/column, matching the wire protocol. */
  line: number;
  column: number;
  ranges?: CodeRange[];
}

interface LabelEntry {
  widget: Monaco.editor.IContentWidget;
  node: HTMLDivElement;
  label: HTMLDivElement;
  position: Monaco.editor.IContentWidgetPosition;
  lineHeight: number;
  color: string;
  firstLine: boolean;
}

interface SelectionState {
  participantId: string;
  name: string;
  color: string;
  ranges: CodeRange[];
}

const colorClasses = new Map<string, string>();
let styleElement: HTMLStyleElement | null = null;

function ensureColorClass(rawColor: string): string {
  const color = safeParticipantColor(rawColor);
  const className = `rc-${hashString(color).toString(36)}`;
  if (colorClasses.has(color)) return colorClasses.get(color) as string;
  if (typeof document !== "undefined") {
    if (!styleElement) {
      styleElement = document.createElement("style");
      styleElement.dataset.codesync = "remote-cursor-colors";
      document.head.appendChild(styleElement);
    }
    styleElement.appendChild(
      document.createTextNode(`.${className}{--rc-color:${color};}`),
    );
  }
  colorClasses.set(color, className);
  return className;
}

function rangesEqual(left: CodeRange[], right: CodeRange[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (
      a.startLine !== b.startLine ||
      a.startColumn !== b.startColumn ||
      a.endLine !== b.endLine ||
      a.endColumn !== b.endColumn
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Renders remote carets as content widgets (exact positioning, label pill) and
 * remote selections as Monaco decorations.
 *
 * Positions are kept as raw zero-based wire coordinates and only resolved
 * against the model at layout time. Cursor frames arrive before the batched
 * Yjs text update, so clamping must never overwrite the stored position: when
 * the text catches up the widget is re-laid out from the original coordinate.
 */
export class RemoteCursorManager {
  private readonly widgets = new Map<string, LabelEntry>();
  private readonly cursors = new Map<string, RemoteParticipantCursor>();
  private readonly selections = new Map<string, SelectionState>();
  private readonly selectionDecorations: Monaco.editor.IEditorDecorationsCollection;
  private readonly disposables: Monaco.IDisposable[] = [];
  private refreshFrame: number | null = null;
  private selectionsClamped = false;
  private disposed = false;

  constructor(
    private readonly monaco: typeof Monaco,
    private readonly editor: Monaco.editor.IStandaloneCodeEditor,
  ) {
    this.selectionDecorations = editor.createDecorationsCollection([]);
    this.disposables.push(
      editor.onDidChangeModelContent(() => this.scheduleRefresh()),
      editor.onDidChangeConfiguration((event) => {
        if (
          event.hasChanged(this.monaco.editor.EditorOption.lineHeight) ||
          event.hasChanged(this.monaco.editor.EditorOption.fontInfo)
        ) {
          this.scheduleRefresh();
        }
      }),
    );
  }

  /** Applies a cursor frame. Never rebuilds selection decorations. */
  updateCursor(cursor: RemoteParticipantCursor): void {
    if (this.disposed) return;
    this.cursors.set(cursor.participantId, cursor);

    const position = this.positionOf(cursor);
    let entry = this.widgets.get(cursor.participantId);
    if (!entry) {
      entry = this.createEntry(cursor, position);
      this.widgets.set(cursor.participantId, entry);
      this.editor.addContentWidget(entry.widget);
    }
    this.applyStyle(entry, cursor, position);
    entry.position = {
      position,
      preference: [this.preferenceFor()],
    };
    this.editor.layoutContentWidget(entry.widget);
    this.syncSelectionIdentity(cursor);
    // Monaco defers content-widget layout to an animation frame. Flush the
    // pending render immediately so the caret follows keystrokes in the same
    // task as the presence frame, even when frames are throttled.
    this.editor.render();
  }

  /** Applies a selection frame without creating or moving a caret. */
  updateSelection(cursor: RemoteParticipantCursor): void {
    if (this.disposed) return;
    const ranges = cursor.ranges ?? [];
    const existing = this.selections.get(cursor.participantId);
    if (ranges.length === 0) {
      if (!existing) return;
      this.selections.delete(cursor.participantId);
      this.renderSelections();
      this.editor.render();
      return;
    }
    const color = safeParticipantColor(cursor.color);
    if (
      existing &&
      existing.name === cursor.name &&
      existing.color === color &&
      rangesEqual(existing.ranges, ranges)
    ) {
      return;
    }
    this.selections.set(cursor.participantId, {
      participantId: cursor.participantId,
      name: cursor.name,
      color,
      ranges: ranges.map((range) => ({ ...range })),
    });
    this.renderSelections();
    this.editor.render();
  }

  remove(participantId: string): void {
    if (this.disposed) return;
    this.cursors.delete(participantId);
    const entry = this.widgets.get(participantId);
    if (entry) {
      this.widgets.delete(participantId);
      this.editor.removeContentWidget(entry.widget);
    }
    const hadSelection = this.selections.delete(participantId);
    if (hadSelection) this.renderSelections();
    if (entry || hadSelection) this.editor.render();
  }

  clear(): void {
    if (this.disposed) return;
    const hadWidgets = this.widgets.size > 0;
    const hadSelections = this.selections.size > 0;
    for (const entry of this.widgets.values()) {
      this.editor.removeContentWidget(entry.widget);
    }
    this.widgets.clear();
    this.cursors.clear();
    this.selections.clear();
    this.selectionDecorations.clear();
    this.selectionsClamped = false;
    if (hadWidgets || hadSelections) this.editor.render();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.refreshFrame !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(this.refreshFrame);
      this.refreshFrame = null;
    }
    for (const disposable of this.disposables) disposable.dispose();
    this.disposables.length = 0;
    for (const entry of this.widgets.values()) {
      this.editor.removeContentWidget(entry.widget);
    }
    this.widgets.clear();
    this.cursors.clear();
    this.selections.clear();
    this.selectionDecorations.clear();
  }

  /**
   * Re-resolves every widget against the current model. Called after content
   * or line-height changes, including remote text that arrives after a cursor
   * frame, so stale clamps are released as soon as the text catches up.
   */
  refresh(): void {
    if (this.disposed) return;
    let dirty = false;
    for (const cursor of this.cursors.values()) {
      const entry = this.widgets.get(cursor.participantId);
      if (!entry) continue;
      const position = this.positionOf(cursor);
      this.applyStyle(entry, cursor, position);
      entry.position = {
        position,
        preference: [this.preferenceFor()],
      };
      this.editor.layoutContentWidget(entry.widget);
      dirty = true;
    }
    if (this.selectionsClamped) {
      this.renderSelections();
      dirty = true;
    }
    if (dirty) this.editor.render();
  }

  private scheduleRefresh(): void {
    if (
      this.disposed ||
      this.refreshFrame !== null ||
      typeof window === "undefined"
    ) {
      return;
    }
    this.refreshFrame = window.requestAnimationFrame(() => {
      this.refreshFrame = null;
      this.refresh();
    });
  }

  private createEntry(
    cursor: RemoteParticipantCursor,
    position: Monaco.Position,
  ): LabelEntry {
    const node = document.createElement("div");
    node.className = "remote-caret-widget";
    const caret = document.createElement("div");
    caret.className = "remote-caret";
    const label = document.createElement("div");
    label.className = "remote-cursor-label";
    label.textContent = cursor.name;
    node.append(caret, label);
    const participantId = cursor.participantId;
    const entry: LabelEntry = {
      widget: null as unknown as Monaco.editor.IContentWidget,
      node,
      label,
      position: {
        position,
        preference: [this.preferenceFor()],
      },
      lineHeight: 0,
      color: "",
      firstLine: false,
    };
    entry.widget = {
      getId: () => `codesync-cursor-${participantId}`,
      getDomNode: () => node,
      getPosition: () => entry.position,
      allowEditorOverflow: false,
      // The caret column is a fixed 2px wide and one line tall; skip the
      // forced DOM measurement on every cursor move.
      beforeRender: () => ({
        width: 2,
        height: entry.lineHeight > 0 ? entry.lineHeight : this.lineHeight(),
      }),
    };
    return entry;
  }

  private lineHeight(): number {
    return this.editor.getOption(this.monaco.editor.EditorOption.lineHeight);
  }

  private positionOf(cursor: RemoteParticipantCursor): Monaco.Position {
    const model = this.editor.getModel();
    if (!model) return new this.monaco.Position(1, 1);
    const resolved = resolveWirePosition(cursor, model.getLineCount(), (line) =>
      model.getLineMaxColumn(line),
    );
    return new this.monaco.Position(resolved.lineNumber, resolved.column);
  }

  private preferenceFor(): Monaco.editor.ContentWidgetPositionPreference {
    // EXACT anchors the widget to the top-left of the caret's line. The caret
    // fills the line and the name pill is offset above it with CSS.
    return this.monaco.editor.ContentWidgetPositionPreference.EXACT;
  }

  private applyStyle(
    entry: LabelEntry,
    cursor: RemoteParticipantCursor,
    position: Monaco.Position,
  ): void {
    const color = safeParticipantColor(cursor.color);
    if (entry.color !== color) {
      entry.color = color;
      entry.node.style.setProperty("--rc-color", color);
    }
    if (entry.label.textContent !== cursor.name) {
      entry.label.textContent = cursor.name;
    }
    const lineHeight = this.lineHeight();
    if (entry.lineHeight !== lineHeight) {
      entry.lineHeight = lineHeight;
      entry.node.style.setProperty("--rc-line-height", `${lineHeight}px`);
    }
    // The pill normally floats above the caret. On line 1 there is no room, so
    // it flips below instead of covering the tab strip.
    const firstLine = position.lineNumber <= 1;
    if (entry.firstLine !== firstLine) {
      entry.firstLine = firstLine;
      entry.node.classList.toggle("rc-first-line", firstLine);
    }
  }

  private syncSelectionIdentity(cursor: RemoteParticipantCursor): void {
    const selection = this.selections.get(cursor.participantId);
    if (!selection) return;
    const color = safeParticipantColor(cursor.color);
    if (selection.name === cursor.name && selection.color === color) return;
    selection.name = cursor.name;
    selection.color = color;
    this.renderSelections();
  }

  private renderSelections(): void {
    const decorations: Monaco.editor.IModelDeltaDecoration[] = [];
    const model = this.editor.getModel();
    if (!model) {
      this.selectionsClamped = false;
      this.selectionDecorations.clear();
      return;
    }
    const lineCount = model.getLineCount();
    let clamped = false;
    const resolve = (point: { line: number; column: number }) =>
      resolveWirePosition(point, lineCount, (line) =>
        model.getLineMaxColumn(line),
      );

    for (const state of this.selections.values()) {
      if (state.ranges.length === 0) continue;
      const colorClass = ensureColorClass(state.color);
      for (const range of state.ranges.slice(0, 4)) {
        const start = resolve({
          line: range.startLine,
          column: range.startColumn,
        });
        const end = resolve({ line: range.endLine, column: range.endColumn });
        if (start.clamped || end.clamped) clamped = true;
        if (
          start.lineNumber === end.lineNumber &&
          start.column === end.column
        ) {
          continue;
        }
        decorations.push({
          range: new this.monaco.Range(
            start.lineNumber,
            start.column,
            end.lineNumber,
            end.column,
          ),
          options: {
            className: `remote-selection ${colorClass}`,
            stickiness:
              this.monaco.editor.TrackedRangeStickiness
                .NeverGrowsWhenTypingAtEdges,
            hoverMessage: { value: state.name },
          },
        });
      }
    }

    this.selectionsClamped = clamped;
    this.selectionDecorations.set(decorations);
  }
}

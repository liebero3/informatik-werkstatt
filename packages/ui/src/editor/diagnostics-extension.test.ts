import { describe, expect, it } from "vitest";
import { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { DiagnosticItem } from "@oide/contracts";
import {
  clampDiagnosticSpan,
  clampEditorPosition,
  createDiagnosticsExtension,
  diagnosticDecorationsField,
  diagnosticsTheme,
  editorDiagnosticsField,
  groupDiagnosticsByLine,
  normalizeEditorDiagnostic,
  normalizeEditorDiagnostics,
  setEditorDiagnostics,
  setJumpHighlightLine,
  type EditorDiagnostic,
} from "./diagnostics-extension.js";

describe("diagnostics-extension (Issue #47)", () => {
  it("normalizes both EditorDiagnostic and contract DiagnosticItem", () => {
    const contractDiag: DiagnosticItem = {
      id: "sql-1",
      severity: "warning",
      code: "S001",
      messageDe: "SELECT * vermeiden",
      hintDe: "Spalten explizit angeben",
      targetRef: {
        kind: "text_range",
        filePath: "query.sql",
        startLine: 2,
        startCol: 1,
        endLine: 2,
        endCol: 9,
      },
      quickFixes: [
        {
          id: "qf-1",
          titleDe: "Spalten ausschreiben",
        },
      ],
    };

    const nonTextDiag: DiagnosticItem = {
      id: "root-1",
      severity: "info",
      code: "W001",
      messageDe: "Workspace-Hinweis",
      targetRef: { kind: "workspace_root" },
    };

    const editorDiag: EditorDiagnostic = {
      id: "py-1",
      severity: "error",
      message: "Syntaxfehler",
      line: 3,
      column: 5,
    };

    const normalized = normalizeEditorDiagnostics([contractDiag, nonTextDiag, editorDiag]);
    expect(normalized).toHaveLength(2);
    expect(normalized[0]).toMatchObject({
      id: "sql-1",
      severity: "warning",
      code: "S001",
      message: "SELECT * vermeiden",
      hint: "Spalten explizit angeben",
      line: 2,
      column: 1,
      endLine: 2,
      endColumn: 9,
      quickFixes: [{ id: "qf-1", title: "Spalten ausschreiben" }],
    });
    expect(normalized[1]).toEqual(editorDiag);
    expect(normalizeEditorDiagnostic(nonTextDiag)).toBeNull();
  });

  it("clamps out-of-bounds line and column numbers safely", () => {
    const doc = Text.of(["int x = 1;", "int y = 2;"]);
    expect(clampEditorPosition(doc, -5, -2)).toBe(0);
    expect(clampEditorPosition(doc, 1, 1)).toBe(0);
    expect(clampEditorPosition(doc, 1, 999)).toBe(doc.line(1).to);
    expect(clampEditorPosition(doc, 999, 50)).toBe(doc.length);
  });

  it("expands zero-width diagnostic spans at EOL so they remain visibly underlined", () => {
    const doc = Text.of(["int x = 1", "", "int y = 2;"]);
    const eolDiag: EditorDiagnostic = {
      id: "semi",
      severity: "error",
      message: "Semikolon fehlt",
      line: 1,
      column: 10,
      endLine: 1,
      endColumn: 10,
    };
    const span = clampDiagnosticSpan(doc, eolDiag);
    expect(span.isEmptyLine).toBe(false);
    expect(span.to).toBeGreaterThan(span.from);
    expect(span.from).toBe(8);
    expect(span.to).toBe(9);

    const emptyLineDiag: EditorDiagnostic = {
      id: "empty",
      severity: "warning",
      message: "Leere Zeile",
      line: 2,
      column: 1,
    };
    const emptySpan = clampDiagnosticSpan(doc, emptyLineDiag);
    expect(emptySpan.isEmptyLine).toBe(true);
    expect(emptySpan.lineNumber).toBe(2);
  });

  it("prioritizes highest severity per line in gutter grouping", () => {
    const doc = Text.of(["line 1", "line 2"]);
    const grouped = groupDiagnosticsByLine(doc, [
      { id: "1", severity: "info", message: "Info", line: 1 },
      { id: "2", severity: "warning", message: "Warn", line: 1 },
      { id: "3", severity: "error", message: "Err", line: 1 },
      { id: "4", severity: "hint", message: "Hint", line: 2 },
    ]);
    expect(grouped.get(1)?.severity).toBe("error");
    expect(grouped.get(1)?.items).toHaveLength(3);
    expect(grouped.get(2)?.severity).toBe("hint");
  });

  it("creates inline mark decorations and jump highlight decorations via StateEffects", () => {
    let state = EditorState.create({
      doc: "int x = 1\n\nint y = 2;",
      extensions: [createDiagnosticsExtension()],
    });

    state = state.update({
      effects: [
        setEditorDiagnostics.of([
          {
            id: "d1",
            severity: "error",
            code: "J001",
            message: "Semikolon fehlt",
            line: 1,
            column: 9,
            endLine: 1,
            endColumn: 10,
          },
          {
            id: "d2",
            severity: "warning",
            message: "Leere Zeile",
            line: 2,
            column: 1,
          },
        ]),
        setJumpHighlightLine.of(3),
      ],
    }).state;

    expect(state.field(editorDiagnosticsField)).toHaveLength(2);

    const decos = state.field(diagnosticDecorationsField);
    const ranges: { from: number; to: number; cls: string }[] = [];
    decos.between(0, state.doc.length, (from, to, value) => {
      ranges.push({ from, to, cls: String(value.spec.class ?? "") });
    });

    expect(ranges.some((r) => r.cls === "oide-cm6-diag-error" && r.to > r.from)).toBe(true);
    expect(ranges.some((r) => r.cls === "oide-cm6-diag-line-warning")).toBe(true);
    expect(ranges.some((r) => r.cls === "oide-cm6-jump-line")).toBe(true);
  });

  it("defines unlayered diagnosticsTheme referencing OIDE semantic color tokens", () => {
    const state = EditorState.create({
      doc: "x",
      extensions: [diagnosticsTheme],
    });
    const css = state
      .facet(EditorView.styleModule)
      .map((m) => m.getRules())
      .join("\n");

    expect(css).toContain(".oide-cm6-diag-error");
    expect(css).toContain("wavy var(--oide-danger)");
    expect(css).toContain("dashed var(--oide-warning)");
    expect(css).toContain("dotted var(--oide-info)");
    expect(css).toContain(".cm-line.oide-cm6-jump-line");
    expect(css).toContain(".cm-line.cm-activeLine.oide-cm6-jump-line");
  });
});

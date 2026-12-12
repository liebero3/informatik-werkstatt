import { describe, expect, it } from "vitest";
import { resolveJavaConsoleNotice } from "./java/JavaWorkspaceView.js";
import { resolvePythonConsoleNotice } from "./python/PythonWorkspaceView.js";
import { resolveSqlResultNotice } from "./sql/SqlWorkspaceView.js";

describe("empty-output run feedback (Issue #53)", () => {
  describe("resolveJavaConsoleNotice", () => {
    it("returns idle notice before first run", () => {
      const notice = resolveJavaConsoleNotice({
        exitStatus: "idle",
        stdout: "",
        stderr: "",
        hasTrap: false,
        userDiagnosticsCount: 0,
        hasStageOutput: false,
        compilationMode: "standard",
        examMode: false,
      });
      expect(notice?.kind).toBe("idle");
    });

    it("shows clear confirmation and System.out.println hint in standard mode", () => {
      const notice = resolveJavaConsoleNotice({
        exitStatus: "ok",
        stdout: "",
        stderr: "",
        hasTrap: false,
        userDiagnosticsCount: 0,
        hasStageOutput: false,
        compilationMode: "standard",
        examMode: false,
      });
      expect(notice?.kind).toBe("empty_ok");
      expect(notice?.message).toBe("Ausführung erfolgreich — keine Konsolenausgabe.");
      expect(notice?.hint).toContain("System.out.println");
    });

    it("shows IO.println hint in compact_source mode and suppresses hint in examMode", () => {
      const compact = resolveJavaConsoleNotice({
        exitStatus: "ok",
        stdout: "",
        stderr: "",
        hasTrap: false,
        userDiagnosticsCount: 0,
        hasStageOutput: false,
        compilationMode: "compact_source",
        examMode: false,
      });
      expect(compact?.hint).toContain("IO.println");

      const exam = resolveJavaConsoleNotice({
        exitStatus: "ok",
        stdout: "",
        stderr: "",
        hasTrap: false,
        userDiagnosticsCount: 0,
        hasStageOutput: false,
        compilationMode: "standard",
        examMode: true,
      });
      expect(exam?.kind).toBe("empty_ok");
      expect(exam?.hint).toBeUndefined();
    });

    it("points to stage tab when stage output was produced", () => {
      const notice = resolveJavaConsoleNotice({
        exitStatus: "ok",
        stdout: "",
        stderr: "",
        hasTrap: false,
        userDiagnosticsCount: 0,
        hasStageOutput: true,
        compilationMode: "standard",
        examMode: false,
      });
      expect(notice?.kind).toBe("stage_only");
      expect(notice?.message).toContain("Bühne");
    });

    it("returns null when stdout, stderr, trap, or diagnostics are present", () => {
      expect(
        resolveJavaConsoleNotice({
          exitStatus: "ok",
          stdout: "Hallo\n",
          stderr: "",
          hasTrap: false,
          userDiagnosticsCount: 0,
          hasStageOutput: false,
          compilationMode: "standard",
          examMode: false,
        }),
      ).toBeNull();
    });
  });

  describe("resolvePythonConsoleNotice", () => {
    it("distinguishes idle, empty ok, stage-only, time-travel frame, and examMode", () => {
      expect(
        resolvePythonConsoleNotice({
          exitStatus: "idle",
          displayedStdout: "",
          hasDiagnostics: false,
          hasStageOutput: false,
          inTimeTravelFrame: false,
          examMode: false,
        })?.kind,
      ).toBe("idle");

      const emptyOk = resolvePythonConsoleNotice({
        exitStatus: "ok",
        displayedStdout: "",
        hasDiagnostics: false,
        hasStageOutput: false,
        inTimeTravelFrame: false,
        examMode: false,
      });
      expect(emptyOk?.kind).toBe("empty_ok");
      expect(emptyOk?.message).toBe("Ausführung erfolgreich — keine Konsolenausgabe.");
      expect(emptyOk?.hint).toContain("print(...)");

      const examEmptyOk = resolvePythonConsoleNotice({
        exitStatus: "ok",
        displayedStdout: "",
        hasDiagnostics: false,
        hasStageOutput: false,
        inTimeTravelFrame: false,
        examMode: true,
      });
      expect(examEmptyOk?.hint).toBeUndefined();

      expect(
        resolvePythonConsoleNotice({
          exitStatus: "ok",
          displayedStdout: "",
          hasDiagnostics: false,
          hasStageOutput: true,
          inTimeTravelFrame: false,
          examMode: false,
        })?.kind,
      ).toBe("stage_only");

      expect(
        resolvePythonConsoleNotice({
          exitStatus: "ok",
          displayedStdout: "",
          hasDiagnostics: false,
          hasStageOutput: false,
          inTimeTravelFrame: true,
          examMode: false,
        })?.kind,
      ).toBe("timetravel_empty");

      expect(
        resolvePythonConsoleNotice({
          exitStatus: "ok",
          displayedStdout: "42\n",
          hasDiagnostics: false,
          hasStageOutput: false,
          inTimeTravelFrame: false,
          examMode: false,
        }),
      ).toBeNull();
    });
  });

  describe("resolveSqlResultNotice", () => {
    it("handles 0-row SELECT, DDL/DML changes (including 0), and empty input", () => {
      const emptyRows = resolveSqlResultNotice({
        columnsCount: 3,
        rowsCount: 0,
        changes: undefined,
        hasError: false,
        examMode: false,
      });
      expect(emptyRows?.kind).toBe("empty_rows");
      expect(emptyRows?.hint).toContain("WHERE");

      const emptyRowsExam = resolveSqlResultNotice({
        columnsCount: 3,
        rowsCount: 0,
        changes: undefined,
        hasError: false,
        examMode: true,
      });
      expect(emptyRowsExam?.kind).toBe("empty_rows");
      expect(emptyRowsExam?.hint).toBeUndefined();

      const noStmt = resolveSqlResultNotice({
        columnsCount: 0,
        rowsCount: 0,
        changes: undefined,
        hasError: false,
        examMode: false,
      });
      expect(noStmt?.kind).toBe("no_statement");

      const ddlZeroChanges = resolveSqlResultNotice({
        columnsCount: 0,
        rowsCount: 0,
        changes: 0,
        hasError: false,
        examMode: false,
      });
      expect(ddlZeroChanges?.kind).toBe("dml_ok");
      expect(ddlZeroChanges?.message).toContain("0 Zeilen");

      expect(
        resolveSqlResultNotice({
          columnsCount: 2,
          rowsCount: 5,
          changes: undefined,
          hasError: false,
          examMode: false,
        }),
      ).toBeNull();
    });
  });
});

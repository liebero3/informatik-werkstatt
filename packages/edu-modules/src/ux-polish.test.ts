import { describe, expect, it, vi } from "vitest";

vi.mock("struktolab/editor", () => ({
  applyDocument: () => true,
  serializeDocument: () => ({}),
}));
vi.mock("struktolab/renderer", () => ({}));
import {
  buildConsoleTranscript,
  hasLocalCodeEdits,
  resolveVisibleInputPrompt,
} from "./java/JavaWorkspaceView.js";
import {
  buildPythonConsoleTranscript,
  hasLocalPythonEdits,
} from "./python/PythonWorkspaceView.js";
import { classifySqlExecutionError } from "./sql/SqlWorkspaceView.js";
import { isShortViewportHeight } from "./blocks/BlocksWorkspaceView.js";
import {
  isCompactStruktogrammViewport,
  resolveEffectiveHideCode,
  resolveInitialHideCodePane,
} from "./struktogramm/StruktogrammView.js";
import { computeAutomatonViewBox } from "./automata/AutomataWorkspaceView.js";
import { getAutomataPreset } from "./automata/examples.js";

describe("Edu-modules R2-4 UX polish helpers (#100, #104, #105, #107, #114)", () => {
  describe("#100: Local-edit detection before overwriting with starter examples", () => {
    const starters = [
      "class Main { void main() {} }",
      "class Demo { void main() {} }",
    ];

    it("allows fast switching on empty, baseline, or unmodified starter code", () => {
      expect(hasLocalCodeEdits("", starters[0]!, starters)).toBe(false);
      expect(hasLocalCodeEdits("   \n ", starters[0]!, starters)).toBe(false);
      expect(hasLocalCodeEdits(starters[0]!, starters[0]!, starters)).toBe(false);
      expect(hasLocalCodeEdits(starters[1]!, starters[0]!, starters)).toBe(false);

      expect(hasLocalPythonEdits("print(1)", "print(1)", ["print(1)"])).toBe(false);
      expect(hasLocalPythonEdits("print(2)", "print(1)", ["print(1)", "print(2)"])).toBe(false);
    });

    it("detects local student edits in both Java and Python", () => {
      expect(
        hasLocalCodeEdits("class Main { int x = 42; }", starters[0]!, starters),
      ).toBe(true);
      expect(
        hasLocalPythonEdits("name = 'Ada'\nprint(name)", "print(1)", ["print(1)"]),
      ).toBe(true);
    });
  });

  describe("#114: Conversational console transcript & prompt deduplication", () => {
    it("interleaves prompts, replies, empty lines, and EOF chronologically", () => {
      const stdout =
        "Wie heißt du? Wie alt bist du? Hallo Anna! In einem Jahr bist du 17.\n";
      const transcript = buildConsoleTranscript({
        stdout,
        checkpoints: [
          { stdoutOffset: "Wie heißt du? ".length, text: "Anna" },
          { stdoutOffset: "Wie heißt du? Wie alt bist du? ".length, text: "16" },
        ],
      });

      expect(transcript).toEqual([
        { kind: "output", text: "Wie heißt du? " },
        { kind: "input", text: "Anna", isEmpty: false },
        { kind: "output", text: "Wie alt bist du? " },
        { kind: "input", text: "16", isEmpty: false },
        { kind: "output", text: "Hallo Anna! In einem Jahr bist du 17.\n" },
      ]);
    });

    it("marks empty student lines and EOF clearly in Python & Java transcripts", () => {
      const pyTranscript = buildPythonConsoleTranscript({
        stdout: "Frage: ",
        checkpoints: [{ stdoutOffset: 7, text: "" }],
        eofSent: true,
      });

      expect(pyTranscript).toEqual([
        { kind: "output", text: "Frage: " },
        { kind: "input", text: "", isEmpty: true },
        { kind: "eof" },
      ]);
    });

    it("suppresses duplicate prompt heading when stdout already ends with the prompt", () => {
      expect(resolveVisibleInputPrompt("Wie heißt du? ", "Wie heißt du? ")).toBeNull();
      expect(resolveVisibleInputPrompt("Hallo\nWie heißt du? ", "Wie heißt du?")).toBeNull();
      expect(resolveVisibleInputPrompt("", "Wie heißt du? ")).toBe("Wie heißt du? ");
      expect(resolveVisibleInputPrompt("Start\n", "Name: ")).toBe("Name: ");
      expect(resolveVisibleInputPrompt("", "")).toBe("Eingabe erwartet:");
      expect(resolveVisibleInputPrompt("Bereits ausgegeben", "")).toBeNull();
    });
  });

  describe("#107: SQL guest-mode & error classification", () => {
    it("separates auth_required, session_expired, busy, network, and generic errors", () => {
      expect(
        classifySqlExecutionError(
          new Error("Bitte melde dich links im Konto-Bereich an, um SQL-Abfragen auszuführen."),
        ).kind,
      ).toBe("auth_required");
      expect(classifySqlExecutionError(new Error("HTTP 401")).kind).toBe("auth_required");
      expect(
        classifySqlExecutionError(new Error("Deine Sitzung ist abgelaufen.")).kind,
      ).toBe("session_expired");
      expect(classifySqlExecutionError(new TypeError("Failed to fetch")).kind).toBe("network");
      expect(classifySqlExecutionError(new Error("HTTP 503")).kind).toBe("busy");
      expect(classifySqlExecutionError(new Error("HTTP 429")).kind).toBe("busy");
      expect(classifySqlExecutionError(new Error("HTTP 500")).kind).toBe("unknown");
    });
  });

  describe("#104: Short-height viewport thresholds for Blocks & Struktogramm", () => {
    it("detects landscape mobile heights (844x390) and narrow mobile (320x568)", () => {
      expect(isShortViewportHeight(390)).toBe(true);
      expect(isShortViewportHeight(500)).toBe(true);
      expect(isShortViewportHeight(844)).toBe(false);

      expect(isCompactStruktogrammViewport(844, 390)).toBe(true);
      expect(isCompactStruktogrammViewport(320, 568)).toBe(true);
      expect(isCompactStruktogrammViewport(1280, 800)).toBe(false);
    });

    it("keeps Struktogramm hideCodePane authoritative after edits unless pseudocodeLock is active", () => {
      // Initial state honors both document setting and compact viewport thresholds
      expect(resolveInitialHideCodePane(true, 1280, 800)).toBe(true);
      expect(resolveInitialHideCodePane(false, 844, 390)).toBe(true);
      expect(resolveInitialHideCodePane(false, 320, 568)).toBe(true);
      expect(resolveInitialHideCodePane(false, 1280, 800)).toBe(false);

      // Once user toggles "Pseudocode anzeigen" (hideCodePane = false), code pane becomes visible
      // even if serialized doc previously persisted hideCode: true
      expect(resolveEffectiveHideCode(false, false)).toBe(false);
      expect(resolveEffectiveHideCode(false, true)).toBe(true);
      // pseudocodeLock always forces hideCode
      expect(resolveEffectiveHideCode(true, false)).toBe(true);
      expect(resolveEffectiveHideCode(true, true)).toBe(true);
    });
  });

  describe("#105: Automaton tight padded SVG viewBox calculation", () => {
    it("returns a sensible fallback viewBox for empty automata", () => {
      expect(computeAutomatonViewBox([], [])).toEqual({
        minX: 0,
        minY: 0,
        width: 320,
        height: 200,
      });
    });

    it("includes start arrows, all states, and top self-loops for the default even-ones DFA", () => {
      const preset = getAutomataPreset("even-ones-dfa").document;
      const vb = computeAutomatonViewBox(preset.states, preset.transitions);

      for (const s of preset.states) {
        expect(vb.minX).toBeLessThanOrEqual(s.x - 28);
        expect(vb.minX + vb.width).toBeGreaterThanOrEqual(s.x + 28);
        expect(vb.minY + vb.height).toBeGreaterThanOrEqual(s.y + 28);
        if (s.isStart) {
          expect(vb.minX).toBeLessThanOrEqual(s.x - 28 - 36);
        }
      }

      // Verify top self-loop arc & label above states are inside the viewBox
      const selfLoopStates = preset.states.filter((s) =>
        preset.transitions.some((t) => t.from === s.id && t.to === s.id),
      );
      expect(selfLoopStates.length).toBeGreaterThan(0);
      for (const s of selfLoopStates) {
        expect(vb.minY).toBeLessThanOrEqual(s.y - 28 - 54);
      }
    });

    it("ignores non-finite state coordinates gracefully without producing NaN viewBox", () => {
      const vb = computeAutomatonViewBox(
        [{ id: "q0", label: "q0", x: Number.NaN, y: Number.POSITIVE_INFINITY, isStart: true, isAccepting: false }],
        [],
      );
      expect(vb).toEqual({ minX: 0, minY: 0, width: 320, height: 200 });
    });
  });
});

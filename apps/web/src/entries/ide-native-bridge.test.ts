import { describe, expect, it } from "vitest";
import {
  buildNativeEditorContext,
  extractWebActiveFilePathFromAriaLabel,
  isForeignInputElement,
  shouldEnableCodeSymbolBar,
} from "./ide.js";

describe("ide native bridge & symbol bar helpers (#103, #111)", () => {
  it("extracts active Web tab file paths from CodeMirror aria-label", () => {
    expect(extractWebActiveFilePathFromAriaLabel("Quelltext von index.html")).toBe("index.html");
    expect(extractWebActiveFilePathFromAriaLabel("Quelltext von style.css")).toBe("style.css");
    expect(extractWebActiveFilePathFromAriaLabel("Quelltext von app.js")).toBe("app.js");
    expect(extractWebActiveFilePathFromAriaLabel("Code-Editor")).toBeNull();
    expect(extractWebActiveFilePathFromAriaLabel(null)).toBeNull();
  });

  it("identifies foreign form controls and modal dialog targets so symbols never inject into code", () => {
    const makeEl = (tagName: string, inDialog = false) => ({
      tagName,
      closest: (selector: string) =>
        inDialog && selector.includes("dialog") ? ({} as Element) : null,
    });

    expect(isForeignInputElement(makeEl("INPUT"))).toBe(true);
    expect(isForeignInputElement(makeEl("TEXTAREA"))).toBe(true);
    expect(isForeignInputElement(makeEl("SELECT"))).toBe(true);
    expect(isForeignInputElement(makeEl("DIV", true))).toBe(true);
    expect(isForeignInputElement(makeEl("DIV", false))).toBe(false);
    expect(isForeignInputElement(null)).toBe(false);
  });

  it("hides web CodeSymbolBar when native iPad accessory bar is active, on Startseite, in visual modules, readOnly, modals, or foreign focus", () => {
    const base = {
      showCodeSymbolBar: true,
      hasNativeAccessoryBar: false,
      isWorkbenchVisible: true,
      moduleKind: "web" as const,
      readOnly: false,
      hasOpenModal: false,
      hasForeignFocus: false,
    };

    expect(shouldEnableCodeSymbolBar(base)).toBe(true);
    expect(shouldEnableCodeSymbolBar({ ...base, moduleKind: "java" })).toBe(true);
    expect(shouldEnableCodeSymbolBar({ ...base, moduleKind: "python" })).toBe(true);
    expect(shouldEnableCodeSymbolBar({ ...base, moduleKind: "sql" })).toBe(true);

    // No duplicate bar on native iPadOS
    expect(shouldEnableCodeSymbolBar({ ...base, hasNativeAccessoryBar: true })).toBe(false);
    // Visual modules & Startseite (isWorkbenchVisible === false)
    expect(shouldEnableCodeSymbolBar({ ...base, moduleKind: "blocks" })).toBe(false);
    expect(shouldEnableCodeSymbolBar({ ...base, moduleKind: "automata" })).toBe(false);
    expect(shouldEnableCodeSymbolBar({ ...base, moduleKind: "struktogramm" })).toBe(false);
    expect(shouldEnableCodeSymbolBar({ ...base, isWorkbenchVisible: false })).toBe(false);
    // Read-only (including frozen workspace or collab navigator), modal, foreign focus
    expect(shouldEnableCodeSymbolBar({ ...base, readOnly: true })).toBe(false);
    expect(shouldEnableCodeSymbolBar({ ...base, hasOpenModal: true })).toBe(false);
    expect(shouldEnableCodeSymbolBar({ ...base, hasForeignFocus: true })).toBe(false);
  });

  it("enables CodeSymbolBar and NativeEditorContext with canRunTests for assignment, workspace, and exam workbenches", () => {
    // Saved assignment / workspace route (isWorkbenchVisible === true)
    const assignmentCtx = buildNativeEditorContext({
      isWorkbenchVisible: true,
      moduleKind: "java",
      readOnly: false,
      inExam: false,
      filePath: "QueueZaehler.java",
      canRunTests: true,
      tabSize: 4,
      hasOpenModal: false,
      hasForeignFocus: false,
    });
    expect(assignmentCtx).toEqual({
      moduleKind: "java",
      readOnly: false,
      inExam: false,
      filePath: "QueueZaehler.java",
      canRunTests: true,
      tabSize: 4,
    });

    // Active exam workspace route (isWorkbenchVisible === true, inExam === true)
    const examWorkspaceCtx = buildNativeEditorContext({
      isWorkbenchVisible: true,
      moduleKind: "sql",
      readOnly: false,
      inExam: true,
      filePath: "query.sql",
      canRunTests: true,
      tabSize: 2,
      hasOpenModal: false,
      hasForeignFocus: false,
    });
    expect(examWorkspaceCtx).toEqual({
      moduleKind: "sql",
      readOnly: false,
      inExam: true,
      filePath: "query.sql",
      canRunTests: true,
      tabSize: 2,
    });

    // Startseite (isWorkbenchVisible === false) disables both editor input and canRunTests
    const homeCtx = buildNativeEditorContext({
      isWorkbenchVisible: false,
      moduleKind: "java",
      readOnly: false,
      inExam: false,
      filePath: "Main.java",
      canRunTests: true,
      tabSize: 4,
      hasOpenModal: false,
      hasForeignFocus: false,
    });
    expect(homeCtx.readOnly).toBe(true);
    expect(homeCtx.canRunTests).toBe(false);
  });

  it("builds NativeEditorContext accurately across Java -> Python -> Web (HTML/CSS/JS) -> Blocks and foreign focus states", () => {
    const webCssCtx = buildNativeEditorContext({
      isWorkbenchVisible: true,
      moduleKind: "web",
      readOnly: false,
      inExam: false,
      filePath: "style.css",
      canRunTests: false,
      tabSize: 2,
      hasOpenModal: false,
      hasForeignFocus: false,
    });
    expect(webCssCtx).toEqual({
      moduleKind: "web",
      readOnly: false,
      inExam: false,
      filePath: "style.css",
      canRunTests: false,
      tabSize: 2,
    });

    // Visual module or foreign focus marks readOnly: true so native bar and Tab stay hidden/inactive
    const blocksCtx = buildNativeEditorContext({
      isWorkbenchVisible: true,
      moduleKind: "blocks",
      readOnly: false,
      inExam: false,
      filePath: "program.blocks.json",
      canRunTests: false,
      tabSize: 2,
      hasOpenModal: false,
      hasForeignFocus: false,
    });
    expect(blocksCtx.readOnly).toBe(true);

    const stdinFocusCtx = buildNativeEditorContext({
      isWorkbenchVisible: true,
      moduleKind: "python",
      readOnly: false,
      inExam: true,
      filePath: "main.py",
      canRunTests: true,
      tabSize: 4,
      hasOpenModal: false,
      hasForeignFocus: true,
    });
    expect(stdinFocusCtx.readOnly).toBe(true);
    expect(stdinFocusCtx.inExam).toBe(true);
  });
});

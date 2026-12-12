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
      routeKind: "workshop" as const,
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
    // Visual modules & Startseite
    expect(shouldEnableCodeSymbolBar({ ...base, moduleKind: "blocks" })).toBe(false);
    expect(shouldEnableCodeSymbolBar({ ...base, moduleKind: "automata" })).toBe(false);
    expect(shouldEnableCodeSymbolBar({ ...base, moduleKind: "struktogramm" })).toBe(false);
    expect(shouldEnableCodeSymbolBar({ ...base, routeKind: "home" })).toBe(false);
    // Read-only, modal, foreign focus (e.g. stdin / rename input)
    expect(shouldEnableCodeSymbolBar({ ...base, readOnly: true })).toBe(false);
    expect(shouldEnableCodeSymbolBar({ ...base, hasOpenModal: true })).toBe(false);
    expect(shouldEnableCodeSymbolBar({ ...base, hasForeignFocus: true })).toBe(false);
  });

  it("builds NativeEditorContext accurately across Java -> Python -> Web (HTML/CSS/JS) -> Blocks and exam/readOnly states", () => {
    const javaCtx = buildNativeEditorContext({
      routeKind: "workshop",
      moduleKind: "java",
      readOnly: false,
      inExam: false,
      filePath: "Main.java",
      canRunTests: true,
      tabSize: 4,
      hasOpenModal: false,
      hasForeignFocus: false,
    });
    expect(javaCtx).toEqual({
      moduleKind: "java",
      readOnly: false,
      inExam: false,
      filePath: "Main.java",
      canRunTests: true,
      tabSize: 4,
    });

    const webCssCtx = buildNativeEditorContext({
      routeKind: "workshop",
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
      routeKind: "workshop",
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
      routeKind: "workshop",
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

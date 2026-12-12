import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  darkThemeCompartment,
  isDarkTheme,
  oideEditorTheme,
} from "./CodeEditorCm6.js";

describe("CodeEditorCm6 theme & dark-mode gutter (Issue #43)", () => {
  it("maps all 4 ThemeId values accurately in isDarkTheme", () => {
    expect(isDarkTheme("light")).toBe(false);
    expect(isDarkTheme("hc-light")).toBe(false);
    expect(isDarkTheme("dark")).toBe(true);
    expect(isDarkTheme("hc-dark")).toBe(true);
  });

  it("reconfigures EditorView.darkTheme dynamically via darkThemeCompartment without recreating state", () => {
    let state = EditorState.create({
      doc: "int x = 1;",
      extensions: [
        oideEditorTheme,
        darkThemeCompartment.of(EditorView.darkTheme.of(isDarkTheme("light"))),
      ],
    });
    expect(state.facet(EditorView.darkTheme)).toBe(false);

    state = state.update({
      effects: darkThemeCompartment.reconfigure(
        EditorView.darkTheme.of(isDarkTheme("dark")),
      ),
    }).state;
    expect(state.facet(EditorView.darkTheme)).toBe(true);

    state = state.update({
      effects: darkThemeCompartment.reconfigure(
        EditorView.darkTheme.of(isDarkTheme("hc-light")),
      ),
    }).state;
    expect(state.facet(EditorView.darkTheme)).toBe(false);

    state = state.update({
      effects: darkThemeCompartment.reconfigure(
        EditorView.darkTheme.of(isDarkTheme("hc-dark")),
      ),
    }).state;
    expect(state.facet(EditorView.darkTheme)).toBe(true);
  });

  it("defines a static oideEditorTheme referencing all core OIDE CSS tokens", () => {
    const state = EditorState.create({
      doc: "SELECT 1;",
      extensions: [oideEditorTheme],
    });
    const styleModules = state.facet(EditorView.styleModule);
    const css = styleModules.map((m) => m.getRules()).join("\n");

    expect(css).toContain("var(--oide-editor-gutter");
    expect(css).toContain("var(--oide-editor-bg)");
    expect(css).toContain("var(--oide-border)");
    expect(css).toContain("var(--oide-font-mono)");
    expect(css).toContain("var(--oide-fg)");
    expect(css).toContain("var(--oide-accent-soft)");
    expect(css).toContain(".cm-gutters");
    expect(css).toContain(".cm-activeLineGutter");
    expect(css).toContain(".cm-cursor");
  });
});

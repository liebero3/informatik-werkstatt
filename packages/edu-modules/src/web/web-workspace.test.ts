/// <reference types="node" />
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { getWebPreset } from "./examples.js";
import {
  appendWebConsoleEntry,
  computeWebViewportLayout,
  isUnmodifiedWebPreset,
  mapSandboxConsoleSource,
  parseSandboxConsoleMessage,
} from "./WebWorkspaceView.js";

describe("WebWorkspaceView pure helpers (#106, #123, #100)", () => {
  it("simulates true 768px iPad and 375px Mobile widths and scales cleanly in narrow containers (#106)", () => {
    const desktop = computeWebViewportLayout("desktop", false, "fit", 405);
    expect(desktop.simulatedWidthPx).toBeNull();
    expect(desktop.scale).toBe(1);

    // 405px preview column -> available = 405 - 24 = 381px; iPad simulated width stays 768px!
    const ipadFit = computeWebViewportLayout("ipad", false, "fit", 405);
    expect(ipadFit.simulatedWidthPx).toBe(768);
    expect(ipadFit.simulatedHeightPx).toBe(1024);
    expect(ipadFit.scale).toBeCloseTo(381 / 768, 3);
    expect(ipadFit.scalePercent).toBe(50);
    expect(ipadFit.labelDe).toContain("768 × 1024 px");
    expect(ipadFit.labelDe).toContain("50 %");

    // Rotated iPad (landscape) -> 1024 × 768
    const ipadLandscape = computeWebViewportLayout("ipad", true, "fit", 405);
    expect(ipadLandscape.simulatedWidthPx).toBe(1024);
    expect(ipadLandscape.simulatedHeightPx).toBe(768);

    // 1:1 actual scale keeps scale = 1
    const ipadActual = computeWebViewportLayout("ipad", false, "actual", 405);
    expect(ipadActual.simulatedWidthPx).toBe(768);
    expect(ipadActual.scale).toBe(1);
    expect(ipadActual.scalePercent).toBe(100);

    // Mobile portrait -> 375 × 667, fits at 100% inside 405px (available 381px >= 375px)
    const mobileFit = computeWebViewportLayout("mobile", false, "fit", 405);
    expect(mobileFit.simulatedWidthPx).toBe(375);
    expect(mobileFit.simulatedHeightPx).toBe(667);
    expect(mobileFit.scale).toBe(1);
  });

  it("parses sandbox console messages strictly and caps/collapses entries (#123)", () => {
    expect(parseSandboxConsoleMessage({ type: "console-clear", runId: 2 })).toEqual({
      type: "console-clear",
      runId: 2,
    });

    const msg = parseSandboxConsoleMessage({
      type: "console",
      runId: 2,
      level: "error",
      message: "TypeError: x is null",
      file: "app.js",
      line: 12,
      col: 4,
    });
    expect(msg).toEqual({
      type: "console",
      runId: 2,
      level: "error",
      message: "TypeError: x is null",
      file: "app.js",
      line: 12,
      col: 4,
    });

    expect(parseSandboxConsoleMessage({ type: "console", runId: -1, level: "log" })).toBeNull();
    expect(parseSandboxConsoleMessage({ type: "console", runId: 1, level: "debug" })).toBeNull();
    expect(parseSandboxConsoleMessage(null)).toBeNull();

    // Collapse consecutive identical entries
    const first = appendWebConsoleEntry([], {
      id: 1,
      runId: 2,
      level: "log",
      message: "tick",
      file: "app.js",
      line: 5,
      col: 1,
      timestamp: "10:00:01",
    });
    const second = appendWebConsoleEntry(first.entries, {
      id: 2,
      runId: 2,
      level: "log",
      message: "tick",
      file: "app.js",
      line: 5,
      col: 1,
      timestamp: "10:00:02",
    });
    expect(second.entries).toHaveLength(1);
    expect(second.entries[0]?.count).toBe(2);
    expect(second.truncated).toBe(false);

    // Bounded max entries
    const capped = appendWebConsoleEntry(
      second.entries,
      {
        id: 3,
        runId: 2,
        level: "warn",
        message: "different",
        file: "app.js",
        line: 8,
        col: 1,
        timestamp: "10:00:03",
      },
      1,
    );
    expect(capped.truncated).toBe(true);
    expect(capped.entries).toHaveLength(1);

    // Errors still appear after the limit for output is reached
    const { count: _count, ...output } = second.entries[0]!;
    const withError = appendWebConsoleEntry(capped.entries, { ...output, level: "error" }, 1);
    expect(withError.truncated).toBe(false);
    expect(withError.entries.map((e) => e.level)).toEqual(["log", "error"]);
  });

  it("parses reports about links, files that did not load and the output limit", () => {
    const report = (level: string, details: object = {}) =>
      parseSandboxConsoleMessage({ type: "console", runId: 1, level, message: "a.html", ...details });
    expect(report("limit")).toEqual({ type: "limit", runId: 1 });
    expect(report("link", { path: "a.html" })).toEqual({
      type: "link",
      runId: 1,
      address: "a.html",
      path: "a.html",
    });
    expect(report("load", { path: null, directive: "img-src" })).toEqual({
      type: "load",
      runId: 1,
      address: "a.html",
      path: null,
      directive: "img-src",
    });
  });

  it("decodes the paths of links and takes a folder for its index.html", () => {
    const link = (path: string | null) =>
      parseSandboxConsoleMessage({ type: "console", runId: 1, level: "link", message: "x", path });
    expect(link("")).toMatchObject({ path: "index.html" });
    expect(link("seiten/")).toMatchObject({ path: "seiten/index.html" });
    expect(link("seiten/a.html")).toMatchObject({ path: "seiten/a.html" });
    expect(link("f%C3%BCr%20dich/")).toMatchObject({ path: "für dich/index.html" });
    expect(link("100%%20neu.html")).toMatchObject({ path: "100% neu.html" });
    expect(link("%ff.html")).toMatchObject({ path: "%ff.html" });
    expect(link(null)).toMatchObject({ path: null });
  });

  it("explains errors whose details the browser hides", () => {
    const report = (level: string, message: string) =>
      parseSandboxConsoleMessage({ type: "console", runId: 1, level, message, file: "", line: 0 });
    expect(report("error", "Script error.")).toMatchObject({
      level: "error",
      message: expect.stringContaining("Verschiebe den Code in eine eigene Datei"),
    });
    expect(report("log", "Script error.")).toMatchObject({ message: "Script error." });
  });

  it("explains blocked alert, prompt and confirm calls in German", () => {
    const call = (level: string, message: string) =>
      parseSandboxConsoleMessage({ type: "console", runId: 1, level, message });

    const alertCall = call("alert", "Hallo");
    expect(alertCall).toMatchObject({ type: "console", level: "warn" });
    expect(alertCall).toHaveProperty("message", expect.stringContaining('alert("Hallo") öffnet'));
    expect(call("prompt", "Name?")).toHaveProperty("message", expect.stringContaining("immer null"));
    expect(call("confirm", "Ok?")).toHaveProperty("message", expect.stringContaining("immer false"));
    expect(call("toString", "x")).toBeNull();
  });

  it("maps blob URLs and srcdoc errors back to virtual project file paths (#123)", () => {
    const urlMap: Record<string, string> = {
      "blob:null/1111-aaaa": "app.js",
      "blob:null/2222-bbbb": "style.css",
    };

    const jsError = mapSandboxConsoleSource(
      "blob:null/1111-aaaa",
      14,
      "ReferenceError: foo is not defined\n    at blob:null/1111-aaaa:14:5",
      urlMap,
      "index.html",
    );
    expect(jsError.file).toBe("app.js");
    expect(jsError.message).toContain("at app.js:14:5");
    expect(jsError.message).not.toContain("blob:null/");
    // The colon is part of the file name here, not the end of a protocol.
    const colon = { "data:text/javascript,x": "teil1:app.js" };
    expect(mapSandboxConsoleSource("teil1:app.js", 1, "x", colon, "index.html").file).toBe("teil1:app.js");
    expect(mapSandboxConsoleSource("chrome:app.js", 1, "x", colon, "index.html").file).toBe("");

    const inlineHtmlError = mapSandboxConsoleSource(
      "about:srcdoc",
      9,
      "SyntaxError: Unexpected token",
      urlMap,
      "index.html",
    );
    expect(inlineHtmlError.file).toBe("index.html");

    const plainLog = mapSandboxConsoleSource("", 0, "Hallo Welt", urlMap, "index.html");
    expect(plainLog.file).toBe("");
    expect(plainLog.message).toBe("Hallo Welt");
  });

  it("detects unmodified presets vs edited Web projects for safe preset switching (#100)", () => {
    const presetDoc = getWebPreset("business-card").document;
    expect(isUnmodifiedWebPreset(presetDoc)).toBe(true);

    const editedDoc = {
      ...presetDoc,
      files: presetDoc.files.map((f) =>
        f.path === "style.css" ? { ...f, content: `${f.content}\n/* edited */\n` } : f,
      ),
    };
    expect(isUnmodifiedWebPreset(editedDoc)).toBe(false);

    const extraFileDoc = {
      ...presetDoc,
      files: [
        ...presetDoc.files,
        { path: "extra.css", mimeType: "text/css;charset=utf-8", content: "h1 { color: red; }" },
      ],
    };
    expect(isUnmodifiedWebPreset(extraFileDoc)).toBe(false);
  });

  it("separates destructive file deletion from file tabs and avoids sub-44px inline touch overrides (#129)", () => {
    const src = readFileSync(new URL("./WebWorkspaceView.tsx", import.meta.url), "utf8");
    // Must not embed tiny 22px delete cross buttons directly inside the tablist
    expect(src).not.toContain('minWidth: "22px"');
    expect(src).not.toContain('minHeight: "22px"');
    expect(src).not.toContain('minHeight: "26px"');
    // Must provide a direct file picker and clearly labeled separated delete action
    expect(src).toContain('aria-label="Projektdatei direkt wählen"');
    expect(src).toContain("Datei löschen");
  });
});

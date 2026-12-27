import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { ensureSyntaxTree } from "@codemirror/language";
import { highlightTree } from "@lezer/highlight";
import {
  getDefaultTabSize,
  getLanguageExtension,
  oideHighlightStyle,
  resolveEditorLanguage,
  type EditorLanguage,
} from "./language-extensions.js";

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace("#", "").trim();
  const num = Number.parseInt(clean, 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const channel = (v: number): number => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(hexToRgb(fgHex));
  const l2 = relativeLuminance(hexToRgb(bgHex));
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

describe("language-extensions (Issue #45)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("resolves explicit language and filePath extensions accurately", () => {
    expect(resolveEditorLanguage({ language: "java", filePath: "index.html" })).toBe("java");
    expect(resolveEditorLanguage({ filePath: "Main.java" })).toBe("java");
    expect(resolveEditorLanguage({ filePath: "src/main.py" })).toBe("python");
    expect(resolveEditorLanguage({ filePath: "query.SQL" })).toBe("sql");
    expect(resolveEditorLanguage({ filePath: "index.html" })).toBe("html");
    expect(resolveEditorLanguage({ filePath: "page.htm" })).toBe("html");
    expect(resolveEditorLanguage({ filePath: "icon.svg" })).toBe("html");
    expect(resolveEditorLanguage({ filePath: "style.css" })).toBe("css");
    expect(resolveEditorLanguage({ filePath: "app.js" })).toBe("javascript");
    expect(resolveEditorLanguage({ filePath: "module.mjs" })).toBe("javascript");
    expect(resolveEditorLanguage({ filePath: "notes.txt" })).toBe("plain");
    expect(resolveEditorLanguage({})).toBe("plain");
  });

  it("provides sensible default tab sizes per language", () => {
    expect(getDefaultTabSize("java")).toBe(4);
    expect(getDefaultTabSize("python")).toBe(4);
    expect(getDefaultTabSize("sql")).toBe(2);
    expect(getDefaultTabSize("html")).toBe(2);
    expect(getDefaultTabSize("css")).toBe(2);
    expect(getDefaultTabSize("javascript")).toBe(2);
    expect(getDefaultTabSize("plain")).toBe(2);
  });

  const samples: ReadonlyArray<readonly [EditorLanguage, string]> = [
    ["java", '// Comment\npublic class Main { int x = 42; String s = "hi"; }'],
    ["python", '# Comment\ndef greet(n):\n    x = 42\n    return "hi"'],
    ["sql", "-- Comment\nSELECT name, 42 FROM users WHERE role = 'student';"],
    ["html", '<!-- Comment --><div class="card"><h1>Hello</h1></div>'],
    ["css", "/* Comment */\n.card { color: #1d63dc; padding: 12px; }"],
    ["javascript", '// Comment\nconst answer = 42;\nfunction hi() { return "ok"; }'],
  ];

  for (const [lang, code] of samples) {
    it(`produces highlighted syntax tokens for ${lang}`, () => {
      // CodeMirror stops its initial parse after 20 ms of wall-clock time. Every clock read jumps
      // ahead by 1 s, so the test behaves as on a heavily loaded machine.
      let now = 0;
      vi.spyOn(Date, "now").mockImplementation(() => (now += 1000));

      const state = EditorState.create({
        doc: code,
        extensions: [getLanguageExtension(lang)],
      });
      const tree = ensureSyntaxTree(state, code.length, Number.POSITIVE_INFINITY);
      expect(tree).not.toBeNull();
      const classes = new Set<string>();
      highlightTree(tree!, oideHighlightStyle, (_from, _to, cls) => {
        if (cls.length > 0) {
          classes.add(cls);
        }
      });
      expect(classes.size).toBeGreaterThanOrEqual(3);
    });
  }

  it("returns an empty extension for plain language", () => {
    expect(getLanguageExtension("plain")).toEqual([]);
  });

  it("meets WCAG AA (>= 4.5:1) in light/dark and AAA (>= 7:1) in hc-light/hc-dark for all --oide-syntax-* tokens", () => {
    const tokensPath = resolve(import.meta.dirname, "../styles/tokens.css");
    const css = readFileSync(tokensPath, "utf8");

    const themeSpecs: ReadonlyArray<readonly [string, RegExp, number]> = [
      ["light", /:root,\s*\[data-theme="light"\]\s*\{([\s\S]*?)\n  \}/, 4.5],
      ["dark", /\[data-theme="dark"\]\s*\{([\s\S]*?)\n  \}/, 4.5],
      ["hc-light", /\[data-theme="hc-light"\]\s*\{([\s\S]*?)\n  \}/, 7.0],
      ["hc-dark", /\[data-theme="hc-dark"\]\s*\{([\s\S]*?)\n  \}/, 7.0],
    ];

    for (const [themeName, blockRe, minRatio] of themeSpecs) {
      const match = css.match(blockRe);
      expect(match, `Missing theme block for ${themeName}`).not.toBeNull();
      const body = match![1]!;

      const bgMatch = body.match(/--oide-editor-bg:\s*(#[0-9a-fA-F]{6})/);
      expect(bgMatch, `Missing --oide-editor-bg for ${themeName}`).not.toBeNull();
      const bgHex = bgMatch![1]!;

      const syntaxTokens = [...body.matchAll(/(--oide-syntax-[a-z-]+):\s*(#[0-9a-fA-F]{6})/g)];
      expect(syntaxTokens.length, `Expected 12 syntax tokens in ${themeName}`).toBe(12);

      for (const [, tokenName, fgHex] of syntaxTokens) {
        const ratio = contrastRatio(fgHex!, bgHex);
        expect(
          ratio,
          `${themeName} ${tokenName} (${fgHex}) on ${bgHex} contrast ${ratio.toFixed(2)} < ${minRatio}`,
        ).toBeGreaterThanOrEqual(minRatio);
      }
    }
  });
});

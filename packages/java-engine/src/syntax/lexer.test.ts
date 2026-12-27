import { describe, expect, it } from "vitest";
import { buildLineIndex } from "../contracts/index.js";
import { lexJava, reconstructSource } from "./lexer.js";
import { GreenFlags, TokenKind } from "./token-kind.js";

describe("LineIndex (@oide/java-engine/contracts)", () => {
  it("maps LF, CRLF, and CR offsets in O(log N) accurately", () => {
    const src = "ab\ncd\r\nef\rgh";
    const idx = buildLineIndex(src);
    expect(idx.lineCount).toBe(4);
    expect(idx.offsetToLineCol(0)).toEqual({ line: 1, column: 1 });
    expect(idx.offsetToLineCol(2)).toEqual({ line: 1, column: 3 });
    expect(idx.offsetToLineCol(3)).toEqual({ line: 2, column: 1 });
    expect(idx.offsetToLineCol(7)).toEqual({ line: 3, column: 1 });
    expect(idx.offsetToLineCol(10)).toEqual({ line: 4, column: 1 });
    expect(idx.offsetToLineCol(12)).toEqual({ line: 4, column: 3 });
    expect(idx.spanToLineColSpan({ from: 3, to: 9 })).toEqual({
      start: { line: 2, column: 1 },
      end: { line: 3, column: 3 },
    });
  });
});

describe("Java 21 Zero-Alloc Lexer", () => {
  it("lexes numeric literals (decimal, hex, binary, octal, underscores, floats, doubles)", () => {
    const src =
      "0 42 1_000_000 1_000L 0xFF_00 0x1.fp3 0b1010_0101 0b11L 0755 3.14 3.14f .5 1e-3d 1.";
    const res = lexJava(src);
    expect(res.diagnostics).toHaveLength(0);
    expect(reconstructSource(res.tokens)).toBe(src);

    const kinds = res.tokens.filter((t) => t.kind !== TokenKind.Eof).map((t) => t.kind);
    expect(kinds).toEqual([
      TokenKind.IntLiteral,
      TokenKind.IntLiteral,
      TokenKind.IntLiteral,
      TokenKind.LongLiteral,
      TokenKind.IntLiteral,
      TokenKind.DoubleLiteral,
      TokenKind.IntLiteral,
      TokenKind.LongLiteral,
      TokenKind.IntLiteral,
      TokenKind.DoubleLiteral,
      TokenKind.FloatLiteral,
      TokenKind.DoubleLiteral,
      TokenKind.DoubleLiteral,
      TokenKind.DoubleLiteral,
    ]);
  });

  it("lexes strings, char literals, escapes, and Java 15+ text blocks losslessly", () => {
    const src = [
      'String s = "Hallo \\"Welt\\"\\n";',
      "char c = '\\n';",
      'String json = """',
      '    {"name": "Ada", "escaped": "\\"ok\\""}',
      '    """;',
    ].join("\n");

    const res = lexJava(src);
    expect(res.diagnostics).toHaveLength(0);
    expect(reconstructSource(res.tokens)).toBe(src);
    expect(res.tokens.some((t) => t.kind === TokenKind.StringLiteral)).toBe(true);
    expect(res.tokens.some((t) => t.kind === TokenKind.CharLiteral)).toBe(true);
    expect(res.tokens.some((t) => t.kind === TokenKind.TextBlockLiteral)).toBe(true);
  });

  it.each([
    [String.raw`char c = 'ab';`, 1, "Zwischen einfachen Anführungszeichen darf nur ein Zeichen stehen."],
    [String.raw`char c = '';`, 1, "Zwischen den einfachen Anführungszeichen steht kein Zeichen."],
    [String.raw`char c = '😀';`, 1, "Das Zeichen `😀` passt nicht in einen `char`."],
    [String.raw`char c = '\u0027';`, 1, "Der Text endet schon vor dem letzten Anführungszeichen."],
    [String.raw`String s = "C:\Programme";`, 1, "`\\P` hat in Java keine Bedeutung."],
    [String.raw`String s = "\u00";`, 1, "Hinter `\\u` fehlen Ziffern."],
    ['String s = """\n  a\n  \\q\n  """;', 3, "`\\q` hat in Java keine Bedeutung."],
  ])("explains what is wrong with the literal in %s", (source, line, headline) => {
    const { diagnostics } = lexJava(source);
    expect(diagnostics.map((d) => [d.code, d.lineCol.start.line, d.headline])).toEqual([["J105", line, headline]]);
  });

  it("emits contextual keywords as Identifier tokens", () => {
    const src = "var yield record sealed permits when";
    const res = lexJava(src);
    expect(res.diagnostics).toHaveLength(0);
    expect(reconstructSource(res.tokens)).toBe(src);
    const nonEof = res.tokens.filter((t) => t.kind !== TokenKind.Eof);
    expect(nonEof).toHaveLength(6);
    for (const tok of nonEof) {
      expect(tok.kind).toBe(TokenKind.Identifier);
    }
  });

  it("distinguishes line comments, block comments, and Javadoc comments losslessly", () => {
    const src = "/** Javadoc */\n/* block */ /**/\n// line\nclass A {}\n";
    const res = lexJava(src);
    expect(res.diagnostics).toHaveLength(0);
    expect(reconstructSource(res.tokens)).toBe(src);

    const triviaKinds = res.tokens.flatMap((t) => [
      ...t.leadingTrivia.map((p) => p.kind),
      ...t.trailingTrivia.map((p) => p.kind),
    ]);
    expect(triviaKinds).toContain(TokenKind.JavadocComment);
    expect(triviaKinds).toContain(TokenKind.BlockComment);
    expect(triviaKinds).toContain(TokenKind.LineComment);
  });

  it("emits German J019 diagnostic with QuickFix for iPad typographic smart quotes", () => {
    const src = 'String s = „Hallo“; char c = ‚a‘;';
    const res = lexJava(src, { uri: "ws:///Main.java" });
    expect(reconstructSource(res.tokens)).toBe(src);

    const j019 = res.diagnostics.filter((d) => d.code === "J019");
    expect(j019).toHaveLength(4);
    expect(j019[0]!.category).toBe("SYNTAX");
    expect(j019[0]!.phase).toBe("lex");
    expect(j019[0]!.headline).toContain("Typografisches Anführungszeichen");
    expect(j019[0]!.quickFixes).toHaveLength(1);
    expect(j019[0]!.quickFixes[0]!.edits[0]!.newText).toBe('"');
    expect(j019[2]!.quickFixes[0]!.edits[0]!.newText).toBe("'");
  });

  it.each([String.raw`""\n"`, String.raw`""\""`, String.raw`"\"""`, String.raw`""\t""\"`])(
    "accepts the escape between the quotation marks %s in a text block",
    (text) => {
      expect(lexJava(`String s = """\n    ${text}\n    """;`).diagnostics).toEqual([]);
    },
  );

  it("extracts all 4 comment directives accurately", () => {
    const src = [
      "//   NICHT   ZEIGEN  ",
      "// @locked-start",
      "public class Aufgabe {",
      "// @locked-end",
      "    // @region lösung",
      "    int x = 1;",
      "    // @endregion",
      "    // @hidden-test",
      "    void check() {}",
      "}",
    ].join("\n");

    const res = lexJava(src);
    expect(res.diagnostics).toHaveLength(0);
    expect(reconstructSource(res.tokens)).toBe(src);
    expect(res.directives.optOutBeamer).toBe(true);
    expect(res.directives.lockedRanges).toHaveLength(1);
    expect(src.slice(res.directives.lockedRanges[0]!.from, res.directives.lockedRanges[0]!.to)).toContain(
      "public class Aufgabe {",
    );
    expect(res.directives.hiddenTestSpans).toHaveLength(1);
    expect(res.directives.regions).toHaveLength(1);
    expect(res.directives.regions[0]!.name).toBe("lösung");

    // Verify GreenFlags.HasDirective is propagated to directive trivia
    const hasDirectiveFlag = res.tokens.some((t) => (t.flags & GreenFlags.HasDirective) !== 0);
    expect(hasDirectiveFlag).toBe(true);
  });

  it("normalizes @editable-start / @editable-end into complement lockedRanges", () => {
    const src = [
      "public class T {",
      "  // @oide:editable-start",
      "  int answer = 42;",
      "  // @oide:editable-end",
      "}",
    ].join("\n");

    const res = lexJava(src);
    expect(res.diagnostics).toHaveLength(0);
    expect(res.directives.lockedRanges).toHaveLength(2);
    const [before, after] = res.directives.lockedRanges;
    expect(src.slice(before!.from, before!.to)).toContain("public class T {");
    expect(src.slice(after!.from, after!.to)).toContain("}");
    // The editable middle is NOT in lockedRanges
    const editableText = src.slice(before!.to, after!.from);
    expect(editableText).toContain("int answer = 42;");
  });
});

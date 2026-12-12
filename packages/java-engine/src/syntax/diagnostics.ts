/**
 * German 4-layer didactic syntax diagnostic builders (`J001`, `J002`, `J019`, `J100`–`J199`).
 *
 * All identifiers and comments are in English; student-facing diagnostic strings
 * (`headline`, `message`, `explanationMarkdown`, QuickFix titles) are in German.
 */

import {
  computeDiagnosticId,
  type Diagnostic,
  type DiagnosticCode,
  type DiagnosticPhase,
  type FileUri,
  type LineIndex,
  type QuickFix,
  type TextSpan,
} from "../contracts/index.js";

export interface SyntaxDiagnosticInput {
  readonly code: DiagnosticCode;
  readonly phase: DiagnosticPhase;
  readonly uri: FileUri;
  readonly span: TextSpan;
  readonly lineIndex: LineIndex;
  readonly headline: string;
  readonly message: string;
  readonly explanationMarkdown?: string;
  readonly jlsRef?: string;
  readonly quickFixes?: readonly QuickFix[];
  readonly nodeId?: number;
}

export function createSyntaxDiagnostic(input: SyntaxDiagnosticInput): Diagnostic {
  const base: Diagnostic = {
    id: computeDiagnosticId(input.code, input.uri, input.span),
    code: input.code,
    category: "SYNTAX",
    severity: "error",
    phase: input.phase,
    uri: input.uri,
    span: input.span,
    lineCol: input.lineIndex.spanToLineColSpan(input.span),
    headline: input.headline,
    message: input.message,
    relatedInfo: [],
    quickFixes: input.quickFixes ?? [],
    examVisible: true,
    reportable: false,
    ...(input.explanationMarkdown !== undefined
      ? { explanationMarkdown: input.explanationMarkdown }
      : {}),
    ...(input.jlsRef !== undefined ? { jlsRef: input.jlsRef } : {}),
    ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}),
  };
  return base;
}

/** `J001`: Missing semicolon at end of statement or declaration. */
export function diagMissingSemicolon(
  uri: FileUri,
  insertOffset: number,
  lineIndex: LineIndex,
): Diagnostic {
  const span: TextSpan = { from: insertOffset, to: insertOffset };
  const quickFix: QuickFix = {
    id: `fix_j001_${insertOffset}`,
    title: "Fehlendes Semikolon `;` einfügen",
    kind: "quickfix",
    isPreferred: true,
    examAllowed: true,
    edits: [{ uri, span, newText: ";" }],
    cursorAfterOffset: insertOffset + 1,
  };
  return createSyntaxDiagnostic({
    code: "J001",
    phase: "parse",
    uri,
    span,
    lineIndex,
    headline: "Hier fehlt ein Semikolon `;`.",
    message:
      "Jede Anweisung und Deklaration in Java muss mit einem Semikolon `;` abgeschlossen werden.",
    explanationMarkdown:
      "In Java trennt das Semikolon `;` einzelne Anweisungen voneinander. Kontrolliere das Ende der aktuellen oder vorherigen Zeile.",
    jlsRef: "JLS §14.5",
    quickFixes: [quickFix],
  });
}

/** `J002`: Missing or unmatched delimiter (`{`, `}`, `(`, `)`, `[`, `]`). */
export function diagUnmatchedDelimiter(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  expectedDelimiter: string,
  foundText?: string,
): Diagnostic {
  const foundSuffix = foundText ? ` stattdessen wurde \`${foundText}\` gefunden` : "";
  const quickFixes: QuickFix[] =
    expectedDelimiter === "}" || expectedDelimiter === ")" || expectedDelimiter === "]"
      ? [
          {
            id: `fix_j002_${span.from}_${expectedDelimiter}`,
            title: `Fehlendes \`${expectedDelimiter}\` einfügen`,
            kind: "quickfix",
            isPreferred: true,
            examAllowed: true,
            edits: [{ uri, span: { from: span.from, to: span.from }, newText: expectedDelimiter }],
            cursorAfterOffset: span.from + expectedDelimiter.length,
          },
        ]
      : [];

  return createSyntaxDiagnostic({
    code: "J002",
    phase: "parse",
    uri,
    span,
    lineIndex,
    headline: `Erwartetes Zeichen \`${expectedDelimiter}\` fehlt.`,
    message: `Hier wird ein schließendes oder passendes \`${expectedDelimiter}\` erwartet${foundSuffix}.`,
    explanationMarkdown:
      "Öffnende und schließende Klammern (`()`, `{}`, `[]`) müssen in Java immer paarweise und korrekt verschachtelt auftreten.",
    jlsRef: "JLS §3.11",
    quickFixes,
  });
}

/** `J019`: iPad / Word typographic smart quotes detected. */
export function diagSmartQuote(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  offendingChar: string,
  replacement: '"' | "'",
): Diagnostic {
  const label = replacement === '"' ? 'gerade doppelte Anführungszeichen `"`' : "gerade einfache Anführungszeichen `'`";
  const quickFix: QuickFix = {
    id: `fix_j019_${span.from}`,
    title: `Typografisches Zeichen \`${offendingChar}\` durch \`${replacement}\` ersetzen`,
    kind: "quickfix",
    isPreferred: true,
    examAllowed: true,
    edits: [{ uri, span, newText: replacement }],
    cursorAfterOffset: span.from + 1,
  };
  return createSyntaxDiagnostic({
    code: "J019",
    phase: "lex",
    uri,
    span,
    lineIndex,
    headline: `Typografisches Anführungszeichen \`${offendingChar}\` erkannt.`,
    message: `Java versteht nur ${label} statt \`${offendingChar}\` (häufig auf dem iPad durch „Intelligente Interpunktion“).`,
    explanationMarkdown:
      "Auf Tablets und in Textverarbeitungen werden Anführungszeichen oft automatisch in typografische Varianten („“” oder ‚‘’) umgewandelt. Java benötigt die geraden ASCII-Zeichen `\"` bzw. `'`.",
    jlsRef: "JLS §3.10.5",
    quickFixes: [quickFix],
  });
}

/** `J101`: Unterminated block or Javadoc comment. */
export function diagUnterminatedComment(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
): Diagnostic {
  return createSyntaxDiagnostic({
    code: "J101",
    phase: "lex",
    uri,
    span,
    lineIndex,
    headline: "Mehrzeiliger Kommentar wurde nicht geschlossen.",
    message: "Füge `*/` am Ende des Kommentars hinzu, damit der nachfolgende Code wieder erkannt wird.",
    jlsRef: "JLS §3.7",
  });
}

/** `J102`: Unterminated string literal or text block. */
export function diagUnterminatedString(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  isTextBlock: boolean,
): Diagnostic {
  const delim = isTextBlock ? '"""' : '"';
  return createSyntaxDiagnostic({
    code: "J102",
    phase: "lex",
    uri,
    span,
    lineIndex,
    headline: isTextBlock
      ? 'Textblock `"""` wurde nicht geschlossen.'
      : 'Zeichenkette `"` wurde nicht geschlossen.',
    message: `Schließe das String-Literal mit \`${delim}\` ab.`,
    jlsRef: isTextBlock ? "JLS §3.10.6" : "JLS §3.10.5",
  });
}

/** `J103`: Unterminated character literal. */
export function diagUnterminatedChar(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
): Diagnostic {
  return createSyntaxDiagnostic({
    code: "J103",
    phase: "lex",
    uri,
    span,
    lineIndex,
    headline: "Zeichenliteral `'` wurde nicht geschlossen.",
    message: "Ein `char`-Literal muss genau ein Zeichen enthalten und mit `'` enden.",
    jlsRef: "JLS §3.10.4",
  });
}

/** `J104`: Unexpected / invalid character in source. */
export function diagUnexpectedChar(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  ch: string,
): Diagnostic {
  return createSyntaxDiagnostic({
    code: "J104",
    phase: "lex",
    uri,
    span,
    lineIndex,
    headline: `Ungültiges Zeichen \`${ch}\` im Quelltext.`,
    message: `Das Zeichen \`${ch}\` ist an dieser Stelle in Java nicht erlaubt und wurde übersprungen.`,
    jlsRef: "JLS §3.1",
  });
}

/** `J110`: General unexpected token / syntax error in parser. */
export function diagExpectedSyntax(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  expectedDescription: string,
  foundText?: string,
): Diagnostic {
  const foundClause = foundText ? `, gefunden wurde jedoch \`${foundText}\`` : "";
  return createSyntaxDiagnostic({
    code: "J110",
    phase: "parse",
    uri,
    span,
    lineIndex,
    headline: `Syntaxfehler: ${expectedDescription} erwartet.`,
    message: `An dieser Stelle wird ${expectedDescription} erwartet${foundClause}.`,
  });
}

/** `J120`: Maximum nesting depth exceeded (`MAX_NESTING = 128`). */
export function diagMaxNestingExceeded(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  maxNesting: number,
): Diagnostic {
  return createSyntaxDiagnostic({
    code: "J120",
    phase: "parse",
    uri,
    span,
    lineIndex,
    headline: "Maximale Verschachtelungstiefe überschritten.",
    message: `Der Code ist tiefer als ${maxNesting} Ebenen verschachtelt. Prüfe auf fehlende schließende Klammern oder zerlege den Ausdruck in kleinere Schritte.`,
  });
}

/** `J121`: Parser step budget exceeded (safety guard against pathological input). */
export function diagParserStepLimit(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
): Diagnostic {
  return createSyntaxDiagnostic({
    code: "J121",
    phase: "parse",
    uri,
    span,
    lineIndex,
    headline: "Syntaxanalyse wegen zu vieler Fehler abgebrochen.",
    message:
      "Behebe zuerst die früheren Syntaxfehler in dieser Datei, damit der Rest des Programms vollständig geprüft werden kann.",
  });
}

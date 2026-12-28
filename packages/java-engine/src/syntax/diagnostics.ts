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
import type { LiteralProblem } from "./literals.js";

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

/** Where and with which whitespace a missing delimiter is inserted by the `J002` quick fix. */
export interface DelimiterInsertion {
  readonly offset: number;
  readonly text: string;
}

/** `J002`: Missing or unmatched delimiter (`{`, `}`, `(`, `)`, `[`, `]`). */
export function diagUnmatchedDelimiter(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  expectedDelimiter: string,
  foundText?: string,
  insertion?: DelimiterInsertion,
): Diagnostic {
  const foundSuffix = foundText ? `, stattdessen wurde \`${foundText}\` gefunden` : "";
  const quickFixes: QuickFix[] =
    insertion !== undefined
      ? [
          {
            id: `fix_j002_${insertion.offset}_${expectedDelimiter}`,
            title: `Fehlendes \`${expectedDelimiter}\` einfügen`,
            kind: "quickfix",
            isPreferred: true,
            examAllowed: true,
            edits: [
              {
                uri,
                span: { from: insertion.offset, to: insertion.offset },
                newText: insertion.text,
              },
            ],
            cursorAfterOffset: insertion.offset + insertion.text.length,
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
    message: `Hier wird ein \`${expectedDelimiter}\` erwartet${foundSuffix}.`,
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

/** `J105`: Number, character, string literal or text block that cannot be used like this. */
export function diagInvalidLiteral(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  { kind, text }: LiteralProblem,
): Diagnostic {
  const [headline, message] = {
    escape: [
      `\`${text}\` hat in Java keine Bedeutung.`,
      "Hinter `\\` darf nur ein bestimmtes Zeichen stehen, zum Beispiel `\\n` für eine neue Zeile. Für das Zeichen `\\` selbst schreibe `\\\\`.",
    ],
    unicodeEscape: [
      "Hinter `\\u` fehlen Ziffern.",
      "Schreibe genau vier Ziffern von 0 bis F, zum Beispiel `\\u00e4`. Für das Zeichen `\\` selbst schreibe `\\\\`.",
    ],
    endsEarly: [
      "Der Text endet schon vor dem letzten Anführungszeichen.",
      "Java ersetzt `\\u…` vor allem anderen. Schreibe `\\n` für eine neue Zeile und `\\\"` oder `\\'` für ein Anführungszeichen.",
    ],
    noCharacter: [
      "Zwischen den einfachen Anführungszeichen steht kein Zeichen.",
      "Schreibe genau ein Zeichen hinein, zum Beispiel `'a'` oder `' '`. Ein leerer Text ist `\"\"`.",
    ],
    manyCharacters: [
      "Zwischen einfachen Anführungszeichen darf nur ein Zeichen stehen.",
      "Für einen Text brauchst du doppelte Anführungszeichen, zum Beispiel `\"Hallo\"`.",
    ],
    largeCharacter: [
      `Das Zeichen \`${text}\` passt nicht in einen \`char\`.`,
      `Schreibe es als Text in doppelte Anführungszeichen: \`"${text}"\`.`,
    ],
    largeInt: [
      `Die Zahl \`${text}\` ist zu groß für \`int\`.`,
      `\`int\` geht bis 2147483647. Mit einem \`L\` am Ende ist es eine Zahl vom Typ \`long\`: \`${text}L\`.`,
    ],
    largeLong: [`Die Zahl \`${text}\` ist zu groß für \`long\`.`, "`long` geht bis 9223372036854775807."],
    doubleRange: [
      `Die Zahl \`${text}\` passt nicht in \`double\`.`,
      "Der Betrag muss zwischen etwa 4.9e-324 und 1.8e308 liegen.",
    ],
    octalDigit: [
      `\`${text}\` ist keine gültige Zahl.`,
      "Eine 0 am Anfang bedeutet in Java Achtersystem, dort gibt es nur die Ziffern 0 bis 7. Lass die 0 weg.",
    ],
    digits: [
      `\`${text}\` ist keine gültige Zahl.`,
      "Es fehlen Ziffern, oder ein `_` steht am Rand. Erlaubt ist es nur zwischen zwei Ziffern.",
    ],
    hexDouble: [
      `Die Werkstatt unterstützt die Schreibweise \`${text}\` nicht.`,
      "Schreibe die Kommazahl im Zehnersystem, zum Beispiel `8.0`.",
    ],
  }[kind] as [string, string];
  return createSyntaxDiagnostic({
    code: "J105",
    phase: "lex",
    uri,
    span,
    lineIndex,
    headline,
    message,
    jlsRef: "JLS §3.10",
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
    headline: `Syntaxfehler: Java erwartet hier ${expectedDescription}.`,
    message: `An dieser Stelle erwartet Java ${expectedDescription}${foundClause}.`,
  });
}

/** `J110`: An expression like `x + 1;` or `x;` stands where a statement is required. */
export function diagNotAStatement(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
): Diagnostic {
  return createSyntaxDiagnostic({
    code: "J110",
    phase: "parse",
    uri,
    span,
    lineIndex,
    headline: "Das ist keine Anweisung.",
    message:
      "Hier steht nur ein Ausdruck, mit dessen Wert nichts passiert. Eine Anweisung ist zum Beispiel eine Zuweisung `x = 1;`, ein Methodenaufruf `zeige();` oder `x++;`.",
    jlsRef: "JLS §14.8",
  });
}

/** `J110`: `else (condition) { ... }` without `if`. */
export function diagElseCondition(
  uri: FileUri,
  elseSpan: TextSpan,
  condition: TextSpan,
  lineIndex: LineIndex,
  isParenthesized: boolean,
): Diagnostic {
  return createSyntaxDiagnostic({
    code: "J110",
    phase: "parse",
    uri,
    span: { from: elseSpan.from, to: condition.to },
    lineIndex,
    headline: "Nach `else` fehlt `if` vor der Bedingung.",
    message:
      "`else` allein hat keine Bedingung, es gilt für alle übrigen Fälle. Schreibe `else if (Bedingung)`, wenn du eine weitere Bedingung prüfen möchtest.",
    jlsRef: "JLS §14.9",
    quickFixes: [
      {
        id: `fix_j110_else_if_${elseSpan.to}`,
        title: "Zu `else if` ergänzen",
        kind: "quickfix",
        isPreferred: true,
        examAllowed: true,
        edits: [
          {
            uri,
            span: { from: elseSpan.to, to: elseSpan.to },
            // `else!b`: two edits at the same offset would have no defined order
            newText: !isParenthesized && elseSpan.to === condition.from ? " if (" : " if",
          },
          ...(isParenthesized || elseSpan.to === condition.from
            ? []
            : [{ uri, span: { from: condition.from, to: condition.from }, newText: "(" }]),
          ...(isParenthesized
            ? []
            : [{ uri, span: { from: condition.to, to: condition.to }, newText: ")" }]),
        ],
        cursorAfterOffset: elseSpan.to + 3,
      },
    ],
  });
}

/** `J110`: A method or a `public`/`private`/`static` declaration inside a method body. */
export function diagMisplacedMember(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
): Diagnostic {
  return createSyntaxDiagnostic({
    code: "J110",
    phase: "parse",
    uri,
    span,
    lineIndex,
    headline: "Diese Deklaration darf nicht innerhalb einer Methode stehen.",
    message:
      "Methoden und alles mit `public`, `private` oder `static` gehören direkt in die Klasse. Prüfe, ob die Methode davor mit `}` geschlossen ist.",
    jlsRef: "JLS §14.4",
  });
}

/** `J110`: A closing `)` or `]` without a matching opening bracket. */
export function diagSurplusBracket(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  bracket: string,
): Diagnostic {
  return createSyntaxDiagnostic({
    code: "J110",
    phase: "parse",
    uri,
    span,
    lineIndex,
    headline: `Zu dieser Klammer \`${bracket}\` gibt es keine öffnende Klammer.`,
    message: `Entferne \`${bracket}\` oder ergänze davor die passende öffnende Klammer.`,
    jlsRef: "JLS §3.11",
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

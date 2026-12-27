/**
 * German 4-layer didactic semantic diagnostics for `@oide/java-engine/semantics`.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types,
 * zero `node:*` imports.
 */

import {
  computeDiagnosticId,
  type Diagnostic,
  type DiagnosticCategory,
  type DiagnosticCode,
  type DiagnosticPhase,
  type DiagnosticRelatedInfo,
  type DiagnosticSeverity,
  type FileUri,
  type LineIndex,
  type TextSpan,
} from "../contracts/index.js";

export interface SemanticDiagnosticInput {
  readonly code: DiagnosticCode;
  readonly category: DiagnosticCategory;
  readonly severity?: DiagnosticSeverity;
  readonly phase?: DiagnosticPhase;
  readonly uri: FileUri;
  readonly span: TextSpan;
  readonly lineIndex: LineIndex;
  readonly nodeId?: number | undefined;
  readonly headline: string;
  readonly message: string;
  readonly explanationMarkdown?: string;
  readonly jlsRef?: string;
  readonly relatedInfo?: readonly DiagnosticRelatedInfo[];
  readonly examVisible?: boolean;
}

export function createSemanticDiagnostic(input: SemanticDiagnosticInput): Diagnostic {
  const id = computeDiagnosticId(input.code, input.uri, input.span);
  const lineCol = input.lineIndex.spanToLineColSpan(input.span);
  return {
    id,
    code: input.code,
    category: input.category,
    severity: input.severity ?? "error",
    phase: input.phase ?? "semantic",
    uri: input.uri,
    span: input.span,
    lineCol,
    ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}),
    headline: input.headline,
    message: input.message,
    ...(input.explanationMarkdown !== undefined
      ? { explanationMarkdown: input.explanationMarkdown }
      : {}),
    ...(input.jlsRef !== undefined ? { jlsRef: input.jlsRef } : {}),
    relatedInfo: input.relatedInfo ?? [],
    quickFixes: [],
    examVisible: input.examVisible ?? true,
    reportable: true,
  };
}

export function diagTypeMismatch(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  expected: string,
  actual: string,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J201",
    category: "TYPE_MISMATCH",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `Typfehler: '${actual}' passt nicht zu erwartetem Typ '${expected}'.`,
    message: `Hier wird ein Wert vom Typ '${expected}' erwartet, aber der Ausdruck hat den Typ '${actual}'.`,
    explanationMarkdown:
      "Java ist statisch typisiert: Werte müssen zum erwarteten Typ passen oder explizit umgewandelt (gecastet) werden.",
    jlsRef: "JLS §5.2",
  });
}

export function diagWrongValueCount(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  name: string,
  isOptional: boolean,
  count: number,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J201",
    category: "TYPE_MISMATCH",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `'${name}' nimmt ${isOptional ? "höchstens" : "genau"} einen Wert, hier ${count === 0 ? "steht keiner" : `stehen ${count}`}.`,
    message:
      count === 0
        ? "Schreibe in die Klammern den Wert, der verwendet werden soll."
        : `Verbinde mehrere Werte mit + zu einem Text, zum Beispiel ${name}("x = " + x).`,
    jlsRef: "JLS §15.12.2",
  });
}

export function diagUnresolvedSymbol(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  kindLabel: string,
  name: string,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J202",
    category: "UNRESOLVED_SYMBOL",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `Unbekanntes Symbol: ${kindLabel} '${name}' wurde nicht gefunden.`,
    message: `${kindLabel} '${name}' ist in diesem Gültigkeitsbereich nicht deklariert. Prüfe Schreibweise und Deklaration.`,
    explanationMarkdown:
      "Jede Variable, Methode und Klasse muss vor der Verwendung deklariert oder importiert sein.",
    jlsRef: "JLS §6.5",
  });
}

/** A method or class that Java has but the workshop does not; the learner did not misspell it. */
function diagUnsupportedJavaApi(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  headline: string,
  message: string,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J205",
    category: "UNSUPPORTED_FEATURE",
    uri,
    span,
    lineIndex,
    nodeId,
    headline,
    message,
    explanationMarkdown:
      "Die Werkstatt führt Java im Browser aus und enthält nur einen Teil der Java-Bibliothek. Der Name ist richtig geschrieben, die Funktion fehlt hier aber.",
  });
}

export function diagUnsupportedJavaMethod(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  name: string,
  nodeId?: number,
): Diagnostic {
  return diagUnsupportedJavaApi(
    uri,
    span,
    lineIndex,
    `Die Werkstatt unterstützt die Java-Methode '${name}' nicht.`,
    `In Java gibt es '${name}', in der Werkstatt aber nicht. Löse die Stelle mit anderen Methoden. Welche es gibt, zeigt der Editor nach dem Punkt.`,
    nodeId,
  );
}

export function diagRenamedNrwMethod(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  className: string,
  javaName: string,
  nrwName: string,
  nodeId?: number,
): Diagnostic {
  return diagUnsupportedJavaApi(
    uri,
    span,
    lineIndex,
    `Die Klasse '${className}' der Werkstatt hat keine Methode '${javaName}'. Sie heißt hier '${nrwName}'.`,
    `'${className}' ist hier die Klasse aus dem NRW-Abitur, nicht die gleichnamige aus Java. Welche Methoden sie hat, zeigt der Editor nach dem Punkt.`,
    nodeId,
  );
}

/** `advice`: how to write the argument as a text instead. */
export function diagCharInsteadOfString(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  methodName: string,
  advice: string,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J201",
    category: "TYPE_MISMATCH",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `'${methodName}' braucht hier einen Text, kein einzelnes Zeichen.`,
    message: `Einfache Anführungszeichen stehen für ein Zeichen (char), doppelte für einen Text (String). ${advice}`,
    explanationMarkdown:
      "Ein Zeichen (`char`) und ein Text (`String`) sind in Java verschiedene Typen, auch wenn der Text nur aus einem Zeichen besteht.",
    jlsRef: "JLS §5.3",
  });
}

export function diagUnsupportedJavaOverload(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  name: string,
  argTypes: string,
  nodeId?: number,
): Diagnostic {
  return diagUnsupportedJavaApi(
    uri,
    span,
    lineIndex,
    `Die Werkstatt unterstützt '${name}' nicht mit diesen Angaben (${argTypes}).`,
    `Die Werkstatt kennt '${name}', aber nicht mit den Angaben (${argTypes}). Welche Angaben möglich sind, zeigt der Editor nach der öffnenden Klammer.`,
    nodeId,
  );
}

export function diagStaticMethodOnObject(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  className: string,
  methodName: string,
  nodeId?: number,
): Diagnostic {
  return diagUnsupportedJavaApi(
    uri,
    span,
    lineIndex,
    `Rufe '${methodName}' hier über die Klasse auf: ${className}.${methodName}(...)`,
    `'${methodName}' ist eine Methode der Klasse '${className}'. Java erlaubt den Aufruf auch über ein Objekt, die Werkstatt nur über den Klassennamen.`,
    nodeId,
  );
}

/** `primitive`: simple type to use instead when `name` is a wrapper class. */
export function diagUnsupportedJavaClass(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  name: string,
  primitive: string | null,
  nodeId?: number,
): Diagnostic {
  return primitive !== null
    ? diagUnsupportedJavaApi(
        uri,
        span,
        lineIndex,
        `Die Werkstatt unterstützt '${name}' nicht als Typ.`,
        `Verwende für Variablen und Parameter den einfachen Typ '${primitive}'. In Listen kannst du die Werte als String speichern.`,
        nodeId,
      )
    : diagUnsupportedJavaApi(
        uri,
        span,
        lineIndex,
        `Die Werkstatt unterstützt die Java-Klasse '${name}' nicht.`,
        `In Java gibt es die Klasse '${name}', in der Werkstatt aber nicht. Löse die Stelle ohne sie oder schreibe eine eigene Klasse.`,
        nodeId,
      );
}

export function diagDuplicateDeclaration(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  kindLabel: string,
  name: string,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J203",
    category: "DUPLICATE_DECLARATION",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `Doppelte Deklaration: ${kindLabel} '${name}' existiert bereits.`,
    message: `${kindLabel} '${name}' wurde in diesem Gültigkeitsbereich bereits deklariert. Wähle einen eindeutigen Namen oder eine andere Parameterliste.`,
    jlsRef: "JLS §6.4",
  });
}

export function diagOverloadAmbiguous(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  name: string,
  argTypes: string,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J204",
    category: "OVERLOAD_AMBIGUOUS",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `Mehrdeutiger Methodenaufruf: '${name}(${argTypes})'.`,
    message: `Mehrere überladene Varianten von '${name}' passen gleich gut auf die Argumente (${argTypes}).${
      /\bnull\b/.test(argTypes)
        ? " Ein einfaches null passt zu mehreren Typen. Schreibe den gemeinten Typ davor, zum Beispiel (String) null."
        : ""
    }`,
    jlsRef: "JLS §15.12.2",
  });
}

export function diagCyclicInheritance(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  className: string,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J210",
    category: "OVERRIDE_CONTRACT",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `Zyklische Vererbung bei Klasse '${className}'.`,
    message: `Die Klasse '${className}' erbt direkt oder indirekt von sich selbst. Vererbungsbeziehungen müssen einen azyklischen Baum bilden.`,
    explanationMarkdown:
      "In Java darf keine Vererbungsschleife (`A extends B`, `B extends A`) entstehen.",
    jlsRef: "JLS §8.1.4",
  });
}

export function diagCannotExtendFinal(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  className: string,
  superClassName: string,
  superKind: "record" | "enum" | "final",
  nodeId?: number,
): Diagnostic {
  const kindDesc =
    superKind === "record"
      ? `Der Record '${superClassName}' ist implizit final`
      : superKind === "enum"
        ? `Das Enum '${superClassName}' ist implizit final`
        : `Die Klasse '${superClassName}' ist als final deklariert`;
  return createSemanticDiagnostic({
    code: "J211",
    category: "OVERRIDE_CONTRACT",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `Klasse '${className}' kann nicht von '${superClassName}' erben.`,
    message: `${kindDesc} und darf nicht durch '${className}' erweitert werden.`,
    explanationMarkdown:
      superKind === "record"
        ? "Java-Records (`record`) sind immer implizit `final` und können nicht als Oberklasse verwendet werden."
        : superKind === "enum"
          ? "Java-Enums (`enum`) sind implizit `final` und können nicht erweitert werden."
          : "Klassen mit dem Modifizierer `final` dürfen keine Unterklassen haben.",
    jlsRef: superKind === "record" ? "JLS §8.10" : superKind === "enum" ? "JLS §8.9" : "JLS §8.1.1.2",
  });
}

export function diagMissingReturn(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  methodName: string,
  returnType: string,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J401",
    category: "MISSING_RETURN",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `Fehlendes 'return' in Methode '${methodName}'.`,
    message: `Die Methode '${methodName}' muss in jedem Ausführungspfad einen Wert vom Typ '${returnType}' zurückgeben.`,
    explanationMarkdown:
      "Wenn eine Methode einen Rückgabetyp ungleich `void` hat, muss jeder mögliche Pfad durch `if`/`else` oder Schleifen mit einer `return`-Anweisung enden.",
    jlsRef: "JLS §8.4.7",
  });
}

export function diagFinalMutation(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  varName: string,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J402",
    category: "FINAL_MUTATION",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `Konstante '${varName}' (final) darf nicht neu zugewiesen werden.`,
    message: `'${varName}' wurde als 'final' deklariert und kann nach der Initialisierung nicht mehr verändert werden.`,
    explanationMarkdown:
      "Entferne das Schlüsselwort `final`, wenn sich der Wert der Variable ändern soll.",
    jlsRef: "JLS §4.12.4",
  });
}

export function diagBreakContinueOutsideLoop(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  keyword: "break" | "continue",
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J403",
    category: "OTHER",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `'${keyword}' ist außerhalb einer Schleife nicht erlaubt.`,
    message:
      keyword === "break"
        ? "'break' darf nur innerhalb einer Schleife (for/while/do-while) oder eines 'switch'-Blocks verwendet werden."
        : "'continue' darf nur innerhalb einer Schleife (for/while/do-while) verwendet werden.",
    jlsRef: keyword === "break" ? "JLS §14.15" : "JLS §14.16",
  });
}

export function diagStringEqualityWarning(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  operator: "==" | "!=",
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J005",
    category: "DIDACTIC_HINT",
    severity: "warning",
    phase: "didactic",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `Strings mit '.equals(...)' statt '${operator}' vergleichen.`,
    message: `Der Operator '${operator}' vergleicht bei Strings nur die Objektreferenzen, nicht den Textinhalt. Verwende stattdessen 'a.equals(b)'${operator === "!=" ? " bzw. '!a.equals(b)'" : ""}.`,
    explanationMarkdown:
      "Zwei verschiedene `String`-Objekte mit identischem Text liefern bei `==` oft `false`. Mit `.equals(...)` werden die Zeichen verglichen.",
    examVisible: false,
  });
}

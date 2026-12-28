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
import { withQualifiedNames } from "./java-throwables.js";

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
    headline: withQualifiedNames(input.headline),
    message: withQualifiedNames(input.message),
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
  /** The expected type contains the unknown type of an object like a `Box<?>`; what fits it in any case: `null`, or `A` for `? super A`. */
  unknown: { readonly fitting: string | null } | null = null,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J201",
    category: "TYPE_MISMATCH",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `Typfehler: '${actual}' passt nicht zu erwartetem Typ '${expected}'.`,
    message: `Hier wird ein Wert vom Typ '${expected}' erwartet, aber der Ausdruck hat den Typ '${actual}'.${
      unknown !== null ? ` Das '?' steht hier für einen bestimmten Typ, den Java nicht kennt. ${
        unknown.fitting === null ? "Sicher passt dazu nur 'null'." : `Sicher passen dazu nur Werte vom Typ '${unknown.fitting}'.`
      }` :
      withQualifiedNames(expected) === withQualifiedNames(actual) && !expected.includes("?") ? " Beide heißen gleich, sind aber verschieden, zum Beispiel eine eigene Klasse und eine der Bibliothek." : ""
    }`,
    explanationMarkdown:
      "Java ist statisch typisiert: Werte müssen zum erwarteten Typ passen oder explizit umgewandelt (gecastet) werden.",
    jlsRef: "JLS §5.2",
  });
}

/** `static <T extends Comparable<T>> T max(T a, T b)` called with values that have no such type. */
export function diagOutsideOfBound(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  callee: string,
  typeParam: string,
  bound: string,
  args: string,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J201",
    category: "TYPE_MISMATCH",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `'${callee}' lässt sich mit diesen Werten nicht aufrufen: (${args}).`,
    message: `Für '${typeParam}' passen nur Typen, die zu '${typeParam} extends ${bound}' gehören. Hier gibt es keinen, der alle Werte aufnimmt.`,
    jlsRef: "JLS §4.4",
  });
}

export function diagMisplacedVarargs(uri: FileUri, span: TextSpan, lineIndex: LineIndex, nodeId?: number): Diagnostic {
  return createSemanticDiagnostic({
    code: "J201",
    category: "TYPE_MISMATCH",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: "Ein Parameter mit '...' muss der letzte sein.",
    message: "Er nimmt alle Werte auf, die beim Aufruf noch übrig sind. Schreibe ihn ans Ende der runden Klammern.",
    jlsRef: "JLS §8.4.1",
  });
}

/** `for (x : value)` over something that is neither an array nor `Iterable`. */
export function diagNotIterable(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  type: string,
  /** The class of the workshop's library, if it is one. */
  libraryClass: string | null,
  nodeId?: number,
): Diagnostic {
  const loops: Readonly<Record<string, string>> = {
    List: "Gehe die Liste mit toFirst(), hasAccess(), getContent() und next() durch.",
    Queue: "Hole die Elemente mit front() und dequeue() heraus, solange isEmpty() nicht gilt.",
    Stack: "Hole die Elemente mit top() und pop() heraus, solange isEmpty() nicht gilt.",
    HashMap: "Gehe mit keySet() die Schlüssel, mit values() die Werte oder mit entrySet() beides durch.",
    Map: "Gehe mit keySet() die Schlüssel, mit values() die Werte oder mit entrySet() beides durch.",
  };
  return createSemanticDiagnostic({
    code: "J201",
    category: "TYPE_MISMATCH",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `Typfehler: 'for (... : ...)' kann '${type}' nicht durchlaufen.`,
    message:
      (libraryClass !== null ? loops[libraryClass] : undefined) ??
      "Hinter dem Doppelpunkt muss ein Array, eine ArrayList oder ein Objekt einer Klasse stehen, die Iterable implementiert.",
    jlsRef: "JLS §14.14.2",
  });
}

export function diagMisplacedWildcard(uri: FileUri, span: TextSpan, lineIndex: LineIndex, nodeId?: number): Diagnostic {
  return createSemanticDiagnostic({
    code: "J201",
    category: "TYPE_MISMATCH",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: "Typfehler: Hier darf kein '?' in den spitzen Klammern stehen.",
    message: "Das '?' passt nur zum Typ einer Variablen, eines Parameters oder eines Attributs. Schreibe hier den genauen Typ hin.",
    jlsRef: "JLS §4.5.1",
  });
}

/** `<T extends int[]>` */
export function diagNoClassAsBound(uri: FileUri, span: TextSpan, lineIndex: LineIndex, type: string, nodeId?: number): Diagnostic {
  return createSemanticDiagnostic({
    code: "J201",
    category: "TYPE_MISMATCH",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `Typfehler: Hinter 'extends' muss in spitzen Klammern eine Klasse oder ein Interface stehen, nicht '${type}'.`,
    message: "Schreibe eine Klasse hin oder lass 'extends' weg.",
    jlsRef: "JLS §4.4",
  });
}

export function diagPrimitiveTypeArgument(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  primitive: string,
  wrapper: string,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J201",
    category: "TYPE_MISMATCH",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `Typfehler: In spitzen Klammern muss '${wrapper}' statt '${primitive}' stehen.`,
    message: `Listen und andere generische Klassen speichern nur Objekte. Schreibe '${wrapper}'; Werte vom Typ '${primitive}' wandelt Java dann von selbst um.`,
    jlsRef: "JLS §4.5.1",
  });
}

export function diagTypeArgumentCount(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  className: string,
  expected: number,
  actual: number,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J201",
    category: "TYPE_MISMATCH",
    uri,
    span,
    lineIndex,
    nodeId,
    headline:
      expected === 0
        ? `'${className}' hat keine Typen in spitzen Klammern.`
        : `'${className}' braucht ${expected === 1 ? "einen Typ" : `${expected} Typen`} in spitzen Klammern, hier ${actual === 0 ? "steht keiner" : actual === 1 ? "steht einer" : `stehen ${actual}`}.`,
    message: expected === 0 ? `Lass <...> hinter '${className}' weg.` : `Passe die Angabe hinter '${className}' an.`,
    jlsRef: "JLS §4.5",
  });
}

/** `new T()`, `new Number()` and the like. */
export function diagNotCreatable(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  name: string,
  isTypeParam: boolean,
  nodeId?: number,
): Diagnostic {
  const isAbstract = name === "Number";
  return createSemanticDiagnostic({
    code: isTypeParam || isAbstract ? "J201" : "J205",
    category: isTypeParam || isAbstract ? "TYPE_MISMATCH" : "UNSUPPORTED_FEATURE",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `Mit 'new ${name}(...)' lässt sich hier kein Objekt erzeugen.`,
    message: isTypeParam
      ? `'${name}' steht für einen Typ, den Java erst beim Aufruf kennt. Übergib ein fertiges Objekt als Parameter.`
      : isAbstract
        ? "'Number' ist abstrakt. Verwende zum Beispiel 'Integer' oder 'Double'."
        : `Weise den Wert direkt zu oder schreibe ${name}.valueOf(...).`,
  });
}

/** `new T[10]` and `new ArrayList<String>[10]` (JLS §15.10.1). */
export function diagGenericArray(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  type: string,
  erased: string,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J201",
    category: "TYPE_MISMATCH",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `Java kann kein Array mit Elementen vom Typ '${type}' erzeugen.`,
    message: `Erzeuge ein Array vom Typ '${erased}' und wandle es um: (${type}[]) new ${erased}[...].`,
    jlsRef: "JLS §15.10.1",
  });
}

/** The `T` of `class Box<T>` in its `static` code (JLS §8.1.3). */
export function diagTypeParameterInStatic(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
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
    headline: `Der Typparameter '${name}' lässt sich hier nicht verwenden.`,
    message:
      `Erst ein Objekt legt fest, wofür '${name}' steht, und statischer Code gehört zu keinem Objekt. ` +
      "Dazu zählen auch Enums, Records und Interfaces in einer Klasse. " +
      `Verwende einen festen Typ oder gib der Stelle einen eigenen Typparameter, zum Beispiel: static <${name}> void zeige(${name} wert)`,
    jlsRef: "JLS §8.1.3",
  });
}

/** The inner class `Node` of `class Box<T>` in its `static` code, where it would mean `Box<T>.Node`. */
export function diagInnerClassInStatic(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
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
    headline: `Die Klasse '${name}' lässt sich in statischem Code nicht verwenden.`,
    message: `Sie gehört zu den Objekten einer Klasse mit Typparameter. Schreibe 'static' vor 'class ${name}' oder lass 'static' an dieser Stelle weg.`,
    jlsRef: "JLS §8.1.3",
  });
}

/** `Chain<String>.Entry` with `static class Entry` (JLS §4.8). */
export function diagStaticMemberOfGeneric(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  outer: string,
  name: string,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J201",
    category: "TYPE_MISMATCH",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `Vor '.${name}' passen keine spitzen Klammern.`,
    message: `'${name}' ist 'static' und hat mit den Typen von '${outer}' nichts zu tun. Schreibe '${outer}.${name}'.`,
    jlsRef: "JLS §4.8",
  });
}

/** `o instanceof ArrayList<String>`: objects do not know their type arguments (JLS §15.20.2). */
export function diagUncheckableType(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  type: string,
  erased: string,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J201",
    category: "TYPE_MISMATCH",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `Ob ein Objekt vom Typ '${type}' ist, lässt sich beim Ausführen nicht prüfen.`,
    message: `Ein Objekt merkt sich nicht, was in spitzen Klammern stand. Prüfe nur auf '${erased}'.`,
    jlsRef: "JLS §15.20.2",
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

/** `new T()`, `T.f()` or `extends T` inside `class Box<T>`, even next to an own class `T` (JLS §6.4.1). */
export function diagTypeParameterAsClass(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  name: string,
  hidesClass: boolean,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J201",
    category: "TYPE_MISMATCH",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `Hier muss eine Klasse stehen, '${name}' ist aber ein Typparameter.`,
    message: hidesClass
      ? `'${name}' in spitzen Klammern verdeckt deine Klasse '${name}'. Gib dem Typparameter einen anderen Namen.`
      : `Wofür '${name}' steht, ist erst bekannt, wenn ein Objekt erzeugt wird. Verwende den Namen einer Klasse.`,
    jlsRef: "JLS §4.4",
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
  const isStream = /\.(stream|parallelStream|chars)$/.test(name);
  return diagUnsupportedJavaApi(
    uri,
    span,
    lineIndex,
    `Die Werkstatt unterstützt die Java-Methode '${name}' nicht.`,
    isStream
      ? `Streams gibt es in der Werkstatt nicht. Gehe die Werte mit einer Schleife oder mit 'forEach' durch, entferne sie mit 'removeIf' und sortiere eine Liste mit 'sort'.`
      : `In Java gibt es '${name}', in der Werkstatt aber nicht. Löse die Stelle mit anderen Methoden. Welche es gibt, zeigt der Editor nach dem Punkt.`,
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
        /^(|Int|Long|Double)Stream$|^Collectors$/.test(name)
          ? "Streams gibt es in der Werkstatt nicht. Gehe die Werte mit einer Schleife oder mit 'forEach' durch."
          : `In Java gibt es die Klasse '${name}', in der Werkstatt aber nicht. Löse die Stelle ohne sie oder schreibe eine eigene Klasse.`,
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

/** The workshop cannot tell which method Java takes, so it takes none. */
export function diagOverloadUnsure(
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
    headline: `Nicht eindeutig: '${name}(${argTypes})'.`,
    message: `Die Werkstatt kann nicht sicher sagen, welche Variante von '${name}' Java hier aufruft. Speichere die Argumente vorher in Variablen mit ihrem Typ, dann ist es eindeutig.`,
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

/** `<T extends U, U extends T>` */
export function diagCyclicTypeParameter(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  name: string,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J210",
    category: "OVERRIDE_CONTRACT",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `'${name}' ist hier durch sich selbst festgelegt.`,
    message: `Hinter 'extends' muss am Ende eine Klasse oder ein Interface stehen, nicht wieder '${name}'.`,
    jlsRef: "JLS §4.4",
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

/** Valid Java the workshop cannot run. `feature` completes "Die Werkstatt unterstützt … nicht." */
export function diagUnsupportedSyntax(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  feature: string,
  advice: string,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J205",
    category: "UNSUPPORTED_FEATURE",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `Die Werkstatt unterstützt ${feature} nicht.`,
    message: advice,
    explanationMarkdown:
      "Die Werkstatt führt Java im Browser aus und kennt nur einen Teil der Sprache. In anderen Java-Umgebungen kann diese Stelle funktionieren.",
  });
}

/** Without `-ea`, Java skips `assert`; the learner should know that nothing is checked here. */
export function diagAssertIgnoredWarning(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J006",
    category: "DIDACTIC_HINT",
    severity: "warning",
    phase: "didactic",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: "'assert' wird beim Ausführen übersprungen.",
    message:
      "Java prüft die Bedingung hinter 'assert' nur, wenn das Programm mit der Option -ea gestartet wird. Die Werkstatt startet wie üblich ohne diese Option. Prüfe die Bedingung mit 'if', wenn sie immer gelten soll.",
    jlsRef: "JLS §14.10",
  });
}

export function diagUnknownLabel(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  keyword: "break" | "continue",
  label: string,
  /** The label exists, but does not belong to a loop. */
  isNotALoop: boolean,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J404",
    category: "UNRESOLVED_SYMBOL",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: isNotALoop
      ? `'continue ${label}' geht nicht, weil '${label}' nicht vor einer Schleife steht.`
      : `Die Sprungmarke '${label}' gibt es hier nicht.`,
    message: isNotALoop
      ? "'continue' beginnt den nächsten Durchlauf einer Schleife. Setze die Sprungmarke direkt vor 'for', 'while' oder 'do'."
      : `Schreibe '${label}:' vor die Schleife, die '${keyword} ${label}' meint. Die Anweisung muss innerhalb dieser Schleife stehen.`,
    jlsRef: keyword === "break" ? "JLS §14.15" : "JLS §14.16",
  });
}

/** `keyword` stands where Java does not allow it, e.g. `return` in a `static { ... }` block. */
export function diagMisplacedStatement(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  keyword: "break" | "continue" | "return" | "yield",
  place: "switchExpression" | "outsideSwitchExpression" | "initializer" | "recordConstructor",
  nodeId?: number,
): Diagnostic {
  const texts = {
    switchExpression: [
      `'${keyword}' darf nicht aus einem 'switch' herausspringen, der einen Wert liefert.`,
      "Dieser 'switch' muss immer einen Wert liefern. Gib ihn mit 'yield' an.",
    ],
    outsideSwitchExpression: [
      "'yield' ist nur in einem 'switch' erlaubt, der einen Wert liefert.",
      "Mit 'return' gibst du einen Wert aus einer Methode zurück.",
    ],
    initializer: [
      `'${keyword}' ist in einem Initialisierungsblock nicht erlaubt.`,
      "Der Block gehört zu keiner Methode. Er läuft immer bis zum Ende.",
    ],
    recordConstructor: [
      `'${keyword}' ist in einem Record-Konstruktor ohne Parameterliste nicht erlaubt.`,
      "Er läuft immer bis zum Ende und speichert dort die Werte. Schreibe die übrigen Anweisungen in ein 'if'.",
    ],
  } as const;
  const [headline, message] = texts[place];
  return createSemanticDiagnostic({
    code: "J405",
    category: "OTHER",
    uri,
    span,
    lineIndex,
    nodeId,
    headline,
    message,
  });
}

export function diagMisplacedInitializerBlock(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  place: string,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J406",
    category: "OTHER",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `Ein Block in geschweiften Klammern darf nicht direkt ${place} stehen.`,
    message: "Schreibe die Anweisungen in eine Methode.",
    jlsRef: "JLS §8.6",
  });
}

/** `problem`: a `switch` that should give a value, but does not always. */
export function diagIncompleteSwitch(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  problem: "missingDefault" | "missingYield",
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J407",
    category: "OTHER",
    uri,
    span,
    lineIndex,
    nodeId,
    headline:
      problem === "missingDefault"
        ? "Dieser 'switch' liefert nicht für jeden Fall einen Wert."
        : "In diesem Fall liefert der 'switch' keinen Wert.",
    message:
      problem === "missingDefault"
        ? "Ergänze 'default', damit der 'switch' auch in allen übrigen Fällen einen Wert liefert."
        : "Gib den Wert am Ende mit 'yield' an, zum Beispiel yield 0;",
    jlsRef: "JLS §15.28.1",
  });
}

export function diagAbstractInstantiation(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  kindLabel: "Die abstrakte Klasse" | "Das Interface" | "Das Enum",
  name: string,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J212",
    category: "OVERRIDE_CONTRACT",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `Von '${name}' kann kein Objekt mit 'new' erzeugt werden.`,
    message:
      kindLabel === "Das Enum"
        ? `Das Enum '${name}' hat nur die Konstanten, die in ihm aufgezählt sind. Verwende eine davon.`
        : `${kindLabel} '${name}' ist unvollständig. Erzeuge ein Objekt einer Klasse, die '${name}' ${kindLabel === "Das Interface" ? "implementiert" : "erweitert"}.`,
    jlsRef: "JLS §15.9.1",
  });
}

export function diagMissingImplementation(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  className: string,
  method: string,
  declaredIn: string,
  /** Two interfaces bring a body for the method, so Java cannot choose. */
  isConflict: boolean,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J213",
    category: "OVERRIDE_CONTRACT",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: isConflict
      ? `'${className}' erbt die Methode '${method}' aus mehreren Interfaces und muss sie selbst festlegen.`
      : `In der Klasse '${className}' fehlt die Methode '${method}' aus '${declaredIn}'.`,
    message: isConflict
      ? `Schreibe die Methode '${method}' in '${className}'. Mit ${declaredIn}.super.${method.replace(/\(.*/, "(...)")} rufst du darin die Fassung aus '${declaredIn}' auf.`
      : `Schreibe die Methode '${method}' in die Klasse '${className}' oder mache die Klasse 'abstract'.`,
    jlsRef: "JLS §8.1.1.1",
  });
}

export function diagMissingMethodBody(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  methodName: string,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J214",
    category: "OVERRIDE_CONTRACT",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `Die Methode '${methodName}' hat keinen Inhalt.`,
    message:
      "Schreibe die Anweisungen in geschweiften Klammern hinter den Kopf der Methode. Nur Methoden mit 'abstract' und Methoden in Interfaces enden mit einem Semikolon.",
    jlsRef: "JLS §8.4.7",
  });
}

export function diagSuperWithoutBody(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  className: string,
  method: string,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J214",
    category: "OVERRIDE_CONTRACT",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `Die Methode '${method}' hat in '${className}' keinen Inhalt.`,
    message: "Mit 'super' kannst du nur Methoden aufrufen, die dort schon Anweisungen haben. Lass den Aufruf weg.",
    jlsRef: "JLS §15.12.3",
  });
}

export function diagOverridesNothing(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  className: string,
  method: string,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J215",
    category: "OVERRIDE_CONTRACT",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `Die Methode '${method}' überschreibt keine andere Methode.`,
    message: `Keine Oberklasse und kein Interface von '${className}' hat eine Methode '${method}'. Prüfe den Namen und die Parameter oder lass '@Override' weg.`,
    jlsRef: "JLS §9.6.4.4",
  });
}

/** What is wrong with a `try`, `catch`, `throw` or `throws`. */
export type ExceptionProblem =
  /** `place`: what has to declare the exception, e.g. "der Methode 'lies'"; `null` if nothing can. */
  | { readonly kind: "unreported"; readonly exception: string; readonly place: string | null }
  /** In a lambda expression or method reference: `method` of the interface does not declare the exception. */
  | {
      readonly kind: "unreportedInFunction";
      readonly exception: string;
      readonly isLambda: boolean;
      readonly method: string;
      readonly interfaceName: string;
      readonly isOwnInterface: boolean;
    }
  | { readonly kind: "neverThrown"; readonly exception: string }
  | { readonly kind: "alreadyCaught"; readonly exception: string; readonly caughtAs: string }
  | { readonly kind: "relatedAlternatives"; readonly exception: string; readonly superClass: string }
  | { readonly kind: "notThrowable"; readonly type: string; readonly place: "throw" | "catch" | "throws" }
  /** `catch (T e)` in `class Box<T extends Exception>`; `bound`: the exception class behind `extends`, if any. */
  | { readonly kind: "typeParameterCaught"; readonly name: string; readonly bound: string | null }
  | { readonly kind: "tryAlone" }
  | { readonly kind: "unreachable" }
  | { readonly kind: "initializerNeverEnds" }
  /** `isInner`: the type parameter belongs to a class around it. */
  | { readonly kind: "genericThrowable"; readonly className: string; readonly isInner: boolean }
  /** At the constructor that gets all components, or with `method` at the method that returns one. */
  | { readonly kind: "recordThrows"; readonly className: string; readonly method: string | null }
  | {
      readonly kind: "broaderThrows";
      readonly exception: string;
      readonly method: string;
      readonly methodClass: string;
      readonly superClass: string;
      readonly isOwnSuperClass: boolean;
      readonly isStatic: boolean;
      /** Class that inherits the method and needs it for the interface `superClass`; `null` if it declares it itself. */
      readonly inheritedBy: string | null;
    };

type ProblemText = Pick<SemanticDiagnosticInput, "code" | "category" | "headline" | "message" | "jlsRef">;

function describeExceptionProblem(problem: ExceptionProblem): ProblemText {
  switch (problem.kind) {
    case "unreported":
      return {
        code: "J501",
        category: "CHECKED_EXCEPTION",
        headline: `Die Ausnahme '${problem.exception}' kann hier auftreten und muss behandelt werden.`,
        message:
          problem.place !== null
            ? `Fange sie mit 'try' und 'catch' ab oder schreibe 'throws ${problem.exception}' in den Kopf ${problem.place}.`
            : "Hier hilft 'throws' nicht. Verschiebe die Stelle in eine Methode oder einen Konstruktor und fange die Ausnahme dort mit 'try' und 'catch' ab.",
        jlsRef: "JLS §11.2.3",
      };
    case "unreportedInFunction": {
      const { exception, isLambda, method, interfaceName, isOwnInterface } = problem;
      const advice = isLambda
        ? "Fange sie im Lambda-Ausdruck mit 'try' und 'catch' ab"
        : "Schreibe statt '::' einen Lambda-Ausdruck, der sie mit 'try' und 'catch' abfängt";
      const alternative = isOwnInterface
        ? `, oder schreibe 'throws ${exception}' an die Methode '${method}' von '${interfaceName}'.`
        : `. Die Methode '${method}' von '${interfaceName}' darf sie nicht weitergeben.`;
      return {
        code: "J501",
        category: "CHECKED_EXCEPTION",
        headline: `Die Ausnahme '${exception}' kann hier auftreten und muss behandelt werden.`,
        message: advice + alternative,
        jlsRef: "JLS §11.2.3",
      };
    }
    case "neverThrown":
      return {
        code: "J502",
        category: "CHECKED_EXCEPTION",
        headline: `Im 'try' kann keine '${problem.exception}' auftreten.`,
        message: "Java verbietet dieses 'catch', weil es nie ausgeführt würde. Lass es weg oder fange eine andere Ausnahme.",
        jlsRef: "JLS §11.2.3",
      };
    case "alreadyCaught":
      return {
        code: "J503",
        category: "CHECKED_EXCEPTION",
        headline: `Die Ausnahme '${problem.exception}' wird schon weiter oben gefangen.`,
        message:
          problem.exception === problem.caughtAs
            ? `Es gibt vorher schon ein 'catch' für '${problem.caughtAs}'. Lass dieses weg.`
            : `Das 'catch' für '${problem.caughtAs}' fängt auch jede '${problem.exception}'. Schreibe das 'catch' für '${problem.exception}' davor.`,
        jlsRef: "JLS §14.20",
      };
    case "relatedAlternatives":
      return {
        code: "J504",
        category: "CHECKED_EXCEPTION",
        headline: `'${problem.exception}' und '${problem.superClass}' dürfen nicht zusammen in einem 'catch' stehen.`,
        message:
          problem.exception === problem.superClass
            ? "Dieselbe Ausnahme steht zweimal da. Lass eine davon weg."
            : `Jede '${problem.exception}' ist auch eine '${problem.superClass}'. Lass '${problem.exception}' weg.`,
        jlsRef: "JLS §14.20",
      };
    case "notThrowable": {
      const action = { throw: "geworfen", catch: "gefangen", throws: "angekündigt" }[problem.place];
      return {
        code: "J505",
        category: "TYPE_MISMATCH",
        headline: `'${problem.type}' ist keine Ausnahme und kann nicht ${action} werden.`,
        message:
          problem.place === "throw"
            ? "Hinter 'throw' muss ein Ausnahme-Objekt stehen, zum Beispiel: throw new IllegalArgumentException(\"Text\");"
            : "Hier muss eine Ausnahmeklasse stehen, zum Beispiel IllegalArgumentException oder eine eigene Klasse mit 'extends Exception'.",
        jlsRef: "JLS §11.1.1",
      };
    }
    case "typeParameterCaught":
      return {
        code: "J505",
        category: "TYPE_MISMATCH",
        headline: `'${problem.name}' kann nicht gefangen werden.`,
        message:
          `'${problem.name}' steht für eine Klasse, die Java beim Ausführen nicht mehr kennt. ` +
          `Fange eine bestimmte Klasse, zum Beispiel '${problem.bound ?? "Exception"}'.`,
        jlsRef: "JLS §14.20",
      };
    case "tryAlone":
      return {
        code: "J506",
        category: "SYNTAX",
        headline: "Zu diesem 'try' fehlt ein 'catch' oder 'finally'.",
        message: "Schreibe hinter den Block zum Beispiel: catch (Exception e) { ... }",
        jlsRef: "JLS §14.20",
      };
    case "unreachable":
      return {
        code: "J507",
        category: "UNREACHABLE_CODE",
        headline: "Diese Anweisung wird nie erreicht.",
        message: "Die Anweisung davor wirft immer eine Ausnahme oder verlässt die Methode. Lösche diese Stelle oder schreibe sie davor.",
        jlsRef: "JLS §14.22",
      };
    case "initializerNeverEnds":
      return {
        code: "J507",
        category: "UNREACHABLE_CODE",
        headline: "Dieser Block wirft immer eine Ausnahme.",
        message: "Ein Block, der Startwerte setzt, muss auch bis zum Ende laufen können. Wirf die Ausnahme nur unter einer Bedingung.",
        jlsRef: "JLS §8.7",
      };
    case "genericThrowable":
      return {
        code: "J508",
        category: "GENERIC_BOUNDS",
        headline: problem.isInner
          ? `Die Ausnahmeklasse '${problem.className}' darf nicht zu einer Klasse mit Typparameter gehören.`
          : `Die Ausnahmeklasse '${problem.className}' darf keinen Typparameter haben.`,
        message: problem.isInner
          ? `Schreibe 'static' vor 'class ${problem.className}' oder verschiebe sie nach außen.`
          : "Lass die spitzen Klammern hinter dem Klassennamen weg.",
        jlsRef: "JLS §8.1.2",
      };
    case "recordThrows":
      return {
        code: "J510",
        category: "CHECKED_EXCEPTION",
        headline: `${problem.method === null ? "Dieser Konstruktor" : `Die Methode '${problem.method}'`} von '${problem.className}' darf kein 'throws' haben.`,
        message: `${problem.method === null ? "Er nimmt die Werte des Records entgegen." : "Sie liefert einen Wert des Records."} Lass 'throws' weg und wirf dort nur Ausnahmen, die niemand ankündigen muss, zum Beispiel IllegalArgumentException.`,
        jlsRef: "JLS §8.10.4",
      };
    case "broaderThrows":
      return {
        code: "J509",
        category: "OVERRIDE_CONTRACT",
        headline: `Die Methode '${problem.method}' darf hier keine '${problem.exception}' ankündigen.`,
        message:
          problem.inheritedBy !== null
            ? `'${problem.inheritedBy}' erbt sie von '${problem.methodClass}' und braucht sie für '${problem.superClass}'. Dort ist diese Ausnahme nicht angekündigt. Überschreibe die Methode in '${problem.inheritedBy}' und fange die Ausnahme dort ab.`
            : `Sie ${problem.isStatic ? "verdeckt" : "überschreibt"} die Methode aus '${problem.superClass}', und die kündigt diese Ausnahme nicht an. Fange die Ausnahme in der Methode ab${problem.isOwnSuperClass ? ` oder ergänze 'throws' auch in '${problem.superClass}'` : ""}.`,
        jlsRef: "JLS §8.4.8.3",
      };
  }
}

export function diagExceptionProblem(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  problem: ExceptionProblem,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({ ...describeExceptionProblem(problem), uri, span, lineIndex, nodeId });
}

/** The superclass has no constructor without parameters Java could call by itself. */
export function diagMissingSuperCall(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  className: string,
  superClassName: string,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J220",
    category: "OVERRIDE_CONTRACT",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `Im Konstruktor von '${className}' fehlt der Aufruf 'super(...)'.`,
    message: `Die Oberklasse '${superClassName}' hat keinen Konstruktor ohne Parameter. Schreibe 'super(...)' mit passenden Werten als erste Anweisung in den Konstruktor von '${className}'.`,
    jlsRef: "JLS §8.8.7",
  });
}

/** `extends` with an interface or `implements` with a class. */
export function diagWrongInheritance(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  className: string,
  superName: string,
  /** What to write instead; `null` if there is nothing. */
  keyword: "extends" | "implements" | null,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J211",
    category: "OVERRIDE_CONTRACT",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `'${superName}' ist ${keyword === "implements" ? "ein Interface" : "eine Klasse"}, kein${keyword === "implements" ? "e Klasse" : " Interface"}.`,
    message:
      keyword === null
        ? `Ein Interface kann nur andere Interfaces erweitern. Lass '${superName}' hinter 'extends' weg.`
        : `Schreibe '${className} ${keyword} ${superName}'.`,
    jlsRef: "JLS §8.1.4",
  });
}

export type OverridingProblem =
  | { readonly kind: "static"; readonly isStatic: boolean }
  | { readonly kind: "final" }
  | { readonly kind: "default" }
  | { readonly kind: "visibility"; readonly needed: string }
  /** `compareTo(Object)` in a class that implements `Comparable<Person>`. */
  | { readonly kind: "sameErasure"; readonly wanted: string }
  | { readonly kind: "returnType"; readonly own: string; readonly wanted: string };

function explainOverridingProblem(problem: OverridingProblem, inheritedFrom: string): string {
  switch (problem.kind) {
    case "static":
      return problem.isStatic
        ? `Hier ist sie 'static', in '${inheritedFrom}' nicht. Lass 'static' weg oder gib ihr einen anderen Namen.`
        : `In '${inheritedFrom}' ist sie 'static', hier nicht. Gib ihr einen anderen Namen.`;
    case "final":
      return `In '${inheritedFrom}' ist sie 'final' und darf nicht ersetzt werden. Gib ihr einen anderen Namen.`;
    case "default":
      return "Diese Methode hat jede Klasse schon. Schreibe sie in die Klassen, die das Interface implementieren.";
    case "visibility":
      return problem.needed === "package"
        ? `In '${inheritedFrom}' ist sie nicht 'private'. Lass 'private' weg.`
        : `In '${inheritedFrom}' ist sie '${problem.needed}'. Schreibe auch hier '${problem.needed}' davor.`;
    case "sameErasure":
      return `In '${inheritedFrom}' heißt sie für diese Klasse '${problem.wanted}'. Zur Laufzeit kann Java beide nicht unterscheiden. Verwende dieselben Typen, auch in den spitzen Klammern.`;
    case "returnType":
      return `In '${inheritedFrom}' liefert sie '${problem.wanted}', hier '${problem.own}'. Beide müssen zusammenpassen.`;
  }
}

/** The method stands where an inherited one is expected but does not fit there. */
export function diagInvalidOverride(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  method: string,
  className: string,
  inheritedFrom: string,
  problem: OverridingProblem,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J216",
    category: "OVERRIDE_CONTRACT",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `Die Methode '${method}' in '${className}' passt nicht zu der aus '${inheritedFrom}'.`,
    message: explainOverridingProblem(problem, inheritedFrom),
    jlsRef: "JLS §8.4.8.3",
  });
}

/** `member` like "Das Attribut 'name'". */
export function diagPrivateMember(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  member: string,
  className: string,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J217",
    category: "UNRESOLVED_SYMBOL",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `${member} ist in '${className}' 'private'.`,
    message: `Nur '${className}' selbst darf darauf zugreifen. Verwende eine Methode von '${className}', die nicht 'private' ist.`,
    jlsRef: "JLS §6.6.1",
  });
}

export function diagAmbiguousField(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  name: string,
  firstClass: string,
  secondClass: string,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J218",
    category: "UNRESOLVED_SYMBOL",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `'${name}' gibt es sowohl in '${firstClass}' als auch in '${secondClass}'.`,
    message: `Schreibe den Namen davor, den du meinst, zum Beispiel ${secondClass}.${name}.`,
    jlsRef: "JLS §6.5.6.1",
  });
}

export function diagConstantWithoutValue(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  name: string,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J219",
    category: "OTHER",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `Der Konstanten '${name}' fehlt ein Wert.`,
    message: `Felder in einem Interface sind immer Konstanten. Gib gleich einen Wert an, zum Beispiel int ${name} = 10;`,
    jlsRef: "JLS §9.3.1",
  });
}

export function diagInterfaceMethodOnObject(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  interfaceName: string,
  methodName: string,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J202",
    category: "UNRESOLVED_SYMBOL",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `'${methodName}' ist eine statische Methode des Interfaces '${interfaceName}'.`,
    message: `Rufe sie über das Interface auf: ${interfaceName}.${methodName}(...)`,
    jlsRef: "JLS §15.12.3",
  });
}

/** Why a lambda expression or method reference cannot stand where it does. */
export type FunctionProblem =
  /** Nothing says which interface it should become. */
  | { readonly kind: "noPlace" }
  | { readonly kind: "noInterface"; readonly type: string }
  /** `methods`: those without a body, not exactly one. */
  | { readonly kind: "methodCount"; readonly type: string; readonly methods: readonly string[] }
  /** A `?` whose bound names another type parameter. */
  | { readonly kind: "openTypeArgument"; readonly type: string }
  | { readonly kind: "genericMethod"; readonly type: string; readonly method: string }
  | { readonly kind: "parameterCount"; readonly method: string; readonly expected: number; readonly actual: number }
  | { readonly kind: "mixedParameters" }
  | { readonly kind: "varArray" }
  | { readonly kind: "resultMissing"; readonly method: string; readonly returnType: string }
  | { readonly kind: "resultUnused"; readonly method: string }
  /** `wanted`: the values the method has to take, e.g. "(String, int)". */
  | { readonly kind: "noMethod"; readonly name: string; readonly wanted: string; readonly method: string }
  | { readonly kind: "ambiguousMethod"; readonly name: string }
  | { readonly kind: "objectForStatic"; readonly name: string }
  /** `ArrayList::<String>new`; `corrected`: what is probably meant. */
  | { readonly kind: "typeArgumentsForNew"; readonly corrected: string }
  | { readonly kind: "wrongResult"; readonly actual: string; readonly returnType: string; readonly method: string };

function describeFunctionProblem(problem: FunctionProblem, what: string): Pick<ProblemText, "headline" | "message"> {
  switch (problem.kind) {
    case "noPlace":
      return {
        headline: `Ein ${what} kann hier nicht stehen.`,
        message:
          "Java muss wissen, welches Interface gemeint ist. Speichere ihn in einer Variablen mit einem solchen Typ, zum Beispiel Runnable, oder übergib ihn an einen Parameter mit einem solchen Typ.",
      };
    case "noInterface":
      return {
        headline: `Ein ${what} passt nicht zum Typ '${problem.type}'.`,
        message: "Hier muss ein Interface mit genau einer Methode ohne Inhalt stehen, zum Beispiel Runnable oder ein eigenes.",
      };
    case "methodCount":
      return problem.methods.length === 0
        ? {
            headline: `Ein ${what} passt nicht zum Interface '${problem.type}'.`,
            message: `'${problem.type}' hat keine Methode ohne Inhalt, für die der ${what} stehen könnte.`,
          }
        : {
            headline: `Ein ${what} passt nicht zum Interface '${problem.type}', weil es mehrere Methoden ohne Inhalt hat.`,
            message: `Ein ${what} kann nur für eine Methode stehen. In '${problem.type}' sind es: ${problem.methods.join(", ")}. Schreibe eine Klasse, die das Interface implementiert.`,
          };
    case "openTypeArgument":
      return {
        headline: `Ein ${what} passt nicht zum Typ '${problem.type}'.`,
        message: `Das '?' in '${problem.type}' lässt offen, welche Typen die Methode verwendet. Schreibe dort einen bestimmten Typ.`,
      };
    case "genericMethod":
      return {
        headline: `Ein ${what} passt nicht zum Interface '${problem.type}'.`,
        message: `Die Methode '${problem.method}' hat einen eigenen Typparameter (<T>). Verwende eine Klasse, die das Interface implementiert.`,
      };
    case "parameterCount":
      return {
        headline: `Dieser ${what} hat ${problem.actual === 0 ? "keinen Parameter" : problem.actual === 1 ? "einen Parameter" : `${problem.actual} Parameter`}, nötig ${problem.expected === 1 ? "ist einer" : problem.expected === 0 ? "ist keiner" : `sind ${problem.expected}`}.`,
        message: `Er steht für die Methode '${problem.method}' und braucht genauso viele Parameter wie sie.`,
      };
    case "mixedParameters":
      return {
        headline: `Entweder haben alle Parameter eines Lambda-Ausdrucks einen Typ oder keiner.`,
        message: "Schreibe vor jeden Parameter seinen Typ, vor jeden 'var' oder lass alle Typen weg.",
      };
    case "varArray":
      return {
        headline: "'var' kann nicht zusammen mit '[]' oder '...' stehen.",
        message: "Schreibe den Typ hin, zum Beispiel int[] a, oder nur den Namen des Parameters.",
      };
    case "resultMissing":
      return {
        headline: `Dieser ${what} muss einen Wert vom Typ '${problem.returnType}' liefern.`,
        message: `Er steht für die Methode '${problem.method}'. In geschweiften Klammern muss jeder Weg mit 'return' und einem Wert enden.`,
      };
    case "resultUnused":
      return {
        headline: `Dieser ${what} darf keinen Wert liefern.`,
        message: `Er steht für die Methode '${problem.method}', und die liefert nichts zurück (void). Rufe hinter dem Pfeil eine Methode auf oder schreibe Anweisungen in geschweifte Klammern.`,
      };
    case "noMethod":
      return {
        headline: `Der ${what} '${problem.name}' passt hier nicht.`,
        message: `Er steht für die Methode '${problem.method}'. Dafür müsste sich '${problem.name}' mit ${problem.wanted} aufrufen lassen.`,
      };
    case "ambiguousMethod":
      return {
        headline: `Der ${what} '${problem.name}' ist nicht eindeutig.`,
        message: "Es passen sowohl eine statische Methode als auch eine Methode des Objekts. Schreibe stattdessen einen Lambda-Ausdruck, zum Beispiel x -> x.methode().",
      };
    case "objectForStatic":
      return {
        headline: `'${problem.name}' ist eine statische Methode.`,
        message: "Schreibe vor '::' den Namen der Klasse und nicht ein Objekt.",
      };
    case "typeArgumentsForNew":
      return {
        headline: "Zwischen '::' und 'new' kann hier kein Typ stehen.",
        message: `Der Typ gehört hinter den Namen der Klasse: ${problem.corrected}.`,
      };
    case "wrongResult":
      return {
        headline: `Der ${what} liefert '${problem.actual}', gebraucht wird '${problem.returnType}'.`,
        message: `Er steht für die Methode '${problem.method}', und die liefert einen Wert vom Typ '${problem.returnType}'.`,
      };
  }
}

export function diagFunctionProblem(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  problem: FunctionProblem,
  isLambda: boolean,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J230",
    category: "TYPE_MISMATCH",
    uri,
    span,
    lineIndex,
    nodeId,
    ...describeFunctionProblem(problem, isLambda ? "Lambda-Ausdruck" : "Methodenverweis"),
    jlsRef: isLambda ? "JLS §15.27.3" : "JLS §15.13.2",
  });
}

/** A lambda expression uses a local variable that changes (JLS §15.27.2). `changeLine`: where it does. */
export function diagNotEffectivelyFinal(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  name: string,
  changeLine: number,
  isInside: boolean,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J408",
    category: "FINAL_MUTATION",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: isInside
      ? `Ein Lambda-Ausdruck darf die Variable '${name}' von außen nicht ändern.`
      : `Der Lambda-Ausdruck kann '${name}' nicht verwenden, weil sich die Variable ändert.`,
    message: isInside
      ? `'${name}' gehört zur Methode außen herum. Verwende ein Attribut oder ein Array mit einem Element, zum Beispiel int[] ${name} = {0};`
      : `Ein Lambda-Ausdruck merkt sich den Wert von '${name}'. Deshalb darf '${name}' nur einmal einen Wert bekommen, hier geschieht das in Zeile ${changeLine} noch einmal. Kopiere den Wert vorher in eine neue Variable und verwende diese.`,
    explanationMarkdown:
      "Lokale Variablen, die ein Lambda-Ausdruck verwendet, müssen `final` sein oder sich so verhalten: Sie bekommen genau einmal einen Wert.",
    jlsRef: "JLS §15.27.2",
  });
}

/** `int x = x + 1;` or a lambda expression in front of the first value of the variable. */
export function diagNoValueYet(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  name: string,
  isInLambda: boolean,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J409",
    category: "OTHER",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `'${name}' hat an dieser Stelle vielleicht noch keinen Wert.`,
    message: isInLambda
      ? `Ein Lambda-Ausdruck kann '${name}' erst verwenden, wenn die Variable sicher einen Wert hat. Soll er sich selbst aufrufen, mache '${name}' zu einem Attribut.`
      : `Gib '${name}' zuerst einen Wert.`,
    jlsRef: "JLS §16",
  });
}

/** A lambda expression uses a `final` field before a constructor has set it. */
export function diagFieldWithoutValue(uri: FileUri, span: TextSpan, lineIndex: LineIndex, name: string, nodeId?: number): Diagnostic {
  return createSemanticDiagnostic({
    code: "J409",
    category: "OTHER",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `Das Attribut '${name}' hat an dieser Stelle vielleicht noch keinen Wert.`,
    message: `'${name}' ist 'final'. Ein Lambda-Ausdruck darf es erst verwenden, wenn es sicher einen Wert hat. Setze '${name}' vorher.`,
    jlsRef: "JLS §16.9",
  });
}

/** The left side of an assignment, or the operand of `++` and `--`, cannot store a value. */
export function diagNotAVariable(uri: FileUri, span: TextSpan, lineIndex: LineIndex, nodeId?: number): Diagnostic {
  return createSemanticDiagnostic({
    code: "J221",
    category: "OTHER",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: "Diese Stelle kann keinen neuen Wert bekommen.",
    message:
      "Nur Variablen, Attribute und Elemente eines Arrays lassen sich ändern. Die Länge eines Arrays und Konstanten wie Math.PI stehen fest.",
    jlsRef: "JLS §15.26",
  });
}

export function diagNotAStatement(uri: FileUri, span: TextSpan, lineIndex: LineIndex, nodeId?: number): Diagnostic {
  return createSemanticDiagnostic({
    code: "J222",
    category: "OTHER",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: "Das ist ein Wert, aber keine Anweisung.",
    message: "Speichere den Wert in einer Variablen, gib ihn aus oder lass die Zeile weg.",
    jlsRef: "JLS §14.8",
  });
}

/** `case x` with a value that is only known when the program runs. */
/** `inLambda`: the name Java allows here because the lambda expression runs later. */
export function diagFieldTooEarly(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  name: string,
  inLambda: string | null,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J224",
    category: "OTHER",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `'${name}' hat hier noch keinen Wert.`,
    message: `Java setzt die Startwerte einer Klasse von oben nach unten. Schreibe '${name}' weiter nach oben.${
      inLambda === null ? "" : ` In diesem Lambda-Ausdruck kannst du auch '${inLambda}' schreiben.`
    }`,
    jlsRef: "JLS §8.3.3",
  });
}

export function diagStaticFieldInEnum(uri: FileUri, span: TextSpan, lineIndex: LineIndex, name: string, nodeId?: number): Diagnostic {
  return createSemanticDiagnostic({
    code: "J225",
    category: "OTHER",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `'${name}' hat hier noch keinen Wert.`,
    message: `Java erzeugt die Objekte eines Enums, bevor '${name}' seinen Startwert bekommt. Benutze '${name}' erst in einer Methode.`,
    jlsRef: "JLS §8.9.2",
  });
}

/** A rule of Java about where something may stand, see `structure-rules.ts` and `syntax-rules.ts`. */
export function diagNotAllowed(
  uri: FileUri,
  lineIndex: LineIndex,
  problem: { readonly span: TextSpan; readonly nodeId: number; readonly headline: string; readonly message: string; readonly jlsRef: string },
): Diagnostic {
  return createSemanticDiagnostic({ code: "J226", category: "OTHER", uri, lineIndex, ...problem });
}

/** `name` belongs to an object that does not exist yet inside of `super(...)` and `this(...)`. */
export function diagBeforeObjectExists(uri: FileUri, span: TextSpan, lineIndex: LineIndex, name: string, nodeId?: number): Diagnostic {
  return createSemanticDiagnostic({
    code: "J227",
    category: "OTHER",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `'${name}' kannst du hier noch nicht benutzen.`,
    message:
      "Java rechnet die Werte in den Klammern von 'super(...)' und 'this(...)' aus, bevor das Objekt fertig ist. Benutze dort nur Parameter, feste Werte und statische Methoden.",
    jlsRef: "JLS §8.8.7.1",
  });
}

export function diagRecursiveConstructor(uri: FileUri, span: TextSpan, lineIndex: LineIndex, className: string, nodeId?: number): Diagnostic {
  return createSemanticDiagnostic({
    code: "J228",
    category: "OTHER",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `Die Konstruktoren von '${className}' rufen sich endlos gegenseitig auf.`,
    message: "Mindestens ein Konstruktor muss ohne 'this(...)' auskommen.",
    jlsRef: "JLS §8.8.7",
  });
}

export function diagFinalWithoutValue(uri: FileUri, span: TextSpan, lineIndex: LineIndex, name: string, nodeId?: number): Diagnostic {
  return createSemanticDiagnostic({
    code: "J229",
    category: "OTHER",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `'${name}' bekommt nicht in jedem Fall einen Wert.`,
    message: `Ein Feld mit 'final' braucht einen Startwert, oder jeder Konstruktor setzt es auf jedem Weg, zum Beispiel mit 'this.${name} = ...'.`,
    jlsRef: "JLS §8.3.1.2",
  });
}

export function diagNotEnumConstant(
  uri: FileUri,
  span: TextSpan,
  lineIndex: LineIndex,
  enumName: string,
  nodeId?: number,
): Diagnostic {
  return createSemanticDiagnostic({
    code: "J223",
    category: "OTHER",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: `Hinter 'case' muss eine Konstante von '${enumName}' stehen.`,
    message: `Erlaubt sind nur die Namen, die in '${enumName}' ganz oben aufgezählt sind. Vergleiche andere Werte mit 'if'.`,
    jlsRef: "JLS §14.11.1",
  });
}

export function diagNotConstant(uri: FileUri, span: TextSpan, lineIndex: LineIndex, nodeId?: number): Diagnostic {
  return createSemanticDiagnostic({
    code: "J223",
    category: "OTHER",
    uri,
    span,
    lineIndex,
    nodeId,
    headline: "Hinter 'case' muss ein fester Wert stehen.",
    message:
      "Erlaubt sind Zahlen, Zeichen, Texte und Konstanten, zum Beispiel final int GRENZE = 10; Vergleiche veränderliche Werte mit 'if'.",
    jlsRef: "JLS §14.11.1",
  });
}

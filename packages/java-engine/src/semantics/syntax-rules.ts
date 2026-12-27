/**
 * What Java forbids in the parts of a declaration, a type or a statement: words like `static` in
 * the wrong place, a second superclass, a missing array size. The parser reads all of this and
 * nothing later looks at it, so without these rules such a part would be skipped silently.
 * Only looks at the shape of one file, not at what a name means.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types, zero `node:*` imports.
 */

import type { TextSpan } from "../contracts/index.js";
import { SyntaxKind, SyntaxNode, TokenKind, type SyntaxToken } from "../syntax/index.js";
import { isJavaName } from "./java-api.js";
import type { StructureProblem } from "./structure-rules.js";

type Report = (place: { readonly span: TextSpan }, jlsRef: string, headline: string, message: string) => void;

const childOf = (node: SyntaxNode, kind: SyntaxKind): SyntaxNode | undefined => node.children().find((c) => c.kind === kind);
const tokenOf = (node: SyntaxNode, kind: TokenKind): SyntaxToken | undefined => node.tokens().find((t) => t.kind === kind);
const words = (list: string): readonly string[] => list.split(" ");

/** The class, interface, enum or record the member `node` is written in; `undefined` outside of all of them. */
function typeAround(node: SyntaxNode): SyntaxNode | undefined {
  const body = node.parent;
  return body?.kind === SyntaxKind.ClassBody || body?.kind === SyntaxKind.EnumBody ? (body.parent ?? undefined) : undefined;
}

// ---------------------------------------------------------------------------
// Modifiers
// ---------------------------------------------------------------------------

const VISIBILITIES = words("public protected private");

const TYPE_MODIFIERS: Readonly<Partial<Record<SyntaxKind, { readonly keyword: string; readonly allowed: readonly string[] }>>> = {
  [SyntaxKind.ClassDecl]: { keyword: "class", allowed: words("public abstract final strictfp sealed non-sealed") },
  [SyntaxKind.InterfaceDecl]: { keyword: "interface", allowed: words("public abstract strictfp sealed non-sealed") },
  [SyntaxKind.EnumDecl]: { keyword: "enum", allowed: words("public strictfp") },
  [SyntaxKind.RecordDecl]: { keyword: "record", allowed: words("public final strictfp") },
};

/** Pairs that exclude each other, whatever they stand in front of. */
const CONFLICTS: readonly (readonly [string, string])[] = [
  ["abstract", "final"], ["final", "volatile"], ["final", "sealed"], ["final", "non-sealed"], ["sealed", "non-sealed"],
  ["native", "strictfp"], ["default", "static"], ["default", "private"], ["default", "abstract"],
];

/** `private abstract class` is fine, a method like that is not. */
const METHOD_CONFLICTS = words("private static native strictfp synchronized").map((word) => ["abstract", word] as const);

interface ModifierRule {
  /** Completes "'static' ist … nicht erlaubt." */
  readonly place: string;
  readonly allowed: readonly string[];
  readonly jlsRef: string;
}

/** Which modifiers `owner` can have; `null` if something else reports the whole declaration. */
function modifierRule(owner: SyntaxNode): ModifierRule | null {
  const around = typeAround(owner);
  const inInterface = around?.kind === SyntaxKind.InterfaceDecl;
  const type = TYPE_MODIFIERS[owner.kind];
  if (type !== undefined) {
    const file = owner.parent;
    if (around === undefined && file?.kind !== SyntaxKind.CompilationUnit) return null;
    // Next to methods outside of all classes, a class belongs to the class Java makes of the file.
    const isMember = around !== undefined || file!.children().some((c) => c.kind === SyntaxKind.MethodDecl || c.kind === SyntaxKind.FieldDecl);
    const extra = !isMember ? [] : inInterface ? ["static"] : ["protected", "private", "static"];
    const place = `vor '${type.keyword}'${inInterface ? " in einem Interface" : isMember ? "" : " außerhalb anderer Klassen"}`;
    return { place, allowed: [...type.allowed, ...extra], jlsRef: "JLS §8.1.1" };
  }
  switch (owner.kind) {
    case SyntaxKind.FieldDecl:
      return inInterface
        ? { place: "vor einem Attribut in einem Interface", allowed: words("public static final"), jlsRef: "JLS §9.3" }
        : { place: "vor einem Attribut", allowed: [...VISIBILITIES, ...words("static final transient volatile")], jlsRef: "JLS §8.3.1" };
    case SyntaxKind.MethodDecl:
      return inInterface
        ? { place: "vor einer Methode in einem Interface", allowed: words("public private abstract default static strictfp"), jlsRef: "JLS §9.4" }
        : {
            place: "vor einer Methode in einer Klasse",
            allowed: [...VISIBILITIES, ...words("abstract static final synchronized native strictfp")],
            jlsRef: "JLS §8.4.3",
          };
    case SyntaxKind.ConstructorDecl:
      return around?.kind === SyntaxKind.EnumDecl
        ? { place: "vor dem Konstruktor eines Enums", allowed: ["private"], jlsRef: "JLS §8.9.2" }
        : { place: "vor einem Konstruktor", allowed: VISIBILITIES, jlsRef: "JLS §8.8.3" };
    case SyntaxKind.InitializerBlock:
      return { place: "vor einem Block in geschweiften Klammern", allowed: ["static"], jlsRef: "JLS §8.6" };
    case SyntaxKind.RecordComponent:
      return { place: "vor der Komponente eines Records", allowed: [], jlsRef: "JLS §8.10.1" };
    case SyntaxKind.Parameter:
      return { place: "vor einem Parameter", allowed: ["final"], jlsRef: "JLS §8.4.1" };
    case SyntaxKind.InstanceofExpr:
      if (childOf(owner, SyntaxKind.TypePattern) === undefined) {
        return { place: "hinter 'instanceof' ohne eine Variable", allowed: [], jlsRef: "JLS §15.20.2" };
      }
      break;
  }
  return { place: "vor einer lokalen Variable", allowed: ["final"], jlsRef: "JLS §14.4" };
}

function checkModifiers(list: SyntaxNode, report: Report): void {
  const owner = list.parent;
  const rule = owner === null ? null : modifierRule(owner);
  if (owner === null || rule === null) return;
  const seen: string[] = [];
  let isNon = false;
  for (const token of list.tokens()) {
    // `non-sealed` is three tokens.
    if (token.text === "non" || token.kind === TokenKind.Minus) {
      isNon = true;
      continue;
    }
    const word = isNon ? `non-${token.text}` : token.text;
    isNon = false;
    const conflicts = owner.kind === SyntaxKind.MethodDecl ? [...CONFLICTS, ...METHOD_CONFLICTS] : CONFLICTS;
    const other = seen.find(
      (s) => (VISIBILITIES.includes(s) && VISIBILITIES.includes(word)) || conflicts.some((pair) => pair.includes(s) && pair.includes(word) && s !== word),
    );
    if (!rule.allowed.includes(word)) {
      report(token, rule.jlsRef, `'${word}' ist ${rule.place} nicht erlaubt.`, `Lass '${word}' weg.`);
    } else if (seen.includes(word)) {
      report(token, rule.jlsRef, `'${word}' steht hier doppelt.`, "Schreibe das Wort nur einmal.");
    } else if (other !== undefined) {
      report(token, rule.jlsRef, `'${other}' und '${word}' passen nicht zusammen.`, "Lass eines der beiden Wörter weg.");
    }
    seen.push(word);
  }
}

// ---------------------------------------------------------------------------
// Annotations
// ---------------------------------------------------------------------------

interface AnnotationRule {
  /** Where it can stand; without it, in front of every declaration. */
  readonly place?: "method" | "interface";
  /** Names of the values it takes, with the kinds of literals for them. */
  readonly values?: Readonly<Record<string, readonly TokenKind[]>>;
  readonly needsValue?: boolean;
}

const TEXT = [TokenKind.StringLiteral, TokenKind.TextBlockLiteral];

const ANNOTATIONS: Readonly<Record<string, AnnotationRule>> = {
  Override: { place: "method" },
  FunctionalInterface: { place: "interface" },
  Deprecated: { values: { since: TEXT, forRemoval: [TokenKind.TrueKeyword, TokenKind.FalseKeyword] } },
  SuppressWarnings: { values: { value: TEXT }, needsValue: true },
  Test: { place: "method" },
  BeforeEach: { place: "method" },
  AfterEach: { place: "method" },
};

/** Annotations that change which tests run and how; without them other tests would run than the learner wants. */
const OTHER_TEST_ANNOTATIONS: ReadonlySet<string> = new Set(
  words(
    "AfterAll BeforeAll CsvSource Disabled DisplayName EnumSource MethodSource Nested Order ParameterizedTest RepeatedTest Tag TestFactory TestInstance TestMethodOrder TestTemplate Timeout ValueSource",
  ),
);

function checkAnnotationValues(node: SyntaxNode, name: string, rule: AnnotationRule, report: Report): void {
  const list = childOf(node, SyntaxKind.AnnotationArgumentList);
  const isFitting = (value: SyntaxNode, kinds: readonly TokenKind[]): boolean =>
    value.kind === SyntaxKind.ArrayInitializer
      ? kinds === TEXT && name === "SuppressWarnings" && value.children().every((c) => isFitting(c, kinds))
      : value.kind === SyntaxKind.LiteralExpr && kinds.some((kind) => tokenOf(value, kind) !== undefined);
  let valueName = "value";
  let hasValue = false;
  for (const element of list?.allElements() ?? []) {
    if (!(element instanceof SyntaxNode)) {
      if (element.kind === TokenKind.Identifier) valueName = element.text;
      continue;
    }
    const kinds = rule.values?.[valueName];
    hasValue = true;
    if (kinds === undefined) {
      const problem = valueName === "value" ? "bekommt hier keinen Wert" : `kennt '${valueName}' nicht`;
      report(element, "JLS §9.7.1", `Die Annotation '@${name}' ${problem}.`, `Schreibe nur '@${name}'.`);
    } else if (!isFitting(element, kinds)) {
      const wanted = kinds === TEXT ? "ein Text in Anführungszeichen" : "'true' oder 'false'";
      report(element, "JLS §9.7.1", `Hinter '@${name}' muss hier ${wanted} stehen.`, "Schreibe den Wert direkt in die Klammern.");
    }
    valueName = "value";
  }
  if (rule.needsValue === true && !hasValue) {
    report(node, "JLS §9.7.1", `Hinter '@${name}' fehlt ein Text in Klammern.`, `Schreibe zum Beispiel '@${name}("unused")'.`);
  }
}

function checkAnnotation(node: SyntaxNode, report: Report): void {
  const name = childOf(node, SyntaxKind.QualifiedName)?.tokens().at(-1)?.text ?? "";
  const list = node.parent;
  const isInList = list?.kind === SyntaxKind.ModifierList;
  const owner = isInList ? list!.parent : list;
  const rule = ANNOTATIONS[name];
  if (rule === undefined || owner === null) {
    const [headline, message] =
      name === "SafeVarargs"
        ? ["'@SafeVarargs' ist hier nicht erlaubt.", "Die Annotation gehört nur zu Methoden mit beliebig vielen Werten (...). Lass sie weg."]
        : OTHER_TEST_ANNOTATIONS.has(name)
          ? [`Die Werkstatt unterstützt '@${name}' nicht.`, "In Tests gibt es hier nur '@Test', '@BeforeEach' und '@AfterEach'."]
          : [`Die Annotation '@${name}' gibt es nicht.`, "Prüfe die Schreibweise oder lass die Annotation weg."];
    report(node, "JLS §9.7", headline, message);
    return;
  }
  const isDeclaration = (isInList && owner.kind !== SyntaxKind.InitializerBlock) || owner.kind === SyntaxKind.EnumConstant;
  // On the component of a record it belongs to the method of the same name.
  const isMethod = owner.kind === SyntaxKind.MethodDecl || owner.kind === SyntaxKind.RecordComponent;
  const isInterface = owner.kind === SyntaxKind.InterfaceDecl;
  if (!isDeclaration || (rule.place === "method" && !isMethod) || (rule.place === "interface" && !isInterface)) {
    const place = rule.place === "method" ? "vor eine Methode" : rule.place === "interface" ? "vor ein Interface" : "vor eine Deklaration";
    report(node, "JLS §9.6.4.1", `'@${name}' ist hier nicht erlaubt.`, `Die Annotation gehört nur ${place}. Lass sie hier weg.`);
    return;
  }
  const twin = list!.children().find((c) => c.kind === SyntaxKind.Annotation && childOf(c, SyntaxKind.QualifiedName)?.tokens().at(-1)?.text === name);
  if (twin !== node) report(node, "JLS §9.7.5", `'@${name}' steht hier doppelt.`, "Schreibe die Annotation nur einmal.");
  if ((name === "BeforeEach" || name === "AfterEach") && (childOf(owner, SyntaxKind.ParameterList)?.children().length ?? 0) > 0) {
    report(node, "JLS §9.7", `Eine Methode mit '@${name}' hat keine Parameter.`, "Lass die Klammern hinter dem Namen der Methode leer.");
  }
  checkAnnotationValues(node, name, rule, report);
}

// ---------------------------------------------------------------------------
// Declarations
// ---------------------------------------------------------------------------

/** Whether another file has the class is not checked: a name that is used and missing is reported there. */
function checkImport(node: SyntaxNode, report: Report): void {
  const names = (childOf(node, SyntaxKind.QualifiedName)?.tokens() ?? []).filter((t) => t.kind !== TokenKind.Dot).map((t) => t.text);
  const isAll = names.at(-1) === "*";
  const path = isAll ? names.slice(0, -1) : names;
  const isStatic = tokenOf(node, TokenKind.StaticKeyword) !== undefined;
  // Classes start with a capital letter, packages do not.
  const classIndex = path.findIndex((name) => /^[A-Z]/.test(name));
  if (classIndex === 0) {
    report(node, "JLS §7.5", `Die Klasse '${path[0]}' lässt sich nicht importieren.`, "Sie gehört zu keinem Paket. Klassen aus demselben Projekt kannst du ohne 'import' verwenden.");
  } else if (names.length === 1) {
    report(node, "JLS §7.5", `Hinter '${names[0]}' fehlt der Name der Klasse.`, "Schreibe zum Beispiel 'import java.util.ArrayList;'.");
  } else if (path[0] === "java") {
    const packageName = path.slice(0, classIndex < 0 ? undefined : classIndex).join(".");
    const className = classIndex < 0 ? null : path[classIndex]!;
    if (!isJavaName(packageName, className)) {
      report(node, "JLS §7.5", `'${className === null ? packageName : `${packageName}.${className}`}' gibt es in Java nicht.`, "Prüfe die Schreibweise.");
    } else if (className === null && (isStatic || !isAll)) {
      report(node, "JLS §7.5", "Hier fehlt der Name der Klasse.", `Schreibe zum Beispiel 'import ${packageName}.*;' für alle Klassen aus dem Paket.`);
    } else if (isStatic && !isAll && classIndex === path.length - 1) {
      report(node, "JLS §7.5.3", `Hinter '${className}' fehlt der Name einer Methode oder Konstante.`, "Lass 'static' weg, wenn du die Klasse selbst brauchst.");
    }
  }
}

/** The order of `package`, `import` and classes in a file (JLS §7.3). */
function checkFile(file: SyntaxNode, report: Report): void {
  let last: "package" | "import" | "class" | null = null;
  let semicolon: SyntaxNode | null = null;
  for (const part of file.children()) {
    if (part.kind === SyntaxKind.EmptyStmt) {
      semicolon ??= part;
    } else if (part.kind === SyntaxKind.PackageDecl) {
      if (last !== null) report(part, "JLS §7.4", "'package' steht nur einmal und ganz oben in der Datei.", "Verschiebe die Zeile nach oben oder lass sie weg.");
      last ??= "package";
    } else if (part.kind === SyntaxKind.ImportDecl) {
      if (last === "class") report(part, "JLS §7.5", "'import' steht vor allen Klassen.", "Verschiebe die Zeile an den Anfang der Datei.");
      else if (semicolon !== null) report(semicolon, "JLS §7.3", "Dieses Semikolon ist zu viel.", "Lass es weg.");
      semicolon = null;
      last = last === "class" ? "class" : "import";
      checkImport(part, report);
    } else {
      last = "class";
    }
  }
}

/** The types behind `extends`, `implements` and `permits`. */
function checkSuperTypes(node: SyntaxNode, report: Report): void {
  let clause = "";
  let names: string[] = [];
  for (const element of node.allElements()) {
    if (!(element instanceof SyntaxNode)) {
      if (!["extends", "implements", "permits"].includes(element.text)) continue;
      clause = element.text;
      names = [];
      if (clause === "implements" && node.kind === SyntaxKind.InterfaceDecl) {
        report(element, "JLS §9.1.3", "Ein Interface erweitert andere mit 'extends'.", "Schreibe 'extends' statt 'implements'.");
      }
      continue;
    }
    const name = element.text().trim();
    if (element.kind === SyntaxKind.ArrayType || element.kind === SyntaxKind.PrimitiveType) {
      report(element, "JLS §8.1.4", `Hinter '${clause}' muss der Name einer Klasse oder eines Interfaces stehen.`, `'${name}' ist beides nicht.`);
    } else if (element.kind !== SyntaxKind.TypeReference) {
      continue;
    } else if (clause === "extends" && node.kind === SyntaxKind.ClassDecl && names.length > 0) {
      report(element, "JLS §8.1.4", "Eine Klasse kann nur eine Oberklasse haben.", `Lass '${name}' weg oder mache daraus ein Interface und schreibe es hinter 'implements'.`);
    } else if (names.includes(name)) {
      report(element, "JLS §8.1.5", `'${name}' steht hier doppelt.`, "Nenne jeden Namen nur einmal.");
    }
    names.push(name);
    const typeArgs = childOf(element, SyntaxKind.TypeArgumentList);
    if (clause === "permits" && typeArgs !== undefined) {
      report(typeArgs, "JLS §8.1.6", "Hinter 'permits' stehen nur Namen.", `Lass '${typeArgs.text().trim()}' weg.`);
    }
  }
}

function checkMember(node: SyntaxNode, report: Report): void {
  const around = typeAround(node);
  if (node.kind === SyntaxKind.FieldDecl) {
    const voidToken = tokenOf(node, TokenKind.VoidKeyword);
    if (voidToken !== undefined) report(voidToken, "JLS §8.3", "Ein Attribut kann nicht den Typ 'void' haben.", "Nenne den Typ des Wertes, zum Beispiel 'int'.");
    return;
  }
  if (node.kind === SyntaxKind.ConstructorDecl) {
    if (childOf(node, SyntaxKind.ParameterList) === undefined && around?.kind !== SyntaxKind.RecordDecl) {
      report(tokenOf(node, TokenKind.Identifier) ?? node, "JLS §8.8", "Hinter dem Namen des Konstruktors fehlen runde Klammern.", "Schreibe '()', wenn er keine Parameter hat.");
    }
    return;
  }
  const modifiers = childOf(node, SyntaxKind.ModifierList)?.tokens().map((t) => t.text) ?? [];
  const defaultValue = tokenOf(node, TokenKind.DefaultKeyword);
  if (defaultValue !== undefined) report(defaultValue, "JLS §9.6.2", "'default' ist hinter dieser Methode nicht erlaubt.", "Lass 'default' und den Wert dahinter weg.");
  const body = childOf(node, SyntaxKind.Block);
  if (body === undefined) return;
  const word = modifiers.find((m) => m === "abstract" || m === "native");
  if (word !== undefined) {
    report(body, "JLS §8.4.7", `Eine Methode mit '${word}' hat keinen Inhalt.`, `Lass '${word}' weg, oder schreibe statt der geschweiften Klammern ein Semikolon.`);
  } else if (around?.kind === SyntaxKind.InterfaceDecl && !["default", "static", "private"].some((m) => modifiers.includes(m))) {
    report(body, "JLS §9.4.3", "In einem Interface braucht eine Methode mit Inhalt das Wort 'default'.", "Schreibe 'default' davor, oder ein Semikolon statt der geschweiften Klammern.");
  }
}

/** `void f(A this)` only names the object itself. Java allows it as first parameter of an object method (JLS §8.4). */
function checkReceiver(node: SyntaxNode, report: Report): void {
  const self = tokenOf(node, TokenKind.ThisKeyword);
  if (self === undefined) return;
  const method = node.parent?.parent;
  const className = method && typeAround(method)?.tokens().find((t) => t.kind === TokenKind.Identifier && t.text !== "record")?.text;
  const [type, ...others] = node.children();
  const isAllowed =
    method?.kind === SyntaxKind.MethodDecl &&
    !childOf(method, SyntaxKind.ModifierList)?.tokens().some((t) => t.kind === TokenKind.StaticKeyword) &&
    node.parent!.children()[0] === node &&
    others.length === 0 &&
    node.tokens().length === 1 &&
    type?.tokens().at(-1)?.text === className;
  if (!isAllowed) report(self, "JLS §8.4", "'this' ist kein Name für einen Parameter.", "Gib dem Parameter einen anderen Namen oder lass ihn weg.");
}

function checkTypeParameters(node: SyntaxNode, report: Report): void {
  const names = node.children().map((c) => tokenOf(c, TokenKind.Identifier));
  if (names.length === 0) report(node, "JLS §8.1.2", "In den spitzen Klammern fehlt ein Name.", "Schreibe zum Beispiel '<T>' oder lass die Klammern weg.");
  names.forEach((name, i) => {
    if (name === undefined || names.findIndex((n) => n?.text === name.text) === i) return;
    report(name, "JLS §8.1.2", `Den Typparameter '${name.text}' gibt es hier schon.`, "Gib jedem einen eigenen Namen.");
  });
}

// ---------------------------------------------------------------------------
// Statements and expressions
// ---------------------------------------------------------------------------

/** `if (x) int y = 1;`: nothing could ever use the variable (JLS §14.4.2). */
function checkDeclarationStatement(node: SyntaxNode, report: Report): void {
  const parent = node.parent;
  if (parent === null || parent.kind === SyntaxKind.Block || parent.kind === SyntaxKind.CompilationUnit) return;
  const elements = parent.allElements();
  const before = elements[elements.indexOf(node) - 1];
  if (parent.kind === SyntaxKind.ForStmt && !(before instanceof SyntaxNode) && before?.kind === TokenKind.LParen) return;
  if (parent.kind === SyntaxKind.SwitchRule && tokenOf(parent, TokenKind.Arrow) === undefined) return;
  report(node, "JLS §14.4.2", "An dieser Stelle kann keine Variable angelegt werden.", "Setze geschweifte Klammern um die Anweisungen, oder lege die Variable vorher an.");
}

function checkArrayCreation(node: SyntaxNode, report: Report): void {
  const elements = node.allElements();
  const list = childOf(node, SyntaxKind.ArrayInitializer);
  let hasEmpty = false;
  let hasSize = false;
  elements.forEach((element, i) => {
    if (element instanceof SyntaxNode || element.kind !== TokenKind.LBracket) return;
    const size = elements[i + 1];
    if (!(size instanceof SyntaxNode)) {
      hasEmpty = true;
      return;
    }
    hasSize = true;
    if (list !== undefined) {
      report(size, "JLS §15.10.1", "Vor einer Liste in geschweiften Klammern steht keine Größe.", "Lass die eckigen Klammern leer. Die Liste legt die Größe fest.");
    } else if (hasEmpty) {
      report(size, "JLS §15.10.1", "Vor dieser Größe fehlt eine andere.", "Bei einem Array aus Arrays steht die Größe immer zuerst in den vorderen Klammern.");
    }
  });
  if (list === undefined && !hasSize) {
    report(node, "JLS §15.10.1", "Hier fehlt die Größe des Arrays.", "Schreibe eine Zahl in die eckigen Klammern oder die Werte in geschweiften Klammern dahinter.");
  }
}

function checkCaseLabel(node: SyntaxNode, report: Report): void {
  const guard = node.tokens().find((t) => t.text === "when");
  if (guard === undefined || childOf(node, SyntaxKind.TypePattern) !== undefined) return;
  report(guard, "JLS §14.11.1", "'when' passt nicht zu einem festen Wert.", "Trenne mehrere Werte mit einem Komma, oder prüfe die Bedingung hinter dem Fall mit 'if'.");
}

/** The types in `list.<String>get(0)` and `new <String>Box()` belong to a call and are never `?`. */
function checkMethodTypeArguments(node: SyntaxNode, report: Report): void {
  const owner = node.parent;
  const isMember = owner?.kind === SyntaxKind.MemberAccessExpr;
  if (!isMember && owner?.kind !== SyntaxKind.NewExpr) return;
  const isCall = !isMember || (owner.parent?.kind === SyntaxKind.CallExpr && owner.parent.children()[0] === owner);
  if (!isCall) {
    report(node, "JLS §15.12", "Spitze Klammern stehen hinter einem Punkt nur vor einer Methode.", `Lass '${node.text().trim()}' weg.`);
  } else if (node.children().length === 0 || node.children().some((c) => c.kind === SyntaxKind.WildcardType)) {
    report(node, "JLS §15.12", "In diesen spitzen Klammern müssen feste Typen stehen.", `Nenne einen Typ, oder lass '${node.text().trim()}' weg.`);
  }
}

/** `f(1, )`: Java allows a comma at the end only in braces. */
function checkLastComma(node: SyntaxNode, report: Report): void {
  const elements = node.allElements();
  const lastEntry = elements.findLastIndex((e) => e instanceof SyntaxNode);
  const comma = elements[lastEntry + 1];
  if (comma !== undefined && !(comma instanceof SyntaxNode) && comma.kind === TokenKind.Comma) report(comma, "JLS §15.12", "Hinter dem Komma fehlt etwas.", "Ergänze den nächsten Eintrag oder lass das Komma weg.");
}

/** Everything in the file `root` that has a form Java does not allow. */
export function findSyntaxProblems(root: SyntaxNode): readonly StructureProblem[] {
  const problems: StructureProblem[] = [];
  const visit = (node: SyntaxNode): void => {
    const report: Report = ({ span }, jlsRef, headline, message) => {
      problems.push({ span, nodeId: node.id, headline, message, jlsRef });
    };
    switch (node.kind) {
      case SyntaxKind.CompilationUnit:
        checkFile(node, report);
        break;
      case SyntaxKind.ClassDecl:
      case SyntaxKind.InterfaceDecl:
      case SyntaxKind.RecordDecl:
      case SyntaxKind.EnumDecl:
        checkSuperTypes(node, report);
        break;
      case SyntaxKind.ModifierList:
        checkModifiers(node, report);
        break;
      case SyntaxKind.Annotation:
        checkAnnotation(node, report);
        break;
      case SyntaxKind.FieldDecl:
      case SyntaxKind.MethodDecl:
      case SyntaxKind.ConstructorDecl:
        checkMember(node, report);
        break;
      case SyntaxKind.Parameter:
        checkReceiver(node, report);
        break;
      case SyntaxKind.TypeParameterList:
        checkTypeParameters(node, report);
        checkLastComma(node, report);
        break;
      case SyntaxKind.TypeArgumentList:
        checkMethodTypeArguments(node, report);
        checkLastComma(node, report);
        break;
      case SyntaxKind.ParameterList:
      case SyntaxKind.RecordHeader:
      case SyntaxKind.ArgumentList:
      case SyntaxKind.AnnotationArgumentList:
        checkLastComma(node, report);
        break;
      case SyntaxKind.LocalVarDeclStmt:
        checkDeclarationStatement(node, report);
        break;
      case SyntaxKind.ArrayCreationExpr:
        checkArrayCreation(node, report);
        break;
      case SyntaxKind.SwitchLabel:
        checkCaseLabel(node, report);
        break;
    }
    for (const child of node.children()) visit(child);
  };
  visit(root);
  return problems;
}

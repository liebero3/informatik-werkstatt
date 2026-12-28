/**
 * What Java forbids in the declarations of enums, records and constructors (JLS §8.8, §8.9, §8.10)
 * and among the cases of a `switch` (JLS §14.11.1).
 * Only looks at the shape of the code, not at the types of expressions.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types, zero `node:*` imports.
 */

import type { TextSpan } from "../contracts/index.js";
import { SyntaxKind, TokenKind, withoutParentheses, type SyntaxNode, type SyntaxToken } from "../syntax/index.js";
import type { ClassSymbol, ConstructorSymbol, FieldSymbol, ParameterSymbol } from "./analyzer.js";
import { isErrorType, typesEqual, typeToString } from "./types.js";

export interface StructureProblem {
  readonly span: TextSpan;
  readonly nodeId: number;
  readonly headline: string;
  readonly message: string;
  readonly jlsRef: string;
}

/** Methods every enum gets from Java and cannot declare itself (JLS §8.9.2). */
const ENUM_METHODS: ReadonlySet<string> = new Set([
  "values()", "valueOf(String)", "name()", "ordinal()", "equals(Object)", "hashCode()", "clone()", "finalize()", "getDeclaringClass()",
  "describeConstable()",
]);

/** Names of methods that every object has; the method of a component would replace them (JLS §8.10.1). */
const FORBIDDEN_COMPONENTS: ReadonlySet<string> = new Set([
  "clone", "finalize", "getClass", "hashCode", "notify", "notifyAll", "toString", "wait",
]);

/** Words with a meaning of their own that cannot be the name of a class or type parameter (JLS §3.9). */
export const FORBIDDEN_TYPE_NAMES: ReadonlySet<string> = new Set(["var", "yield", "record", "sealed", "permits"]);

function modifierOf(declaration: SyntaxNode, kinds: readonly TokenKind[]): SyntaxToken | undefined {
  return declaration
    .children()
    .find((c) => c.kind === SyntaxKind.ModifierList)
    ?.tokens()
    .find((t) => kinds.includes(t.kind));
}

function signatureOf(name: string, params: readonly ParameterSymbol[]): string {
  return `${name}(${params.map((p) => typeToString(p.type)).join(", ")})`;
}

/** `this` or `super` if the first statement of the constructor calls another one. */
export function calledConstructor(ctor: ConstructorSymbol): { readonly keyword: "this" | "super"; readonly call: SyntaxNode } | null {
  const call = ctor.bodyNode?.children()[0]?.children()[0];
  const callee = call?.kind === SyntaxKind.CallExpr ? call.children()[0]?.kind : undefined;
  if (call === undefined || (callee !== SyntaxKind.ThisExpr && callee !== SyntaxKind.SuperExpr)) return null;
  return { keyword: callee === SyntaxKind.ThisExpr ? "this" : "super", call };
}

/** Everything wrong with the declaration `node` of `cls`, before Java's own members are added to it. */
export function findDeclarationProblems(cls: ClassSymbol, node: SyntaxNode): readonly StructureProblem[] {
  const problems: StructureProblem[] = [];
  const report = (place: { readonly span: TextSpan; readonly nodeId: number }, jlsRef: string, headline: string, message: string): void => {
    problems.push({ span: place.span, nodeId: place.nodeId, headline, message, jlsRef });
  };
  if (FORBIDDEN_TYPE_NAMES.has(cls.name)) {
    report(cls, "JLS §8.1", `Eine Klasse darf nicht '${cls.name}' heißen.`, "Das Wort hat in Java schon eine Bedeutung. Nimm einen anderen Namen.");
  }
  for (const names of [cls.interfaceNames, cls.permits ?? []]) {
    const twice = names.find((name, i) => names.indexOf(name) !== i);
    if (twice !== undefined) report(cls, "JLS §8.1.5", `'${twice}' steht bei '${cls.name}' doppelt.`, "Nenne jeden Namen nur einmal.");
  }
  for (const ctor of cls.constructors) {
    if (cls.isInterface) {
      report(ctor, "JLS §9.1.4", "Ein Interface hat keinen Konstruktor.", `Von '${cls.name}' gibt es keine eigenen Objekte. Schreibe den Konstruktor in eine Klasse.`);
    }
    if (!cls.isEnum) continue;
    const called = calledConstructor(ctor);
    if (called?.keyword === "super") {
      report(
        { span: called.call.span, nodeId: called.call.id }, "JLS §8.9.2",
        "Der Konstruktor eines Enums darf 'super(...)' nicht aufrufen.", "Java erledigt das selbst. Lass die Zeile weg.",
      );
    }
  }

  if (cls.isEnum) {
    for (const method of cls.methods) {
      const signature = signatureOf(method.name, method.params);
      if (!ENUM_METHODS.has(signature) && ![cls.name, "Object"].some((type) => signature === `compareTo(${type})`)) continue;
      report(method, "JLS §8.9.2", `'${signature}' gibt es in jedem Enum schon.`, "Java erlaubt hier keine eigene Fassung. Gib deiner Methode einen anderen Namen.");
    }
  }
  if (cls.isRecord) findRecordProblems(cls, node, report);
  return problems;
}

/** Only the classes that a `sealed` class names may extend it (JLS §8.1.1.2, §8.1.6). */
export function findSealedProblems(cls: ClassSymbol, classes: ReadonlyMap<string, ClassSymbol>): readonly StructureProblem[] {
  const problems: StructureProblem[] = [];
  const report = (headline: string, message: string): void => {
    problems.push({ span: cls.span, nodeId: cls.nodeId, headline, message, jlsRef: "JLS §8.1.1.2" });
  };
  const isBelow = (sub: ClassSymbol | undefined, sup: string): boolean =>
    sub !== undefined && (sub.superClassName === sup || sub.interfaceNames.includes(sup));
  // Without `permits`, these are the subclasses in the same file.
  const permittedBy = (sealed: ClassSymbol): readonly string[] =>
    sealed.permits ?? [...classes.values()].filter((c) => c.uri === sealed.uri && isBelow(c, sealed.name)).map((c) => c.name);

  if (cls.openness !== "sealed" && cls.permits) report(`Vor '${cls.name}' fehlt 'sealed'.`, "'permits' gibt es nur zusammen mit 'sealed'.");
  if (cls.openness === "sealed") {
    if (permittedBy(cls).length === 0) report(`'${cls.name}' braucht mindestens eine Unterklasse.`, "Mit 'sealed' muss in derselben Datei oder hinter 'permits' eine stehen.");
    for (const name of cls.permits ?? []) {
      if (classes.has(name) && isBelow(classes.get(name), cls.name)) continue;
      report(`'${name}' hinter 'permits' erbt nicht von '${cls.name}'.`, `Dort stehen nur Klassen und Interfaces, die '${cls.name}' direkt erweitern.`);
    }
  }

  const sealedTypes = [cls.superClassName ?? "", ...cls.interfaceNames].flatMap((name) => classes.get(name) ?? []).filter((c) => c.openness === "sealed");
  for (const sealed of sealedTypes) {
    if (permittedBy(sealed).includes(cls.name)) continue;
    report(`'${cls.name}' darf '${sealed.name}' nicht erweitern.`, `'${sealed.name}' ist 'sealed'. Nenne '${cls.name}' dort hinter 'permits'.`);
  }
  const isClosed = cls.isFinal || cls.isEnum === true || Boolean(cls.openness);
  if (sealedTypes.length > 0 && !isClosed) {
    const words = cls.isInterface ? "'sealed' oder 'non-sealed'" : "'final', 'sealed' oder 'non-sealed'";
    report(`Vor '${cls.name}' fehlt ${words}.`, `'${sealedTypes[0]!.name}' ist 'sealed'. Seine Unterklassen legen fest, ob es weitere geben darf.`);
  }
  if (cls.openness === "non-sealed" && sealedTypes.length === 0) {
    report(`'non-sealed' passt nicht zu '${cls.name}'.`, "Das Wort gibt es nur bei Unterklassen einer Klasse mit 'sealed'. Lass es weg.");
  }
  return problems;
}

function findRecordProblems(
  cls: ClassSymbol,
  node: SyntaxNode,
  report: (place: { readonly span: TextSpan; readonly nodeId: number }, jlsRef: string, headline: string, message: string) => void,
): void {
  const components = cls.recordComponents ?? [];
  for (const component of components) {
    if (!FORBIDDEN_COMPONENTS.has(component.name)) continue;
    report(
      { span: component.span, nodeId: cls.nodeId }, "JLS §8.10.1",
      `Eine Komponente eines Records darf nicht '${component.name}' heißen.`, "So heißt schon eine Methode, die jedes Objekt hat. Wähle einen anderen Namen.",
    );
  }
  const componentFields = new Set(components.map((c) => c.name));
  for (const field of cls.fields.values()) {
    if (field.isStatic || componentFields.has(field.name)) continue;
    report(
      field, "JLS §8.10.3", `Ein Record kann kein eigenes Attribut '${field.name}' haben.`,
      `Schreibe '${field.name}' als Komponente in die Klammern hinter '${cls.name}', oder setze 'static' davor.`,
    );
  }

  for (const component of components) {
    const accessor = cls.methods.find((m) => m.name === component.name && m.params.length === 0);
    if (accessor === undefined) continue;
    const type = typeToString(component.type);
    const fits = isErrorType(accessor.returnType) || isErrorType(component.type) || typesEqual(accessor.returnType, component.type);
    if (accessor.visibility === "public" && !accessor.isStatic && fits) continue;
    report(
      accessor, "JLS §8.10.3", `Die Methode '${accessor.name}()' passt nicht zur Komponente '${component.name}'.`,
      `Sie liefert den Wert der Komponente. Schreibe: public ${type} ${component.name}() { ... }`,
    );
  }

  /** From the least to the most visible; `undefined` stands for no word at all. */
  const visibilities: readonly (TokenKind | undefined)[] = [TokenKind.PrivateKeyword, undefined, TokenKind.ProtectedKeyword, TokenKind.PublicKeyword];
  const visibilityOf = (declaration: SyntaxNode): number =>
    visibilities.indexOf(modifierOf(declaration, visibilities.filter((v) => v !== undefined))?.kind);
  for (const ctor of cls.constructors) {
    const declaration = ctor.bodyNode?.parent;
    if (declaration === undefined || declaration === null) continue;
    const called = calledConstructor(ctor);
    const isCanonical = ctor.params.length === components.length && ctor.params.every((p, i) => typesEqual(p.type, components[i]!.type));
    const names = components.map((c) => c.name).join(", ");
    if (!isCanonical) {
      if (called?.keyword === "this") continue;
      report(
        ctor, "JLS §8.10.4", `Dieser Konstruktor von '${cls.name}' muss mit 'this(...)' beginnen.`,
        `Nur der Konstruktor mit allen Komponenten (${names}) speichert die Werte. Rufe ihn in der ersten Zeile mit 'this(...)' auf.`,
      );
      continue;
    }
    if (called !== null) {
      report(
        { span: called.call.span, nodeId: called.call.id }, "JLS §8.10.4",
        `Der Konstruktor mit allen Komponenten darf '${called.keyword}(...)' nicht aufrufen.`, "Er speichert die Werte selbst. Lass die Zeile weg.",
      );
    }
    if (ctor.params.some((p, i) => p.name !== components[i]!.name)) {
      report(
        ctor, "JLS §8.10.4.1", `Die Parameter müssen hier so heißen wie die Komponenten von '${cls.name}'.`, `Nenne sie in dieser Reihenfolge: ${names}.`,
      );
    }
    if (visibilityOf(declaration) < visibilityOf(node)) {
      report(
        ctor, "JLS §8.10.4", `Der Konstruktor darf nicht weniger sichtbar sein als '${cls.name}' selbst.`, "Setze dasselbe Wort davor wie vor 'record'.",
      );
    }
  }
}

/** What is wrong with a local variable whose type is `var` (JLS §14.4.1). `typeNode` may also be `var[]`. */
export function findVarProblem(declaration: SyntaxNode, typeNode: SyntaxNode): StructureProblem | null {
  const report = (place: SyntaxNode | SyntaxToken, headline: string, message: string): StructureProblem => {
    return { span: place.span, nodeId: declaration.id, headline, message, jlsRef: "JLS §14.4.1" };
  };
  const declarators = declaration.children().filter((c) => c.kind === SyntaxKind.VariableDeclarator);
  const places = [typeNode, ...declarators, declaration];
  const bracket = places.flatMap((n) => n.tokens()).find((t) => t.kind === TokenKind.LBracket);
  if (bracket !== undefined) {
    return report(bracket, "Neben 'var' dürfen keine eckigen Klammern stehen.", "Schreibe nur 'var x = ...' oder nenne den Typ, zum Beispiel 'int[] x = ...'.");
  }
  if (declarators.length > 1) {
    return report(declarators[1]!, "Mit 'var' kannst du nur eine Variable auf einmal anlegen.", "Lege jede Variable für sich an oder nenne den Typ, zum Beispiel 'int a = 1, b = 2'.");
  }
  const list = declarators[0]?.children().find((c) => c.kind === SyntaxKind.ArrayInitializer);
  if (list === undefined) return null;
  return report(list, "Bei 'var' muss vor der Liste in geschweiften Klammern der Typ stehen.", "Schreibe zum Beispiel 'int[] x = {1, 2}' oder 'var x = new int[] {1, 2}'.");
}

/** `keyOf` gives what a `case` stands for as text, `null` if that is not known. */
export function findSwitchProblems(switchBlock: SyntaxNode, keyOf: (caseExpr: SyntaxNode) => string | null): readonly StructureProblem[] {
  const problems: StructureProblem[] = [];
  const report = (node: SyntaxNode, headline: string, message: string): void => {
    problems.push({ span: node.span, nodeId: node.id, headline, message, jlsRef: "JLS §14.11.1" });
  };
  const seen = new Set<string>();
  let hasDefault = false;
  let isArrow: boolean | undefined;
  for (const [i, rule] of switchBlock.children().entries()) {
    const label = rule.children().find((c) => c.kind === SyntaxKind.SwitchLabel);
    if (label === undefined) {
      if (i === 0) report(rule, "Diese Anweisung gehört zu keinem Fall.", "In 'switch' steht jede Anweisung hinter einem 'case' oder 'default'.");
      if (isArrow) report(rule, "Hinter '->' steht nur eine Anweisung.", "Setze geschweifte Klammern um mehrere Anweisungen. Ein einzelnes Semikolon kannst du weglassen.");
      continue;
    }
    const hasArrow = rule.tokens().some((t) => t.kind === TokenKind.Arrow);
    isArrow ??= hasArrow;
    if (hasArrow !== isArrow) {
      report(label, "':' und '->' dürfen in einem 'switch' nicht gemischt sein.", "Schreibe hinter jeden Fall dasselbe Zeichen, entweder ':' oder '->'.");
      break;
    }
    const words = label.tokens().map((t) => t.kind);
    if (words.includes(TokenKind.DefaultKeyword)) {
      if (words.includes(TokenKind.CaseKeyword)) report(label, "'default' steht ohne 'case'.", "Schreibe nur 'default' für alle übrigen Werte.");
      if (hasDefault) report(label, "'default' gibt es in diesem 'switch' schon.", "Fasse beide Fälle zu einem zusammen.");
      hasDefault = true;
    }
    for (const caseExpr of label.children()) {
      const key = keyOf(caseExpr);
      if (key !== null && seen.has(key)) {
        report(caseExpr, `Den Fall '${key}' gibt es in diesem 'switch' schon.`, "Jeder Wert darf nur einmal hinter 'case' stehen.");
      }
      if (key !== null) seen.add(key);
    }
  }
  return problems;
}

/** `x` or `this.x`: only so may a constructor name the `final` field it gives a value (JLS §16). */
export function isOwnName(target: SyntaxNode): boolean {
  if (target.kind === SyntaxKind.IdentifierExpr) return true;
  return target.kind === SyntaxKind.MemberAccessExpr && withoutParentheses(target.children()[0]!).kind === SyntaxKind.ThisExpr;
}

type FieldLookup = (name: SyntaxNode) => FieldSymbol | null;

/** Whether `code` contains `x = ...` or `this.x = ...` for the field `x`. */
function assignsField(code: SyntaxNode, field: FieldSymbol, fieldOf: FieldLookup): boolean {
  if (code.kind === SyntaxKind.AssignmentExpr && code.tokens()[0]?.kind === TokenKind.Assign) {
    const target = withoutParentheses(code.children()[0]!);
    if (isOwnName(target) && fieldOf(target) === field) return true;
  }
  return code.children().some((c) => assignsField(c, field, fieldOf));
}

function contains(code: SyntaxNode, kind: SyntaxKind): boolean {
  return code.kind === kind || code.children().some((c) => contains(c, kind));
}

/**
 * `final` fields that nothing gives a value, together with the constructor that forgets it. Whether
 * a value comes on every path through the code is not checked (JLS §8.3.1.2). `fieldOf` gives the
 * field a name in the code stands for.
 */
export function findFieldsWithoutValue(
  cls: ClassSymbol,
  fieldOf: FieldLookup,
): readonly { readonly field: FieldSymbol; readonly ctor: ConstructorSymbol | null }[] {
  const constants = new Set(cls.enumConstants?.map((c) => c.name));
  const components = new Set(cls.recordComponents?.map((c) => c.name));
  return [...cls.fields.values()].flatMap((field) => {
    if (!field.isFinal || field.initializerNode !== null || constants.has(field.name) || (cls.isEnum === true && field.name.startsWith("$"))) return [];
    const isSet = cls.initializers.some(
      ({ isStatic, code }) => isStatic === field.isStatic && code.kind === "block" && assignsField(code.blockNode, field, fieldOf),
    );
    if (isSet) return [];
    if (field.isStatic) return [{ field, ctor: null }];
    return cls.constructors
      .filter(({ bodyNode, isCompactRecordCtor }) => {
        // Java stores the components itself.
        if (components.has(field.name) && (bodyNode === null || isCompactRecordCtor === true)) return false;
        return bodyNode === null || !(assignsField(bodyNode, field, fieldOf) || contains(bodyNode, SyntaxKind.ThrowStmt));
      })
      .filter((ctor) => calledConstructor(ctor)?.keyword !== "this")
      .slice(0, 1)
      .map((ctor) => ({ field, ctor: ctor.bodyNode === null ? null : ctor }));
  });
}

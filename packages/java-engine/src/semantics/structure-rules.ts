/**
 * What Java forbids in the declarations of enums, records and constructors (JLS §8.8, §8.9, §8.10)
 * and among the cases of a `switch` (JLS §14.11.1).
 * Only looks at the shape of the code, not at the types of expressions.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types, zero `node:*` imports.
 */

import type { TextSpan } from "../contracts/index.js";
import { SyntaxKind, SyntaxNode, TokenKind, withoutParentheses, type SyntaxToken } from "../syntax/index.js";
import type { ClassSymbol, ConstructorSymbol, FieldSymbol, ParameterSymbol } from "./analyzer.js";
import type { ConstantValue } from "./constant-expressions.js";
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
      const isInEnum = ENUM_METHODS.has(signature) || [cls.name, "Object"].some((type) => signature === `compareTo(${type})`);
      if (method.syntheticKind !== undefined || !isInEnum) continue;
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

/** What the analyzer knows about the code of a class. */
export interface CodeLookup {
  /** The field that a name stands for. */
  fieldOf(name: SyntaxNode): FieldSymbol | null;
  /** The value of a condition if it is constant, otherwise `null`. */
  constantOf(condition: SyntaxNode): ConstantValue | null;
  /** Whether only a jump leaves the loop. */
  isEndlessLoop(loop: SyntaxNode): boolean;
}

/** Whether `code` contains `x = ...` or `this.x = ...` for the field `x`. */
function assignsField(code: SyntaxNode, field: FieldSymbol, lookup: CodeLookup): boolean {
  // It runs later, so it cannot give a `final` field its value.
  if (code.kind === SyntaxKind.LambdaExpr) return false;
  if (code.kind === SyntaxKind.AssignmentExpr && code.tokens()[0]?.kind === TokenKind.Assign) {
    const target = withoutParentheses(code.children()[0]!);
    if (isOwnName(target) && lookup.fieldOf(target) === field) return true;
  }
  return code.children().some((c) => assignsField(c, field, lookup));
}

/** What runs even if the body never does: without the update of `for (init; condition; update)`. */
function partsBeforeFirstPass(loop: SyntaxNode): readonly SyntaxNode[] {
  if (loop.kind !== SyntaxKind.ForStmt) return loop.children().slice(0, -1);
  const elements = loop.allElements();
  const semicolons = elements.flatMap((e, i) => (e.kind === TokenKind.Semicolon ? [i] : []));
  return elements.slice(0, semicolons[1]).filter((e) => e instanceof SyntaxNode);
}

/**
 * How execution can leave `code` without having set `field`: "next" for the code behind it,
 * otherwise the jump, e.g. "return" or "break outer". `throw` needs no value (JLS §16).
 * An assignment anywhere in an expression counts, even behind `&&`. `labels`: those of `code` itself.
 */
function waysWithoutValue(
  code: SyntaxNode | undefined,
  field: FieldSymbol,
  lookup: CodeLookup,
  labels: readonly string[] = [],
): ReadonlySet<string> {
  if (code === undefined) return new Set(["next"]);
  const parts = code.children();
  const waysOf = (...nodes: readonly (SyntaxNode | undefined)[]): Set<string> =>
    new Set(nodes.flatMap((node) => [...waysWithoutValue(node, field, lookup)]));
  const inOrder = (nodes: readonly SyntaxNode[]): Set<string> => {
    const ways = new Set<string>(["next"]);
    for (const node of nodes) {
      ways.delete("next");
      for (const way of waysWithoutValue(node, field, lookup)) ways.add(way);
      if (!ways.has("next")) break;
    }
    return ways;
  };
  /** The jump `way` ends here; the code behind goes on. */
  const end = (ways: Set<string>, way: string): Set<string> => (ways.delete(way) ? ways.add("next") : ways);

  switch (code.kind) {
    case SyntaxKind.ThrowStmt:
      return new Set();
    case SyntaxKind.ReturnStmt:
      return new Set(["return"]);
    case SyntaxKind.BreakStmt:
    case SyntaxKind.ContinueStmt:
      return new Set([code.tokens().filter((t) => t.kind !== TokenKind.Semicolon).map((t) => t.text).join(" ")]);
    case SyntaxKind.Block:
    case SyntaxKind.SynchronizedStmt:
      return inOrder(parts);
    case SyntaxKind.LabeledStmt: {
      const label = code.tokens()[0]!.text;
      return end(new Set(waysWithoutValue(parts[0], field, lookup, [...labels, label])), `break ${label}`);
    }
    case SyntaxKind.IfStmt: {
      if (assignsField(parts[0]!, field, lookup)) return new Set();
      const constant = lookup.constantOf(parts[0]!)?.value;
      if (constant === true) return waysOf(parts[1]);
      return constant === false ? waysOf(parts[2]) : waysOf(parts[1], parts[2]);
    }
    case SyntaxKind.WhileStmt:
    case SyntaxKind.DoWhileStmt:
    case SyntaxKind.ForStmt:
    case SyntaxKind.EnhancedForStmt: {
      const isDo = code.kind === SyntaxKind.DoWhileStmt;
      const body = isDo ? parts[0] : parts.at(-1);
      if (!isDo && partsBeforeFirstPass(code).some((part) => assignsField(part, field, lookup))) return new Set();
      const ways = waysOf(body);
      for (const jump of ["continue", ...labels.map((label) => `continue ${label}`)]) end(ways, jump);
      // Behind the loop, after the condition was false.
      const isLeftAtCondition =
        (code.kind === SyntaxKind.EnhancedForStmt || !lookup.isEndlessLoop(code)) &&
        (!isDo || (ways.has("next") && !assignsField(parts[1]!, field, lookup)));
      ways.delete("next");
      if (isLeftAtCondition) ways.add("next");
      return end(ways, "break");
    }
    case SyntaxKind.SwitchStmt: {
      if (assignsField(parts[0]!, field, lookup)) return new Set();
      const rules = parts[1]?.children() ?? [];
      const ways = new Set<string>();
      let hasDefault = false;
      rules.forEach((rule, i) => {
        const label = rule.children().find((c) => c.kind === SyntaxKind.SwitchLabel);
        hasDefault ||= label?.tokens().some((t) => t.kind === TokenKind.DefaultKeyword) === true;
        const waysOfRule = inOrder(rule.children().filter((c) => c !== label));
        // Behind `case 1:` the next case follows.
        const goesOn = i < rules.length - 1 && !rule.tokens().some((t) => t.kind === TokenKind.Arrow);
        if (goesOn) waysOfRule.delete("next");
        for (const way of waysOfRule) ways.add(way);
      });
      if (!hasDefault) ways.add("next");
      return end(ways, "break");
    }
    case SyntaxKind.TryStmt: {
      const last = parts.find((c) => c.kind === SyntaxKind.FinallyClause);
      const ways = last === undefined ? new Set(["next"]) : waysOf(last.children()[0]);
      // All ways out of `try` lead through `finally`.
      if (!ways.delete("next")) return ways;
      const blocks = parts.filter((c) => c !== last).map((c) => (c.kind === SyntaxKind.CatchClause ? c.children().at(-1) : c));
      return new Set([...ways, ...waysOf(...blocks)]);
    }
    default:
      return new Set(assignsField(code, field, lookup) ? [] : ["next"]);
  }
}

/** `final` fields without a value, together with a constructor that can end without setting it (JLS §8.3.1.2). */
export function findFieldsWithoutValue(
  cls: ClassSymbol,
  lookup: CodeLookup,
): readonly { readonly field: FieldSymbol; readonly ctor: ConstructorSymbol | null }[] {
  const constants = new Set(cls.enumConstants?.map((c) => c.name));
  const components = new Set(cls.recordComponents?.map((c) => c.name));
  return [...cls.fields.values()].flatMap((field) => {
    if (!field.isFinal || field.initializerNode !== null || constants.has(field.name) || (cls.isEnum === true && field.name.startsWith("$"))) return [];
    const isSet = cls.initializers.some(
      ({ isStatic, code }) => isStatic === field.isStatic && code.kind === "block" && assignsField(code.blockNode, field, lookup),
    );
    if (isSet) return [];
    if (field.isStatic) return [{ field, ctor: null }];
    return cls.constructors
      .filter(({ bodyNode, isCompactRecordCtor }) => {
        // Java stores the components itself.
        if (components.has(field.name) && (bodyNode === null || isCompactRecordCtor === true)) return false;
        const ways = waysWithoutValue(bodyNode ?? undefined, field, lookup);
        return ways.has("next") || ways.has("return");
      })
      .filter((ctor) => calledConstructor(ctor)?.keyword !== "this")
      .slice(0, 1)
      .map((ctor) => ({ field, ctor: ctor.bodyNode === null ? null : ctor }));
  });
}

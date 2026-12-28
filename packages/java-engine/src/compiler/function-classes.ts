/**
 * Every lambda expression and method reference becomes an object of a class of its own that
 * implements the interface. Its fields hold what the function uses from outside.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types, zero `node:*` imports.
 */

import type { FileUri } from "../contracts/index.js";
import {
  capturesOf,
  makeNodeKey,
  type ClassSymbol,
  type FieldSymbol,
  type FunctionSymbol,
  type JavaType,
  type LocalVarSymbol,
  type MethodSymbol,
  type SemanticModel,
} from "../semantics/index.js";
import { SyntaxKind, SyntaxNode } from "../syntax/index.js";

/** Field for the object the function belongs to. */
const THIS_FIELD = "this";
/** Field for the object in front of `::`. */
const RECEIVER_FIELD = "object";
/** Static field for the only object of a function that uses nothing from outside. */
export const SHARED_FUNCTION_FIELD = "$shared";

export interface CapturedVariable {
  readonly field: FieldSymbol;
  readonly variable: LocalVarSymbol;
}

export interface FunctionClass {
  readonly cls: ClassSymbol;
  readonly method: MethodSymbol;
  readonly fn: FunctionSymbol;
  readonly node: SyntaxNode;
  /** Class the function is written in, and the file. */
  readonly owner: ClassSymbol;
  readonly uri: FileUri;
  readonly variables: readonly CapturedVariable[];
  readonly thisField: FieldSymbol | null;
  /** Where all calls get the same object. */
  readonly sharedField: FieldSymbol | null;
  /** As in a stack trace: `lambda$main$0`. Most method references do not show up there. */
  readonly traceName: string | null;
}

export interface FunctionClasses {
  /** By the node key of the lambda expression or method reference. */
  readonly byNode: ReadonlyMap<string, FunctionClass>;
  readonly byClassName: ReadonlyMap<string, FunctionClass>;
}

interface Member {
  /** `Main.main`; the name of the function starts with it. */
  readonly name: string;
  readonly traceName: string;
  readonly root: SyntaxNode;
  /** Name in stack traces for method references. */
  readonly referenceName: string;
}

function membersOf(cls: ClassSymbol): readonly Member[] {
  const member = (name: string, traceName: string, root: SyntaxNode | null, referenceName = traceName): Member[] =>
    root === null ? [] : [{ name: `${cls.name}.${name}`, traceName, root, referenceName }];
  return [
    ...(cls.enumConstants ?? []).flatMap((ec) => member("<clinit>", "static", ec.argListNode)),
    ...cls.initializers.flatMap(({ isStatic, code }) => {
      const [name, traceName] = isStatic ? (["<clinit>", "static"] as const) : (["<init>", "new"] as const);
      return code.kind === "block"
        ? member(name, traceName, code.blockNode)
        : member(name, traceName, code.valueNode, code.field.name);
    }),
    ...cls.constructors.flatMap((c) => member("<init>", "new", c.bodyNode)),
    ...cls.methods.flatMap((m) => member(m.name, m.name, m.bodyNode)),
  ].sort((a, b) => a.root.span.from - b.root.span.from);
}

export function collectFunctionClasses(model: SemanticModel): FunctionClasses {
  const byNode = new Map<string, FunctionClass>();
  const byClassName = new Map<string, FunctionClass>();
  const keys = [...model.resolvedSymbols].filter(([, symbol]) => symbol.kind === "function").map(([key]) => key);
  const uris = new Set(keys.map((key) => key.slice(0, key.lastIndexOf("#"))));
  if (uris.size === 0) return { byNode, byClassName };

  for (const owner of model.classes.values()) {
    if (!uris.has(owner.uri)) continue;
    const lineIndex = model.files.find((f) => f.uri === owner.uri)!.parseResult.lineIndex;
    const isLibrary = owner.uri.startsWith("stdlib:");
    /** Java counts the functions of all methods with the same name together. */
    const counts = new Map<string, number>();
    const visit = (node: SyntaxNode, member: Member): void => {
      const symbol = model.resolvedSymbols.get(makeNodeKey(owner.uri, node.id));
      if (symbol?.kind === "function") {
        const fn = symbol.symbol;
        const isInTrace = fn.isLambda || isTranslatedAsLambda(model, fn, node);
        const place = fn.isLambda ? member.traceName : member.referenceName;
        const count = counts.get(place) ?? 0;
        if (isInTrace) counts.set(place, count + 1);
        const line = isLibrary ? 0 : lineIndex.offsetToLineCol(node.span.from).line;
        const created = createClass(model, owner, node, fn, {
          className: functionClassName(owner.name, line, byClassName),
          methodId: `${member.name}.<lambda>(${byClassName.size})`,
          traceName: isInTrace ? `lambda$${place}$${count}` : null,
        });
        byNode.set(makeNodeKey(owner.uri, node.id), created);
        byClassName.set(created.cls.name, created);
      }
      for (const child of node.children()) visit(child, member);
    };
    for (const member of membersOf(owner)) visit(member.root, member);
  }
  return { byNode, byClassName };
}

/** `Main$$Lambda/5` for one in line 5; a second one in the same line is `Main$$Lambda/5.2`. */
function functionClassName(owner: string, line: number, known: ReadonlyMap<string, unknown>): string {
  const name = `${owner}$$Lambda/${line}`;
  for (let i = 1; ; i++) {
    const candidate = i === 1 ? name : `${name}.${i}`;
    if (!known.has(candidate)) return candidate;
  }
}

/** Line of the function a class like `Main$$Lambda/5` stands for, 0 in the library; `null` for all other classes. */
export function functionLineOf(className: string): number | null {
  const line = /\$\$Lambda\/(\d+)(?:\.\d+)?$/.exec(className)?.[1];
  return line === undefined ? null : Number(line);
}

/** `javac` writes a method of its own for these method references, which stack traces show. */
function isTranslatedAsLambda(model: SemanticModel, fn: FunctionSymbol, node: SyntaxNode): boolean {
  if (fn.body.kind === SyntaxKind.ArrayCreationExpr || node.children()[0]?.kind === SyntaxKind.SuperExpr) return true;
  const call = model.resolvedSymbols.get(makeNodeKey(fn.uri, fn.body.id));
  return (call?.kind === "method" || call?.kind === "constructor") && call.packed !== undefined;
}

function createClass(
  model: SemanticModel,
  owner: ClassSymbol,
  node: SyntaxNode,
  fn: FunctionSymbol,
  names: { readonly className: string; readonly methodId: string; readonly traceName: string | null },
): FunctionClass {
  const { className } = names;
  const place = { uri: owner.uri, nodeId: node.id, span: node.span };
  const fields = new Map<string, FieldSymbol>();
  const addField = (name: string, type: JavaType, isStatic = false): FieldSymbol => {
    const field = { className, name, type, isStatic, isFinal: true, initializerNode: null, ...place };
    fields.set(name, field);
    return field;
  };
  const { variables, usesThis } = capturesOf(node, fn, (uri, id) => model.resolvedSymbols.get(makeNodeKey(uri, id)));
  const thisField = usesThis ? addField(THIS_FIELD, { kind: "class", name: owner.name }) : null;
  const captured = variables.map((variable) => ({ variable, field: addField(variable.name, variable.type) }));
  if (fn.receiver !== undefined) {
    const { symbol } = fn.receiver;
    captured.push({ variable: symbol, field: addField(RECEIVER_FIELD, symbol.type) });
  }
  const sharedField = fields.size === 0 ? addField(SHARED_FUNCTION_FIELD, fn.interfaceType, true) : null;
  const method: MethodSymbol = {
    id: names.methodId,
    className,
    name: fn.method.name,
    returnType: fn.returnType,
    params: fn.params.map(({ name, isFinal, span }, i) => ({ name, isFinal, span, type: fn.methodParams[i]! })),
    isStatic: false,
    annotations: [],
    bodyNode: fn.body,
    ...place,
  };
  const { interfaceType } = fn;
  const cls: ClassSymbol = {
    name: className,
    isInterface: false,
    isFinal: true,
    superClassName: null,
    interfaceNames: [interfaceType.name],
    superTypeArgs: new Map(interfaceType.typeArgs === undefined ? [] : [[interfaceType.name, interfaceType.typeArgs]]),
    typeParams: [],
    allTypeParams: [],
    isCompactImplicit: false,
    fields,
    initializers: [],
    constructors: [],
    methods: [method],
    hasCyclicInheritance: false,
    ...place,
  };
  return {
    cls, method, fn, node, owner, uri: owner.uri, variables: captured, thisField, sharedField, traceName: names.traceName,
  };
}

/** The program with the classes of its functions, which only exist while it is compiled. */
export function withFunctionClasses(model: SemanticModel, { byClassName }: FunctionClasses): SemanticModel {
  if (byClassName.size === 0) return model;
  const classes = new Map(model.classes);
  for (const { cls } of byClassName.values()) classes.set(cls.name, cls);
  return {
    ...model,
    classes,
    isSubtype: (sub, sup) => sub === sup || model.isSubtype(byClassName.get(sub)?.fn.interfaceType.name ?? sub, sup),
  };
}

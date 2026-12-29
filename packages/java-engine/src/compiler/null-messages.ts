/**
 * What `getMessage()` of a `NullPointerException` says, e.g.
 * `Cannot invoke "String.length()" because "name" is null` (JEP 358).
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types, zero `node:*` imports.
 */

import type { FileUri } from "../contracts/index.js";
import {
  isWrapperType,
  typeToString,
  type JavaType,
  type MethodSymbol,
  type ResolvedSymbol,
  type SemanticModel,
} from "../semantics/index.js";
import { SyntaxKind, TokenKind, type SyntaxNode } from "../syntax/index.js";
import { qualifiedTypeName } from "./qualified-names.js";

/** An instruction that fails if the object in `reg` is `null`. */
export interface NullCheck {
  readonly pc: number;
  readonly reg: number;
  readonly message: string | null;
}

/** Java describes at most this many steps, as in `a.b.c.d.e`. */
const MAX_DEPTH = 5;

/** Methods whose parameter is an interface in Java. */
const TAKES_CHAR_SEQUENCE: ReadonlySet<string> = new Set(["String.contains", "String.replace"]);

type BuiltinCall = Extract<ResolvedSymbol, { readonly kind: "builtin_call" }>;

export class NullMessages {
  private readonly model: SemanticModel;
  private readonly classNames: ReadonlyMap<string, string>;

  constructor(model: SemanticModel, classNames: ReadonlyMap<string, string>) {
    this.model = model;
    this.classNames = classNames;
  }

  /** `action`: what the program tried; `source`: expression that was `null`. */
  message(action: string, uri: FileUri, source: SyntaxNode | string | undefined): string {
    if (typeof source === "string") return `${action} because ${source} is null`;
    const node = source && this.withoutWrapping(source);
    const text = node && this.describe(uri, node, MAX_DEPTH);
    if (!text) return action;
    const isResult = node.kind === SyntaxKind.CallExpr;
    return `${action} because ${isResult ? "the return value of " : ""}"${text}" is null`;
  }

  /** `receiverType`: declared type of the object the method is called on. */
  invoke(method: MethodSymbol, receiverType: JavaType): string {
    return `Cannot invoke "${this.methodText(method, receiverType)}"`;
  }

  invokeBuiltin(call: BuiltinCall, receiverType?: JavaType): string {
    return `Cannot invoke "${this.builtinText(call, receiverType)}"`;
  }

  private methodText(method: MethodSymbol, receiverType: JavaType | null): string {
    // The method can also belong to an interface next to the class, e.g. to `I` in `A & I`.
    const isFromReceiver = receiverType?.kind === "class" && this.model.isSubtype(receiverType.name, method.className);
    const owner = !method.isStatic && isFromReceiver ? receiverType.name : method.className;
    const params = method.params.map((p) => this.typeText(p.type)).join(", ");
    return `${this.classNames.get(owner) ?? owner}.${method.name}(${params})`;
  }

  private builtinText({ builtin, argTypes }: BuiltinCall, receiverType?: JavaType): string {
    const [declaringClass, rawName] = builtin.split(".") as [string, string];
    const receiverName = receiverType?.kind === "class" ? receiverType.name : "";
    // These have their own versions of the methods of `Object`.
    const isOwnVersion =
      receiverName === "String" ||
      (receiverType !== undefined && isWrapperType(receiverType)) ||
      this.model.classes.get(receiverName)?.isEnum === true;
    const className = isOwnVersion ? receiverName : declaringClass;
    // The compiler tells overloads apart by a suffix: `substring1`, `indexOfChar`.
    const name = rawName === "toCharArray" ? rawName : rawName.replace(/(?:\d|(?<=indexOf|IndexOf|replace)Char)$/, "");
    const params = argTypes.map((type) => {
      if (TAKES_CHAR_SEQUENCE.has(builtin)) return "java.lang.CharSequence";
      return rawName.endsWith("IndexOfChar") || rawName === "indexOfChar" ? "int" : this.typeText(type);
    });
    const isShort = className === "String" || className === "Object";
    const owner = isShort ? className : (isOwnVersion ? (this.classNames.get(className) ?? className) : `java.lang.${className}`);
    return `${owner}.${name}(${params.join(", ")})`;
  }

  private typeText(type: JavaType): string {
    return qualifiedTypeName(type, this.classNames, { isShort: true });
  }

  /** Parentheses, casts and assignments leave the value as it is. */
  private withoutWrapping(node: SyntaxNode): SyntaxNode {
    const passesOn =
      node.kind === SyntaxKind.ParenthesizedExpr ||
      node.kind === SyntaxKind.CastExpr ||
      (node.kind === SyntaxKind.AssignmentExpr && node.tokens()[0]?.kind === TokenKind.Assign);
    const inner = passesOn ? node.children().at(-1) : undefined;
    return inner === undefined ? node : this.withoutWrapping(inner);
  }

  private symbolOf(uri: FileUri, node: SyntaxNode): ResolvedSymbol | undefined {
    return this.model.resolvedSymbols.get(this.model.nodeKey(uri, node.id));
  }

  /** `null` for expressions Java does not describe. */
  private describe(uri: FileUri, wrapped: SyntaxNode, depth: number): string | null {
    if (depth === 0) return "...";
    const node = this.withoutWrapping(wrapped);
    switch (node.kind) {
      case SyntaxKind.LiteralExpr: {
        const token = node.tokens()[0]!;
        return token.kind === TokenKind.NullKeyword || token.kind === TokenKind.IntLiteral ? token.text : null;
      }
      case SyntaxKind.ThisExpr:
        return "this";
      case SyntaxKind.IdentifierExpr:
      case SyntaxKind.MemberAccessExpr: {
        const symbol = this.symbolOf(uri, node);
        if (symbol?.kind === "local") return symbol.symbol.name;
        if (symbol?.kind !== "field") return null;
        const { name, className, isStatic } = symbol.symbol;
        if (isStatic) return `${this.classNames.get(className) ?? className}.${name}`;
        const owner = node.kind === SyntaxKind.MemberAccessExpr ? this.describe(uri, node.children()[0]!, depth - 1) : "this";
        return owner === null ? name : `${owner}.${name}`;
      }
      case SyntaxKind.ArrayAccessExpr: {
        const [array, index] = node.children();
        const arrayText = this.describe(uri, array!, depth - 1) ?? "<array>";
        return `${arrayText}[${this.describe(uri, index!, depth - 1) ?? "..."}]`;
      }
      case SyntaxKind.CallExpr: {
        const symbol = this.symbolOf(uri, node);
        if (symbol?.kind === "builtin_call") return this.builtinText(symbol);
        if (symbol?.kind !== "method") return null;
        const callee = node.children()[0]!;
        const receiver = callee.kind === SyntaxKind.MemberAccessExpr ? callee.children()[0]! : null;
        const receiverType = receiver && this.model.exprTypes.get(this.model.nodeKey(uri, receiver.id));
        return this.methodText(symbol.symbol, receiverType ?? null);
      }
      default:
        return null;
    }
  }
}

/** `int`, `char`, ... or `object`, as in "Cannot load from int array". */
export function arrayKindText(elementType: JavaType): string {
  if (elementType.kind !== "primitive") return "object";
  const name = typeToString(elementType);
  return name === "boolean" || name === "byte" ? "byte/boolean" : name;
}

/**
 * Values of constant expressions (JLS §15.29), which Java works out while it compiles: `case` needs
 * one, they decide whether `b ? 'a' : MAX` gives a letter, equal constant texts are one object, and
 * reading a constant does not initialize its class. This is the only place that decides what is a
 * constant. Names of other constants may stand in other classes and files.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types, zero `node:*` imports.
 */

import type { FileUri } from "../contracts/index.js";
import {
  formatJavaDouble,
  parseDoubleLiteral,
  parseIntLiteral,
  parseLongLiteral,
  readTextLiteral,
  SyntaxKind,
  TokenKind,
  type SyntaxNode,
} from "../syntax/index.js";
import type { FieldSymbol, ResolvedSymbol } from "./analyzer.js";
import { narrowInt } from "./constants.js";
import { isStringType, type JavaType, type PrimitiveName } from "./types.js";

export type ConstantValue =
  | { readonly type: "byte" | "short" | "char" | "int" | "double"; readonly value: number }
  | { readonly type: "long"; readonly value: bigint }
  | { readonly type: "boolean"; readonly value: boolean }
  | { readonly type: "String"; readonly value: string };

type NumberConstant = Extract<ConstantValue, { readonly value: number | bigint }>;

/** What the checked program says about its names. */
export interface ConstantNames {
  symbolOf(uri: FileUri, node: SyntaxNode): ResolvedSymbol | undefined;
  typeOf(uri: FileUri, node: SyntaxNode): JavaType | undefined;
  /** Makes sure that the start value of `field`, maybe in a class further down, has been checked. */
  checkStartValue(field: FieldSymbol, value: SyntaxNode): void;
}

/** Longer chains of constants that name each other count as unknown; no program for lessons has them. */
const MAX_CHAIN = 100;

/** Java allows no longer texts as a constant. */
const MAX_TEXT_LENGTH = 0xffff;

const isNumber = (constant: ConstantValue): constant is NumberConstant =>
  constant.type !== "boolean" && constant.type !== "String";

const intOf = (value: number): ConstantValue => ({ type: "int", value: value | 0 });
const longOf = (value: bigint): ConstantValue => ({ type: "long", value: BigInt.asIntN(64, value) });
const booleanOf = (value: boolean): ConstantValue => ({ type: "boolean", value });

function toLong({ type, value }: NumberConstant): bigint {
  if (type !== "double") return BigInt(value);
  if (Number.isNaN(value)) return 0n;
  const largest = 2n ** 63n - 1n;
  if (value >= 2 ** 63) return largest;
  return value < -(2 ** 63) ? -largest - 1n : BigInt(Math.trunc(value));
}

function toInt(constant: NumberConstant): number {
  if (constant.type === "long") return Number(BigInt.asIntN(32, constant.value));
  if (Number.isNaN(constant.value)) return 0;
  return Math.max(-(2 ** 31), Math.min(2 ** 31 - 1, constant.value)) | 0;
}

/** `constant` as a value of another type, `null` if there is no such value. */
function convert(constant: ConstantValue, type: PrimitiveName | "String"): ConstantValue | null {
  if (constant.type === type) return constant;
  if (!isNumber(constant) || type === "String" || type === "boolean") return null;
  if (type === "double") return { type, value: Number(constant.value) };
  if (type === "long") return { type, value: toLong(constant) };
  return { type, value: narrowInt(type, toInt(constant)) };
}

/** What stands in a text for the constant. */
function toText({ type, value }: ConstantValue): string {
  if (type === "double") return formatJavaDouble(value);
  return type === "char" ? String.fromCharCode(value) : String(value);
}

function compare(operator: TokenKind, a: number | bigint, b: number | bigint): ConstantValue | null {
  switch (operator) {
    case TokenKind.Lt:
      return booleanOf(a < b);
    case TokenKind.LtEq:
      return booleanOf(a <= b);
    case TokenKind.Gt:
      return booleanOf(a > b);
    case TokenKind.GtEq:
      return booleanOf(a >= b);
    case TokenKind.EqEq:
      return booleanOf(a === b);
    case TokenKind.BangEq:
      return booleanOf(a !== b);
    default:
      return null;
  }
}

function foldInt(operator: TokenKind, a: number, b: number): ConstantValue | null {
  switch (operator) {
    case TokenKind.Plus:
      return intOf(a + b);
    case TokenKind.Minus:
      return intOf(a - b);
    case TokenKind.Star:
      return intOf(Math.imul(a, b));
    case TokenKind.Slash:
      return b === 0 ? null : intOf(a / b);
    case TokenKind.Percent:
      return b === 0 ? null : intOf(a % b);
    case TokenKind.Amp:
      return intOf(a & b);
    case TokenKind.Pipe:
      return intOf(a | b);
    case TokenKind.Caret:
      return intOf(a ^ b);
    default:
      return compare(operator, a, b);
  }
}

function foldLong(operator: TokenKind, a: bigint, b: bigint): ConstantValue | null {
  switch (operator) {
    case TokenKind.Plus:
      return longOf(a + b);
    case TokenKind.Minus:
      return longOf(a - b);
    case TokenKind.Star:
      return longOf(a * b);
    case TokenKind.Slash:
      return b === 0n ? null : longOf(a / b);
    case TokenKind.Percent:
      return b === 0n ? null : longOf(a % b);
    case TokenKind.Amp:
      return longOf(a & b);
    case TokenKind.Pipe:
      return longOf(a | b);
    case TokenKind.Caret:
      return longOf(a ^ b);
    default:
      return compare(operator, a, b);
  }
}

function foldDouble(operator: TokenKind, a: number, b: number): ConstantValue | null {
  switch (operator) {
    case TokenKind.Plus:
      return { type: "double", value: a + b };
    case TokenKind.Minus:
      return { type: "double", value: a - b };
    case TokenKind.Star:
      return { type: "double", value: a * b };
    case TokenKind.Slash:
      return { type: "double", value: a / b };
    case TokenKind.Percent:
      return { type: "double", value: a % b };
    default:
      return compare(operator, a, b);
  }
}

function foldBoolean(operator: TokenKind, a: boolean, b: boolean): ConstantValue | null {
  switch (operator) {
    case TokenKind.AmpAmp:
    case TokenKind.Amp:
      return booleanOf(a && b);
    case TokenKind.PipePipe:
    case TokenKind.Pipe:
      return booleanOf(a || b);
    case TokenKind.Caret:
    case TokenKind.BangEq:
      return booleanOf(a !== b);
    case TokenKind.EqEq:
      return booleanOf(a === b);
    default:
      return null;
  }
}

/** Only the type on the left counts (JLS §15.19). */
function shift(operator: TokenKind, a: NumberConstant, b: NumberConstant): ConstantValue | null {
  if (a.type === "double" || b.type === "double") return null;
  const isLeft = operator === TokenKind.LtLt;
  if (a.type !== "long") {
    const [value, by] = [a.value, toInt(b)];
    return intOf(isLeft ? value << by : operator === TokenKind.GtGt ? value >> by : value >>> by);
  }
  // The Java compiler leaves out just this one; its value is only known while the program runs.
  if (operator === TokenKind.GtGtGt && b.type === "long") return null;
  const by = toLong(b) & 63n;
  const isSigned = operator === TokenKind.GtGt;
  return longOf(isLeft ? a.value << by : (isSigned ? a.value : BigInt.asUintN(64, a.value)) >> by);
}

function foldBinary(operator: TokenKind, a: ConstantValue, b: ConstantValue): ConstantValue | null {
  if (a.type === "String" || b.type === "String") {
    if (operator === TokenKind.Plus) {
      const [first, second] = [toText(a), toText(b)];
      if (first.length + second.length > MAX_TEXT_LENGTH) return null;
      return { type: "String", value: first + second };
    }
    // Equal constant texts are the same object.
    const isComparison = a.type === b.type && (operator === TokenKind.EqEq || operator === TokenKind.BangEq);
    return isComparison ? booleanOf((a.value === b.value) === (operator === TokenKind.EqEq)) : null;
  }
  if (a.type === "boolean" || b.type === "boolean") {
    return a.type === "boolean" && b.type === "boolean" ? foldBoolean(operator, a.value, b.value) : null;
  }
  if (operator === TokenKind.LtLt || operator === TokenKind.GtGt || operator === TokenKind.GtGtGt) return shift(operator, a, b);
  if (a.type === "double" || b.type === "double") return foldDouble(operator, Number(a.value), Number(b.value));
  if (a.type === "long" || b.type === "long") return foldLong(operator, toLong(a), toLong(b));
  return foldInt(operator, a.value, b.value);
}

function foldUnary(operator: TokenKind, a: ConstantValue): ConstantValue | null {
  if (a.type === "boolean") return operator === TokenKind.Bang ? booleanOf(!a.value) : null;
  if (!isNumber(a)) return null;
  const value = a.type === "long" || a.type === "double" ? a : ({ type: "int", value: a.value } as const);
  if (operator === TokenKind.Plus) return value;
  if (operator === TokenKind.Minus) {
    if (value.type === "double") return { type: "double", value: -value.value };
    return value.type === "long" ? longOf(-value.value) : intOf(-value.value);
  }
  if (operator !== TokenKind.Tilde || value.type === "double") return null;
  return value.type === "long" ? longOf(~value.value) : intOf(~value.value);
}

const CONSTANT_KINDS: ReadonlySet<SyntaxKind> = new Set([
  SyntaxKind.LiteralExpr,
  SyntaxKind.IdentifierExpr,
  SyntaxKind.MemberAccessExpr,
  SyntaxKind.ParenthesizedExpr,
  SyntaxKind.UnaryExpr,
  SyntaxKind.BinaryExpr,
  SyntaxKind.TernaryExpr,
]);

/** Whether `node` consists only of the parts a constant expression may have. */
function canBeConstant(node: SyntaxNode): boolean {
  const children = node.children();
  if (node.kind === SyntaxKind.CastExpr) return canBeConstant(children.at(-1)!);
  return CONSTANT_KINDS.has(node.kind) && children.every(canBeConstant);
}

export class ConstantExpressions {
  private readonly names: ConstantNames;
  /** `null` as well while the value is being worked out: a constant cannot be made of itself. */
  private readonly fields = new Map<FieldSymbol, ConstantValue | null>();
  /** Values of all parts, so that a long sum is not worked out again for each of its parts. */
  private nodes: Map<SyntaxNode, ConstantValue | null> | null = null;
  private chain = 0;

  constructor(names: ConstantNames) {
    this.names = names;
  }

  /** From now on every expression has its type, so values can be kept. */
  finishChecking(): void {
    this.nodes = new Map();
  }

  /** Value of `node` in the file `uri`, `null` if it is no constant. */
  valueOf(uri: FileUri, node: SyntaxNode): ConstantValue | null {
    const known = this.nodes?.get(node);
    if (known !== undefined) return known;
    const value = this.workOut(uri, node);
    this.nodes?.set(node, value);
    return value;
  }

  private workOut(uri: FileUri, node: SyntaxNode): ConstantValue | null {
    const children = node.children();
    const token = node.tokens()[0];
    // Whether the code of a lambda expression ends is asked before it has types.
    if (token?.kind === TokenKind.TrueKeyword && node.kind === SyntaxKind.LiteralExpr) return booleanOf(true);
    const type = this.names.typeOf(uri, node);
    if (type === undefined || type.kind === "error") return null;
    switch (node.kind) {
      case SyntaxKind.LiteralExpr:
        return token === undefined ? null : this.valueOfLiteral(token.kind, token.text);
      case SyntaxKind.ParenthesizedExpr:
        return this.valueOf(uri, children[0]!);
      case SyntaxKind.IdentifierExpr:
        return this.valueOfName(uri, node);
      case SyntaxKind.MemberAccessExpr: {
        // `K.MAX` is a constant, `object.MAX` and `this.MAX` are not.
        const target = this.names.symbolOf(uri, children[0]!)?.kind;
        return target === "class_ref" || target === "builtin_class" ? this.valueOfName(uri, node) : null;
      }
      case SyntaxKind.CastExpr: {
        const value = this.valueOf(uri, children.at(-1)!);
        return value === null ? null : this.valueAs(value, type);
      }
      case SyntaxKind.UnaryExpr: {
        const value = this.valueOf(uri, children[0]!);
        return value === null || token === undefined ? null : foldUnary(token.kind, value);
      }
      case SyntaxKind.BinaryExpr: {
        const a = this.valueOf(uri, children[0]!);
        const b = a === null ? null : this.valueOf(uri, children[1]!);
        return a === null || b === null || token === undefined ? null : foldBinary(token.kind, a, b);
      }
      case SyntaxKind.TernaryExpr: {
        const [condition, a, b] = children.map((c) => this.valueOf(uri, c));
        if (condition?.type !== "boolean" || !a || !b) return null;
        return this.valueAs(condition.value ? a : b, type);
      }
      default:
        return null;
    }
  }

  /** Value of a `final` variable of this type that starts with `value`. */
  valueOfVariable(uri: FileUri, type: JavaType, value: SyntaxNode): ConstantValue | null {
    if ((type.kind !== "primitive" && !isStringType(type)) || !canBeConstant(value)) return null;
    const constant = this.valueOf(uri, value);
    return constant === null ? null : this.valueAs(constant, type);
  }

  valueOfField(field: FieldSymbol): ConstantValue | null {
    const known = this.fields.get(field);
    if (known !== undefined) return known;
    const { initializerNode: value, isFinal, type, uri } = field;
    if (!isFinal || value === null || (type.kind !== "primitive" && !isStringType(type)) || !canBeConstant(value)) return null;
    if (this.chain >= MAX_CHAIN) return null;
    this.fields.set(field, null);
    this.chain += 1;
    this.names.checkStartValue(field, value);
    const constant = this.valueOfVariable(uri, type, value);
    this.chain -= 1;
    this.fields.set(field, constant);
    return constant;
  }

  private valueAs(constant: ConstantValue, type: JavaType): ConstantValue | null {
    if (isStringType(type)) return convert(constant, "String");
    return type.kind === "primitive" ? convert(constant, type.name) : null;
  }

  private valueOfName(uri: FileUri, node: SyntaxNode): ConstantValue | null {
    const symbol = this.names.symbolOf(uri, node);
    if (symbol?.kind === "local") return symbol.symbol.constant ?? null;
    if (symbol?.kind === "field") return this.valueOfField(symbol.symbol);
    if (symbol?.kind !== "static_const" || symbol.type.kind !== "primitive") return null;
    const { type, value } = symbol;
    if (typeof value === "bigint") return longOf(value);
    return typeof value === "number" ? convert({ type: "double", value }, type.name) : null;
  }

  private valueOfLiteral(kind: TokenKind, text: string): ConstantValue | null {
    switch (kind) {
      case TokenKind.IntLiteral:
        return intOf(parseIntLiteral(text));
      case TokenKind.LongLiteral:
        return longOf(parseLongLiteral(text));
      case TokenKind.DoubleLiteral:
        return { type: "double", value: parseDoubleLiteral(text) };
      case TokenKind.CharLiteral:
        return { type: "char", value: readTextLiteral(kind, text).value.charCodeAt(0) };
      case TokenKind.StringLiteral:
      case TokenKind.TextBlockLiteral:
        return { type: "String", value: readTextLiteral(kind, text).value };
      case TokenKind.TrueKeyword:
      case TokenKind.FalseKeyword:
        return booleanOf(kind === TokenKind.TrueKeyword);
      default:
        return null;
    }
  }
}

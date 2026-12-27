/**
 * Constants the compiler has to know: values that fit into a smaller type (JLS §5.2, §15.29) and
 * the ones the wrapper classes and `Math` offer.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types, zero `node:*` imports.
 */

import { TokenKind } from "../syntax/index.js";
import { TYPE_BYTE, TYPE_CHAR, TYPE_DOUBLE, TYPE_INT, TYPE_LONG, TYPE_SHORT, WRAPPER_TYPES, type JavaType, type PrimitiveName } from "./types.js";

/** The smaller types an `int` constant may go into, with their least and greatest value. */
export const CONSTANT_RANGES: Readonly<Partial<Record<PrimitiveName, readonly [number, number]>>> = {
  byte: [-128, 127],
  short: [-32768, 32767],
  char: [0, 0xffff],
};

/** What is left of `value` in a cast to a smaller type. */
export function narrowInt(name: PrimitiveName, value: number): number {
  switch (name) {
    case "byte":
      return (value << 24) >> 24;
    case "short":
      return (value << 16) >> 16;
    case "char":
      return value & 0xffff;
    default:
      return value;
  }
}

/** Result of an operator for two `int` constants, `null` if there is none. */
export function foldInt(operator: TokenKind, a: number, b: number): number | null {
  switch (operator) {
    case TokenKind.Plus:
      return (a + b) | 0;
    case TokenKind.Minus:
      return (a - b) | 0;
    case TokenKind.Star:
      return Math.imul(a, b);
    case TokenKind.Slash:
      return b === 0 ? null : (a / b) | 0;
    case TokenKind.Percent:
      return b === 0 ? null : a % b | 0;
    case TokenKind.Amp:
      return a & b;
    case TokenKind.Pipe:
      return a | b;
    case TokenKind.Caret:
      return a ^ b;
    case TokenKind.LtLt:
      return a << b;
    case TokenKind.GtGt:
      return a >> b;
    case TokenKind.GtGtGt:
      return (a >>> b) | 0;
    default:
      return null;
  }
}

interface LibraryConstant {
  readonly type: JavaType;
  readonly value: number | bigint;
}

const LIBRARY_CONSTANTS: Readonly<Record<string, Readonly<Record<string, LibraryConstant>>>> = {
  Byte: {
    MAX_VALUE: { type: TYPE_BYTE, value: 127 },
    MIN_VALUE: { type: TYPE_BYTE, value: -128 },
  },
  Short: {
    MAX_VALUE: { type: TYPE_SHORT, value: 32767 },
    MIN_VALUE: { type: TYPE_SHORT, value: -32768 },
  },
  Integer: {
    MAX_VALUE: { type: TYPE_INT, value: 2147483647 },
    MIN_VALUE: { type: TYPE_INT, value: -2147483648 },
  },
  Long: {
    MAX_VALUE: { type: TYPE_LONG, value: 9223372036854775807n },
    MIN_VALUE: { type: TYPE_LONG, value: -9223372036854775808n },
  },
  Double: {
    NaN: { type: TYPE_DOUBLE, value: Number.NaN },
    POSITIVE_INFINITY: { type: TYPE_DOUBLE, value: Number.POSITIVE_INFINITY },
    NEGATIVE_INFINITY: { type: TYPE_DOUBLE, value: Number.NEGATIVE_INFINITY },
    MAX_VALUE: { type: TYPE_DOUBLE, value: Number.MAX_VALUE },
    MIN_VALUE: { type: TYPE_DOUBLE, value: Number.MIN_VALUE },
  },
  Character: {
    MAX_VALUE: { type: TYPE_CHAR, value: 0xffff },
    MIN_VALUE: { type: TYPE_CHAR, value: 0 },
  },
  Boolean: {
    TRUE: { type: WRAPPER_TYPES.boolean, value: 1 },
    FALSE: { type: WRAPPER_TYPES.boolean, value: 0 },
  },
};

/** A constant like `Integer.MAX_VALUE`. */
export function findLibraryConstant(className: string, name: string): LibraryConstant | undefined {
  const constants = Object.hasOwn(LIBRARY_CONSTANTS, className) ? LIBRARY_CONSTANTS[className]! : {};
  return Object.hasOwn(constants, name) ? constants[name] : undefined;
}

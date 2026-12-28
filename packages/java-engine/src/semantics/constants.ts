/**
 * Limits of the smaller number types (JLS §5.2) and the constants the wrapper classes offer.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types, zero `node:*` imports.
 */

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

export interface LibraryConstant {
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
  Math: {
    PI: { type: TYPE_DOUBLE, value: Math.PI },
    E: { type: TYPE_DOUBLE, value: Math.E },
  },
  Boolean: {
    TRUE: { type: WRAPPER_TYPES.boolean, value: 1 },
    FALSE: { type: WRAPPER_TYPES.boolean, value: 0 },
  },
};

/** All constants of a library class with their names. */
export function libraryConstantsOf(className: string): readonly (readonly [string, LibraryConstant])[] {
  return Object.hasOwn(LIBRARY_CONSTANTS, className) ? Object.entries(LIBRARY_CONSTANTS[className]!) : [];
}

/** A constant like `Integer.MAX_VALUE`. */
export function findLibraryConstant(className: string, name: string): LibraryConstant | undefined {
  return libraryConstantsOf(className).find(([constantName]) => constantName === name)?.[1];
}

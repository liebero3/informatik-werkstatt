/**
 * Leaf host functions for the wrapper classes like `Integer`: boxing with the
 * caches of Java (JLS §5.1.7), unboxing, comparing and reading them from texts.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types, zero `node:*` imports.
 */

import { FieldKind, type ClassDescriptor } from "../bytecode/isa.js";
import type { PrimitiveName } from "../semantics/index.js";
import {
  ArrayElementCode,
  buildClassLayouts,
  HeapRecordKind,
  NULL_OBJ_ID,
  OUT_OF_MEMORY_MESSAGE,
  VmTrapKind,
  type ClassLayout,
  type HeapObjectRecord,
  type HostCallContext,
  type HostCallReturn,
  type HostFunction,
  type ObjId,
} from "../vm/index.js";

/** Element codes of the arrays that the VM stores like an `int[]`. */
export const INT_ARRAY_CODES: Readonly<Record<Exclude<PrimitiveName, "long" | "double">, number>> = {
  int: ArrayElementCode.PLAIN,
  char: ArrayElementCode.CHAR,
  boolean: ArrayElementCode.BOOLEAN,
  byte: ArrayElementCode.BYTE,
  short: ArrayElementCode.SHORT,
};

/** The classes every program has, right behind `String` and the static fields. */
export const WRAPPER_CLASSES: readonly (ClassDescriptor & { readonly wraps: PrimitiveName })[] = [
  { id: 2, name: "Integer", fieldKinds: [FieldKind.INT], wraps: "int" },
  { id: 3, name: "Long", fieldKinds: [FieldKind.LONG], wraps: "long" },
  { id: 4, name: "Double", fieldKinds: [FieldKind.DOUBLE], wraps: "double" },
  { id: 5, name: "Character", fieldKinds: [FieldKind.INT], wraps: "char" },
  { id: 6, name: "Boolean", fieldKinds: [FieldKind.INT], wraps: "boolean" },
  { id: 7, name: "Byte", fieldKinds: [FieldKind.INT], wraps: "byte" },
  { id: 8, name: "Short", fieldKinds: [FieldKind.INT], wraps: "short" },
];

/** What an object like `Integer` holds. */
export type WrappedValue =
  | { readonly type: "byte" | "short" | "int"; readonly value: number }
  | { readonly type: "double"; readonly value: number }
  | { readonly type: "char"; readonly value: number }
  | { readonly type: "long"; readonly value: bigint }
  | { readonly type: "boolean"; readonly value: boolean };

const TYPE_BY_CLASS_ID: readonly (PrimitiveName | undefined)[] = WRAPPER_CLASSES.reduce<(PrimitiveName | undefined)[]>(
  (types, { id, wraps }) => {
    types[id] = wraps;
    return types;
  },
  [],
);

/** The value in `rec`; `null` for objects of all other classes. */
export function readWrapped(rec: HeapObjectRecord): WrappedValue | null {
  const type = TYPE_BY_CLASS_ID[rec.classId];
  switch (type) {
    case undefined:
      return null;
    case "long":
      return { type, value: rec.fieldsLong![0]! };
    case "boolean":
      return { type, value: rec.fieldsNum[0] !== 0 };
    default:
      return { type, value: rec.fieldsNum[0]! };
  }
}

/** Objects for small values are shared, so that `==` gives `true` for them. */
const CACHED_VALUES: Readonly<Record<PrimitiveName, readonly [number, number] | null>> = {
  byte: [-128, 127],
  short: [-128, 127],
  int: [-128, 127],
  long: [-128, 127],
  char: [0, 127],
  boolean: [0, 1],
  double: null,
};

/** Names of the parameters in the classes of Java, for `x.compareTo(null)`. */
const COMPARED_PARAMETERS: Readonly<Record<PrimitiveName, string>> = {
  byte: "anotherByte",
  short: "anotherShort",
  int: "anotherInteger",
  long: "anotherLong",
  double: "anotherDouble",
  char: "anotherCharacter",
  boolean: "b",
};

function sign(a: number | bigint, b: number | bigint): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Like `Double.compare`: `NaN` is the greatest value, and `-0.0` is less than `0.0`. */
export function compareDoubles(a: number, b: number): number {
  if (a < b) return -1;
  if (a > b) return 1;
  const rank = (value: number): number => (Number.isNaN(value) ? 2 : Object.is(value, -0) ? 0 : 1);
  return sign(rank(a), rank(b));
}

function nullParameter(name: string): HostCallReturn {
  return {
    kind: "trap",
    trapKind: VmTrapKind.NullPointerException,
    message: "NullPointerException in compareTo",
    javaMessage: `Cannot read field "value" because "${name}" is null`,
  };
}

/** Both are of the same type. */
function compareWrapped(a: WrappedValue, b: WrappedValue): number {
  if (a.type === "double" || b.type === "double") return compareDoubles(Number(a.value), Number(b.value));
  if (typeof a.value === "number" && typeof b.value === "number" && a.type !== "int") return a.value - b.value;
  return a.value < b.value ? -1 : a.value > b.value ? 1 : 0;
}

export function equalWrapped(a: WrappedValue, b: WrappedValue | null): boolean {
  return a.type === b?.type && Object.is(a.value, b.value);
}

const doubleBits = new Float64Array(1);
const doubleWords = new Int32Array(doubleBits.buffer);

export function hashDouble(value: number): number {
  if (Number.isNaN(value)) return 0x7ff80000;
  doubleBits[0] = value;
  return doubleWords[0]! ^ doubleWords[1]!;
}

export function hashWrapped({ type, value }: WrappedValue): number {
  if (type === "boolean") return value ? 1231 : 1237;
  if (type === "long") return Number(BigInt.asIntN(32, value ^ (value >> 32n)));
  return type === "double" ? hashDouble(value) : value;
}

/** An integer in a text as for `parseInt` and `parseLong`; `null` if Java does not accept it. */
export function parseJavaInteger(text: string, bits: 32 | 64): bigint | null {
  if (!/^[+-]?\d+$/.test(text)) return null;
  const value = BigInt(text);
  return value === BigInt.asIntN(bits, value) ? value : null;
}

export interface WrapperHostDependencies {
  readString(objId: ObjId, heap: HostCallContext["heap"]): string | null;
  /** Message of a failed cast; `null` without exception classes. */
  describeCast(objId: ObjId, target: string, heap: HostCallContext["heap"]): string | null;
}

export interface WrapperHost {
  readonly box: Readonly<Record<PrimitiveName, HostFunction>>;
  readonly unbox: Readonly<Record<PrimitiveName, HostFunction>>;
  /** `n.intValue()` and so on for a `Number`. */
  readonly numberToInt: HostFunction;
  readonly numberToLong: HostFunction;
  readonly numberToDouble: HostFunction;
  /** `a.compareTo(b)` for texts and all wrapper objects. */
  readonly compareObjects: HostFunction;
  readonly compareLongs: HostFunction;
  readonly compareInts: HostFunction;
  readonly compareChars: HostFunction;
  readonly compareDoubles: HostFunction;
  readonly parseByte: HostFunction;
  readonly parseShort: HostFunction;
  readonly parseInt: HostFunction;
  readonly parseLong: HostFunction;
  readonly parseBoolean: HostFunction;
}

export function createWrapperHost({ readString, describeCast }: WrapperHostDependencies): WrapperHost {
  const layouts = buildClassLayouts(WRAPPER_CLASSES);

  function box(type: PrimitiveName, layout: ClassLayout): HostFunction {
    const range = CACHED_VALUES[type];
    const cache = new Map<number, ObjId>();
    return (ctx) => {
      const long = type === "long" ? ctx.readLongArg(0) : 0n;
      const value = type === "long" ? Number(long) : type === "double" ? ctx.readDoubleArg(0) : ctx.readIntArg(0);
      const isCached = range !== null && value >= range[0] && value <= range[1];
      const known = isCached ? cache.get(value) : undefined;
      if (known !== undefined) {
        // The garbage collector and going back in the debugger may have removed the object.
        const rec = ctx.heap.get(known);
        if (rec?.kind === HeapRecordKind.OBJECT && rec.classId === layout.classId) {
          if (Number(readWrapped(rec)!.value) === value) return { kind: "ref", value: known };
        }
      }
      const obj = ctx.heap.allocObject(layout);
      if (obj === null) return { kind: "trap", trapKind: VmTrapKind.OutOfMemoryError, message: OUT_OF_MEMORY_MESSAGE };
      if (type === "long") obj.fieldsLong![0] = long;
      else obj.fieldsNum[0] = value;
      if (isCached) cache.set(value, obj.objId);
      return { kind: "ref", value: obj.objId };
    };
  }

  function wrappedAt(ctx: HostCallContext, slot: number): WrappedValue | null {
    const ref = ctx.readRefArg(slot);
    const rec = ref === NULL_OBJ_ID ? null : ctx.heap.get(ref);
    return rec?.kind === HeapRecordKind.OBJECT ? readWrapped(rec) : null;
  }

  function wrongClass(ctx: HostCallContext, slot: number, target: string): HostCallReturn {
    const javaMessage = describeCast(ctx.readRefArg(slot), `java.lang.${target}`, ctx.heap);
    return {
      kind: "trap",
      trapKind: VmTrapKind.ClassCastException,
      message: "ClassCastException",
      ...(javaMessage !== null ? { javaMessage } : {}),
    };
  }

  function missingValue(target: string): HostCallReturn {
    return { kind: "trap", trapKind: VmTrapKind.NullPointerException, message: `Cannot unbox null ${target}` };
  }

  function unbox(type: PrimitiveName, name: string): HostFunction {
    return (ctx) => {
      if (ctx.readRefArg(0) === NULL_OBJ_ID) return missingValue(name);
      const wrapped = wrappedAt(ctx, 0);
      if (wrapped?.type !== type) return wrongClass(ctx, 0, name);
      if (wrapped.type === "long") return { kind: "long", value: wrapped.value };
      if (wrapped.type === "double") return { kind: "double", value: wrapped.value };
      return { kind: "int", value: Number(wrapped.value) };
    };
  }

  function numberTo(convert: (value: number | bigint) => HostCallReturn): HostFunction {
    return (ctx) => {
      if (ctx.readRefArg(0) === NULL_OBJ_ID) return missingValue("Number");
      const wrapped = wrappedAt(ctx, 0);
      if (wrapped === null || wrapped.type === "boolean" || wrapped.type === "char") return wrongClass(ctx, 0, "Number");
      return convert(wrapped.value);
    };
  }

  /** Casting a `double` to an integer type: rounds towards zero and stays within its range (JLS §5.1.3). */
  function truncate(value: number, bits: 32 | 64): bigint {
    if (Number.isNaN(value)) return 0n;
    const limit = 2 ** (bits - 1);
    if (value >= limit) return BigInt.asIntN(bits, (1n << BigInt(bits - 1)) - 1n);
    return value <= -limit ? -(1n << BigInt(bits - 1)) : BigInt(Math.trunc(value));
  }

  const intResult = (value: number): HostCallReturn => ({ kind: "int", value });

  function notANumber(message: string): HostCallReturn {
    return { kind: "trap", trapKind: VmTrapKind.NumberFormatException, message };
  }

  function parse(bits: 32 | 64, give: (value: bigint) => HostCallReturn): HostFunction {
    return (ctx) => {
      const text = readString(ctx.readRefArg(0), ctx.heap);
      if (text === null) return notANumber("Cannot parse null string");
      const value = parseJavaInteger(text, bits);
      return value === null ? notANumber(`For input string: "${text}"`) : give(value);
    };
  }

  function smallInteger(value: bigint, bits: 8 | 16): HostCallReturn {
    if (value === BigInt.asIntN(bits, value)) return intResult(Number(value));
    return notANumber(`Value out of range. Value:"${value}" Radix:10`);
  }

  const compareObjects: HostFunction = (ctx) => {
    const self = ctx.readRefArg(0);
    const other = ctx.readRefArg(1);
    if (self === NULL_OBJ_ID) {
      return { kind: "trap", trapKind: VmTrapKind.NullPointerException, message: "Cannot invoke compareTo() on null" };
    }
    const text = readString(self, ctx.heap);
    if (text !== null) {
      if (other === NULL_OBJ_ID) return nullParameter("anotherString");
      const otherText = readString(other, ctx.heap);
      return otherText === null ? wrongClass(ctx, 1, "String") : intResult(compareTexts(text, otherText));
    }
    const wrapped = wrappedAt(ctx, 0);
    if (wrapped === null) return wrongClass(ctx, 0, "Comparable");
    if (other === NULL_OBJ_ID) return nullParameter(COMPARED_PARAMETERS[wrapped.type]);
    const otherWrapped = wrappedAt(ctx, 1);
    if (otherWrapped?.type !== wrapped.type) {
      return wrongClass(ctx, 1, WRAPPER_CLASSES.find(({ wraps }) => wraps === wrapped.type)!.name);
    }
    return intResult(compareWrapped(wrapped, otherWrapped));
  };

  const [int, long, double, char, boolean, byte, short] = WRAPPER_CLASSES.map(({ name, wraps }, i) => ({
    box: box(wraps, layouts[i]!),
    unbox: unbox(wraps, name),
  })) as [Codec, Codec, Codec, Codec, Codec, Codec, Codec];

  return {
    box: {
      byte: byte.box, short: short.box, int: int.box, long: long.box,
      double: double.box, char: char.box, boolean: boolean.box,
    },
    unbox: {
      byte: byte.unbox, short: short.unbox, int: int.unbox, long: long.unbox,
      double: double.unbox, char: char.unbox, boolean: boolean.unbox,
    },
    numberToInt: numberTo((value) =>
      intResult(typeof value === "bigint" ? Number(BigInt.asIntN(32, value)) : Number(truncate(value, 32))),
    ),
    numberToLong: numberTo((value) => ({ kind: "long", value: typeof value === "bigint" ? value : truncate(value, 64) })),
    numberToDouble: numberTo((value) => ({ kind: "double", value: Number(value) })),
    compareObjects,
    compareInts: (ctx) => intResult(sign(ctx.readIntArg(0), ctx.readIntArg(1))),
    compareLongs: (ctx) => intResult(sign(ctx.readLongArg(0), ctx.readLongArg(1))),
    compareChars: (ctx) => intResult(ctx.readIntArg(0) - ctx.readIntArg(1)),
    compareDoubles: (ctx) => intResult(compareDoubles(ctx.readDoubleArg(0), ctx.readDoubleArg(1))),
    parseByte: parse(32, (value) => smallInteger(value, 8)),
    parseShort: parse(32, (value) => smallInteger(value, 16)),
    parseInt: parse(32, (value) => intResult(Number(value))),
    parseLong: parse(64, (value) => ({ kind: "long", value })),
    parseBoolean: (ctx) => intResult(readString(ctx.readRefArg(0), ctx.heap)?.toLowerCase() === "true" ? 1 : 0),
  };
}

interface Codec {
  readonly box: HostFunction;
  readonly unbox: HostFunction;
}

/** Like `String.compareTo`: the difference of the first two characters or of the lengths. */
export function compareTexts(a: string, b: string): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const difference = a.charCodeAt(i) - b.charCodeAt(i);
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}

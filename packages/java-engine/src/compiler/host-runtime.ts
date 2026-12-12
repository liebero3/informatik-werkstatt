/**
 * Pure Leaf Host Runtime Intrinsics for compiled Java bytecode (`@oide/java-engine/compiler`).
 *
 * Iron rule: No host intrinsic EVER synchronously re-enters Java bytecode.
 * Zero external dependencies, zero DOM types, zero `node:*` imports.
 */

import {
  FieldKind,
  type ClassDescriptor,
} from "../bytecode/isa.js";
import {
  buildClassLayouts,
  HeapRecordKind,
  NULL_OBJ_ID,
  VmTrapKind,
  type ClassLayout,
  type HostCallContext,
  type HostCallReturn,
  type HostFunction,
  type ObjId,
} from "../vm/index.js";

export const STRING_CLASS_ID = 0;
export const STATICS_CLASS_ID = 1;
export const INTEGER_CLASS_ID = 2;

export const HostId = {
  STR_CONST: 0,
  STR_CONCAT: 1,
  TO_STR_INT: 2,
  TO_STR_LONG: 3,
  TO_STR_DOUBLE: 4,
  TO_STR_BOOL: 5,
  TO_STR_CHAR: 6,
  TO_STR_OBJ: 7,
  PRINT_STR: 8,
  PRINTLN_EMPTY: 9,
  STR_LENGTH: 10,
  STR_CHAR_AT: 11,
  STR_SUBSTRING1: 12,
  STR_SUBSTRING2: 13,
  STR_EQUALS: 14,
  STR_INDEX_OF1: 15,
  STR_INDEX_OF2: 16,
  STR_TO_UPPER: 17,
  STR_TO_LOWER: 18,
  STR_TRIM: 19,
  STR_CONTAINS: 20,
  STR_STARTS_WITH: 21,
  STR_ENDS_WITH: 22,
  STR_IS_EMPTY: 23,
  STR_COMPARE_TO: 24,
  STR_REPLACE: 25,
  MATH_ABS_INT: 26,
  MATH_ABS_LONG: 27,
  MATH_ABS_DOUBLE: 28,
  MATH_MIN_INT: 29,
  MATH_MIN_LONG: 30,
  MATH_MIN_DOUBLE: 31,
  MATH_MAX_INT: 32,
  MATH_MAX_LONG: 33,
  MATH_MAX_DOUBLE: 34,
  MATH_SQRT: 35,
  MATH_POW: 36,
  MATH_FLOOR: 37,
  MATH_CEIL: 38,
  MATH_ROUND: 39,
  MATH_SIN: 40,
  MATH_COS: 41,
  INT_PARSE_INT: 42,
  DOUBLE_PARSE_DOUBLE: 43,
  DOUBLE_IS_NAN: 44,
  DOUBLE_IS_INFINITE: 45,
  SET_STATICS_OBJ: 46,
  GET_STATICS_OBJ: 47,
  STR_CONCAT_STRICT: 48,
  OBJ_EQUALS: 49,
  OBJ_TO_STRING: 50,
  TRAP_CLASS_CAST: 51,
  TRAP_ASSERTION_FAILED: 52,
  TURTLE_FORWARD: 53,
  TURTLE_BACKWARD: 54,
  TURTLE_LEFT: 55,
  TURTLE_RIGHT: 56,
  TURTLE_TURN_TO: 57,
  TURTLE_MOVE_TO: 58,
  TURTLE_JUMP_TO: 59,
  TURTLE_HOME: 60,
  TURTLE_PEN_UP: 61,
  TURTLE_PEN_DOWN: 62,
  TURTLE_SET_COLOR: 63,
  TURTLE_SET_WIDTH: 64,
  TURTLE_BEGIN_FILL: 65,
  TURTLE_END_FILL: 66,
  TURTLE_DOT: 67,
  TURTLE_CIRCLE: 68,
  TURTLE_WRITE: 69,
  TURTLE_GET_X: 70,
  TURTLE_GET_Y: 71,
  TURTLE_GET_HEADING: 72,
  TURTLE_IS_PEN_DOWN: 73,
  TRAP_INDEX_OUT_OF_BOUNDS: 74,
  OBJ_HASH_CODE: 75,
  BOX_INT: 76,
  UNBOX_INT: 77,
  DB_EXECUTE: 78,
  DB_GET_ERROR: 79,
  DB_GET_ROW_COUNT: 80,
  DB_GET_COL_COUNT: 81,
  DB_GET_COL_NAME: 82,
  DB_GET_COL_TYPE: 83,
  DB_GET_CELL: 84,
  DB_CLOSE: 85,
  DOUBLE_EQUALS_BITS: 86,
  DOUBLE_HASH_CODE: 87,
  TRAP_ILLEGAL_ARGUMENT: 88,
  TRAP_NULL_POINTER: 89,
  HOST_COUNT: 90,
} as const;

export type HostIdValue = (typeof HostId)[keyof typeof HostId];

/**
 * Pure 0-DOM port interface satisfied directly by `@oide/stage`'s `TurtleEngine`.
 * Keeps `@oide/java-engine` 100% dependency-free.
 */
export interface StageTurtlePort {
  readonly x: number;
  readonly y: number;
  readonly heading: number;
  readonly isPenDown: boolean;
  forward(dist: number): unknown;
  backward(dist: number): unknown;
  left(deg: number): unknown;
  right(deg: number): unknown;
  turnTo(deg: number): unknown;
  moveTo(x: number, y: number): unknown;
  jumpTo(x: number, y: number): unknown;
  home(): unknown;
  penUp(): unknown;
  penDown(): unknown;
  setColor(color: string): unknown;
  setWidth(px: number): unknown;
  beginFill(): unknown;
  endFill(): unknown;
  dot(radius?: number): unknown;
  circle(radius: number): unknown;
  write(text: string): unknown;
}

export interface JavaQueryExecutionResult {
  readonly ok: boolean;
  readonly data?: readonly (readonly (string | null)[])[];
  readonly columnNames?: readonly string[];
  readonly columnTypes?: readonly string[];
  readonly errorMessage?: string;
}

/**
 * Pure 0-DOM, 0-Node port interface for NRW Q2 `DatabaseConnector` / `QueryResult`.
 * Keeps `@oide/java-engine` 100% dependency-free (zero `node:sqlite` imports).
 */
export interface JavaDatabasePort {
  executeStatement(sql: string): JavaQueryExecutionResult;
  close?(): void;
}

export interface JavaHostRuntimeOptions {
  readonly turtlePort?: StageTurtlePort;
  readonly databasePort?: JavaDatabasePort;
}

export interface JavaHostRuntime {
  readonly hostFunctions: readonly HostFunction[];
  getStdout(): string;
  getStderr(): string;
  readString(objId: ObjId, heap: HostCallContext["heap"]): string | null;
}

/**
 * Format a Java `double` matching `java.lang.Double.toString(double)` for
 * standard finite, zero, negative-zero, NaN, and Infinity values.
 */
export function formatJavaDouble(value: number): string {
  if (Number.isNaN(value)) return "NaN";
  if (value === Number.POSITIVE_INFINITY) return "Infinity";
  if (value === Number.NEGATIVE_INFINITY) return "-Infinity";
  if (Object.is(value, -0)) return "-0.0";
  if (value === 0) return "0.0";
  const abs = Math.abs(value);
  if (abs >= 1e-3 && abs < 1e7) {
    const s = String(value);
    if (!s.includes(".") && !s.includes("e") && !s.includes("E")) {
      return `${s}.0`;
    }
    return s;
  }
  // Scientific notation matching Java's `E` uppercase exponent without `+`
  const exp = value.toExponential();
  const [mantissa, rawExp] = exp.split("e");
  const cleanMantissa = mantissa!.includes(".") ? mantissa! : `${mantissa!}.0`;
  const cleanExp = rawExp!.startsWith("+") ? rawExp!.slice(1) : rawExp!;
  return `${cleanMantissa}E${cleanExp}`;
}

export function createJavaHostRuntime(
  initialStringLiterals: readonly string[],
  classNamesById: readonly string[],
  options: JavaHostRuntimeOptions = {},
): JavaHostRuntime {
  const stringTable: string[] = [...initialStringLiterals];
  const literalObjCache: ObjId[] = new Array<ObjId>(initialStringLiterals.length).fill(NULL_OBJ_ID);
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  let staticsObjId: ObjId = NULL_OBJ_ID;

  // Default fallback no-op turtle state if no StageTurtlePort is injected
  const fallbackTurtle: StageTurtlePort = {
    x: 0,
    y: 0,
    heading: 0,
    isPenDown: true,
    forward() {},
    backward() {},
    left() {},
    right() {},
    turnTo() {},
    moveTo() {},
    jumpTo() {},
    home() {},
    penUp() {},
    penDown() {},
    setColor() {},
    setWidth() {},
    beginFill() {},
    endFill() {},
    dot() {},
    circle() {},
    write() {},
  };
  const turtlePort: StageTurtlePort = options.turtlePort ?? fallbackTurtle;
  const databasePort: JavaDatabasePort | undefined = options.databasePort;
  let lastDbResult: JavaQueryExecutionResult | null = null;

  const stringClassDesc: ClassDescriptor = {
    id: STRING_CLASS_ID,
    name: "String",
    fieldKinds: [FieldKind.INT],
  };
  const integerClassDesc: ClassDescriptor = {
    id: INTEGER_CLASS_ID,
    name: "Integer",
    fieldKinds: [FieldKind.INT],
  };
  const builtinLayouts = buildClassLayouts([stringClassDesc, integerClassDesc]);
  const stringLayout: ClassLayout = builtinLayouts[0]!;
  const integerLayout: ClassLayout = builtinLayouts[1]!;
  const smallIntCache: ObjId[] = new Array<ObjId>(256).fill(NULL_OBJ_ID);

  function allocIntegerObj(ctx: HostCallContext, val: number): HostCallReturn {
    const intVal = val | 0;
    const cacheIdx = intVal >= -128 && intVal <= 127 ? intVal + 128 : -1;
    if (cacheIdx >= 0) {
      const cached = smallIntCache[cacheIdx] ?? NULL_OBJ_ID;
      if (cached !== NULL_OBJ_ID) {
        const rec = ctx.heap.get(cached);
        if (
          rec !== null &&
          rec.kind === HeapRecordKind.OBJECT &&
          rec.classId === INTEGER_CLASS_ID &&
          (rec.fieldsNum[0]! | 0) === intVal
        ) {
          return { kind: "ref", value: cached };
        }
      }
    }
    const obj = ctx.heap.allocObject(integerLayout);
    if (obj === null) {
      return {
        kind: "trap",
        trapKind: VmTrapKind.OutOfMemoryError,
        message: "Out of heap memory allocating Integer",
      };
    }
    obj.fieldsNum[0] = intVal;
    if (cacheIdx >= 0) {
      smallIntCache[cacheIdx] = obj.objId;
    }
    return { kind: "ref", value: obj.objId };
  }

  function allocStringObj(ctx: HostCallContext, text: string, literalIdx?: number): HostCallReturn {
    let strIdx: number;
    if (literalIdx !== undefined) {
      strIdx = literalIdx;
      const cached = literalObjCache[literalIdx] ?? NULL_OBJ_ID;
      if (cached !== NULL_OBJ_ID) {
        const rec = ctx.heap.get(cached);
        if (
          rec !== null &&
          rec.kind === HeapRecordKind.OBJECT &&
          rec.classId === STRING_CLASS_ID &&
          (rec.fieldsNum[0]! | 0) === strIdx
        ) {
          return { kind: "ref", value: cached };
        }
      }
    } else {
      strIdx = stringTable.length;
      stringTable.push(text);
    }

    let obj = ctx.heap.allocObject(stringLayout);
    if (obj === null) {
      return {
        kind: "trap",
        trapKind: VmTrapKind.OutOfMemoryError,
        message: "Out of heap memory allocating String",
      };
    }
    obj.fieldsNum[0] = strIdx;
    if (literalIdx !== undefined) {
      literalObjCache[literalIdx] = obj.objId;
    }
    return { kind: "ref", value: obj.objId };
  }

  function readStringOrNull(objId: ObjId, heap: HostCallContext["heap"]): string | null {
    if (objId === NULL_OBJ_ID) return null;
    const rec = heap.get(objId);
    if (rec === null || rec.kind !== HeapRecordKind.OBJECT || rec.classId !== STRING_CLASS_ID) {
      return null;
    }
    const idx = rec.fieldsNum[0]! | 0;
    return stringTable[idx] ?? "";
  }

  function refToDisplayString(objId: ObjId, heap: HostCallContext["heap"]): string {
    if (objId === NULL_OBJ_ID) return "null";
    const rec = heap.get(objId);
    if (rec === null) return "null";
    if (rec.kind === HeapRecordKind.OBJECT) {
      if (rec.classId === STRING_CLASS_ID) {
        const idx = rec.fieldsNum[0]! | 0;
        return stringTable[idx] ?? "";
      }
      if (rec.classId === INTEGER_CLASS_ID) {
        return String(rec.fieldsNum[0]! | 0);
      }
      const clsName = classNamesById[rec.classId] ?? `Class#${rec.classId}`;
      return `${clsName}@${objId.toString(16)}`;
    }
    return `[Array@${objId.toString(16)}]`;
  }

  const hostFunctions: HostFunction[] = new Array<HostFunction>(HostId.HOST_COUNT);

  hostFunctions[HostId.STR_CONST] = (ctx) => {
    const idx = ctx.readIntArg(0);
    return allocStringObj(ctx, stringTable[idx] ?? "", idx);
  };

  hostFunctions[HostId.STR_CONCAT] = (ctx) => {
    const a = refToDisplayString(ctx.readRefArg(0), ctx.heap);
    const b = refToDisplayString(ctx.readRefArg(1), ctx.heap);
    return allocStringObj(ctx, a + b);
  };

  hostFunctions[HostId.TO_STR_INT] = (ctx) => {
    return allocStringObj(ctx, String(ctx.readIntArg(0)));
  };

  hostFunctions[HostId.TO_STR_LONG] = (ctx) => {
    return allocStringObj(ctx, ctx.readLongArg(0).toString());
  };

  hostFunctions[HostId.TO_STR_DOUBLE] = (ctx) => {
    return allocStringObj(ctx, formatJavaDouble(ctx.readDoubleArg(0)));
  };

  hostFunctions[HostId.TO_STR_BOOL] = (ctx) => {
    return allocStringObj(ctx, ctx.readIntArg(0) !== 0 ? "true" : "false");
  };

  hostFunctions[HostId.TO_STR_CHAR] = (ctx) => {
    return allocStringObj(ctx, String.fromCharCode(ctx.readIntArg(0) & 0xffff));
  };

  hostFunctions[HostId.TO_STR_OBJ] = (ctx) => {
    const ref = ctx.readRefArg(0);
    return allocStringObj(ctx, refToDisplayString(ref, ctx.heap));
  };

  hostFunctions[HostId.PRINT_STR] = (ctx) => {
    const ref = ctx.readRefArg(0);
    const withNewline = ctx.readIntArg(1) !== 0;
    const text = refToDisplayString(ref, ctx.heap);
    stdoutChunks.push(withNewline ? `${text}\n` : text);
    return { kind: "void" };
  };

  hostFunctions[HostId.PRINTLN_EMPTY] = () => {
    stdoutChunks.push("\n");
    return { kind: "void" };
  };

  hostFunctions[HostId.STR_LENGTH] = (ctx) => {
    const s = readStringOrNull(ctx.readRefArg(0), ctx.heap);
    if (s === null) {
      return { kind: "trap", trapKind: VmTrapKind.NullPointerException, message: "Cannot invoke String.length() on null" };
    }
    return { kind: "int", value: s.length };
  };

  hostFunctions[HostId.STR_CHAR_AT] = (ctx) => {
    const s = readStringOrNull(ctx.readRefArg(0), ctx.heap);
    if (s === null) {
      return { kind: "trap", trapKind: VmTrapKind.NullPointerException, message: "Cannot invoke String.charAt() on null" };
    }
    const idx = ctx.readIntArg(1);
    if (idx < 0 || idx >= s.length) {
      return {
        kind: "trap",
        trapKind: VmTrapKind.StringIndexOutOfBoundsException,
        message: `String index out of range: ${idx}`,
      };
    }
    return { kind: "int", value: s.charCodeAt(idx) };
  };

  hostFunctions[HostId.STR_SUBSTRING1] = (ctx) => {
    const s = readStringOrNull(ctx.readRefArg(0), ctx.heap);
    if (s === null) {
      return { kind: "trap", trapKind: VmTrapKind.NullPointerException, message: "Cannot invoke String.substring() on null" };
    }
    const start = ctx.readIntArg(1);
    if (start < 0 || start > s.length) {
      return {
        kind: "trap",
        trapKind: VmTrapKind.StringIndexOutOfBoundsException,
        message: `String index out of range: ${start}`,
      };
    }
    return allocStringObj(ctx, s.slice(start));
  };

  hostFunctions[HostId.STR_SUBSTRING2] = (ctx) => {
    const s = readStringOrNull(ctx.readRefArg(0), ctx.heap);
    if (s === null) {
      return { kind: "trap", trapKind: VmTrapKind.NullPointerException, message: "Cannot invoke String.substring() on null" };
    }
    const start = ctx.readIntArg(1);
    const end = ctx.readIntArg(2);
    if (start < 0 || end > s.length || start > end) {
      return {
        kind: "trap",
        trapKind: VmTrapKind.StringIndexOutOfBoundsException,
        message: `Range [${start}, ${end}) out of bounds for length ${s.length}`,
      };
    }
    return allocStringObj(ctx, s.slice(start, end));
  };

  hostFunctions[HostId.STR_EQUALS] = (ctx) => {
    const s = readStringOrNull(ctx.readRefArg(0), ctx.heap);
    if (s === null) {
      return { kind: "trap", trapKind: VmTrapKind.NullPointerException, message: "Cannot invoke String.equals() on null" };
    }
    const other = readStringOrNull(ctx.readRefArg(1), ctx.heap);
    return { kind: "int", value: other !== null && s === other ? 1 : 0 };
  };

  hostFunctions[HostId.STR_INDEX_OF1] = (ctx) => {
    const s = readStringOrNull(ctx.readRefArg(0), ctx.heap);
    const sub = readStringOrNull(ctx.readRefArg(1), ctx.heap);
    if (s === null || sub === null) {
      return { kind: "trap", trapKind: VmTrapKind.NullPointerException, message: "NullPointerException in String.indexOf" };
    }
    return { kind: "int", value: s.indexOf(sub) };
  };

  hostFunctions[HostId.STR_INDEX_OF2] = (ctx) => {
    const s = readStringOrNull(ctx.readRefArg(0), ctx.heap);
    const sub = readStringOrNull(ctx.readRefArg(1), ctx.heap);
    if (s === null || sub === null) {
      return { kind: "trap", trapKind: VmTrapKind.NullPointerException, message: "NullPointerException in String.indexOf" };
    }
    const from = ctx.readIntArg(2);
    return { kind: "int", value: s.indexOf(sub, Math.max(0, from)) };
  };

  hostFunctions[HostId.STR_TO_UPPER] = (ctx) => {
    const s = readStringOrNull(ctx.readRefArg(0), ctx.heap);
    if (s === null) {
      return { kind: "trap", trapKind: VmTrapKind.NullPointerException, message: "Cannot invoke String.toUpperCase() on null" };
    }
    return allocStringObj(ctx, s.toUpperCase());
  };

  hostFunctions[HostId.STR_TO_LOWER] = (ctx) => {
    const s = readStringOrNull(ctx.readRefArg(0), ctx.heap);
    if (s === null) {
      return { kind: "trap", trapKind: VmTrapKind.NullPointerException, message: "Cannot invoke String.toLowerCase() on null" };
    }
    return allocStringObj(ctx, s.toLowerCase());
  };

  hostFunctions[HostId.STR_TRIM] = (ctx) => {
    const s = readStringOrNull(ctx.readRefArg(0), ctx.heap);
    if (s === null) {
      return { kind: "trap", trapKind: VmTrapKind.NullPointerException, message: "Cannot invoke String.trim() on null" };
    }
    return allocStringObj(ctx, s.trim());
  };

  hostFunctions[HostId.STR_CONTAINS] = (ctx) => {
    const s = readStringOrNull(ctx.readRefArg(0), ctx.heap);
    const sub = readStringOrNull(ctx.readRefArg(1), ctx.heap);
    if (s === null || sub === null) {
      return { kind: "trap", trapKind: VmTrapKind.NullPointerException, message: "NullPointerException in String.contains" };
    }
    return { kind: "int", value: s.includes(sub) ? 1 : 0 };
  };

  hostFunctions[HostId.STR_STARTS_WITH] = (ctx) => {
    const s = readStringOrNull(ctx.readRefArg(0), ctx.heap);
    const p = readStringOrNull(ctx.readRefArg(1), ctx.heap);
    if (s === null || p === null) {
      return { kind: "trap", trapKind: VmTrapKind.NullPointerException, message: "NullPointerException in String.startsWith" };
    }
    return { kind: "int", value: s.startsWith(p) ? 1 : 0 };
  };

  hostFunctions[HostId.STR_ENDS_WITH] = (ctx) => {
    const s = readStringOrNull(ctx.readRefArg(0), ctx.heap);
    const p = readStringOrNull(ctx.readRefArg(1), ctx.heap);
    if (s === null || p === null) {
      return { kind: "trap", trapKind: VmTrapKind.NullPointerException, message: "NullPointerException in String.endsWith" };
    }
    return { kind: "int", value: s.endsWith(p) ? 1 : 0 };
  };

  hostFunctions[HostId.STR_IS_EMPTY] = (ctx) => {
    const s = readStringOrNull(ctx.readRefArg(0), ctx.heap);
    if (s === null) {
      return { kind: "trap", trapKind: VmTrapKind.NullPointerException, message: "Cannot invoke String.isEmpty() on null" };
    }
    return { kind: "int", value: s.length === 0 ? 1 : 0 };
  };

  hostFunctions[HostId.STR_COMPARE_TO] = (ctx) => {
    const s = readStringOrNull(ctx.readRefArg(0), ctx.heap);
    const o = readStringOrNull(ctx.readRefArg(1), ctx.heap);
    if (s === null || o === null) {
      return { kind: "trap", trapKind: VmTrapKind.NullPointerException, message: "NullPointerException in String.compareTo" };
    }
    const len = Math.min(s.length, o.length);
    for (let i = 0; i < len; i++) {
      const diff = s.charCodeAt(i) - o.charCodeAt(i);
      if (diff !== 0) return { kind: "int", value: diff };
    }
    return { kind: "int", value: s.length - o.length };
  };

  hostFunctions[HostId.STR_REPLACE] = (ctx) => {
    const s = readStringOrNull(ctx.readRefArg(0), ctx.heap);
    const target = readStringOrNull(ctx.readRefArg(1), ctx.heap);
    const replacement = readStringOrNull(ctx.readRefArg(2), ctx.heap);
    if (s === null || target === null || replacement === null) {
      return { kind: "trap", trapKind: VmTrapKind.NullPointerException, message: "NullPointerException in String.replace" };
    }
    return allocStringObj(ctx, s.split(target).join(replacement));
  };

  hostFunctions[HostId.MATH_ABS_INT] = (ctx) => {
    const v = ctx.readIntArg(0);
    return { kind: "int", value: v < 0 ? (-v) | 0 : v };
  };

  hostFunctions[HostId.MATH_ABS_LONG] = (ctx) => {
    const v = ctx.readLongArg(0);
    return { kind: "long", value: v < 0n ? BigInt.asIntN(64, -v) : v };
  };

  hostFunctions[HostId.MATH_ABS_DOUBLE] = (ctx) => {
    return { kind: "double", value: Math.abs(ctx.readDoubleArg(0)) };
  };

  hostFunctions[HostId.MATH_MIN_INT] = (ctx) => {
    const a = ctx.readIntArg(0);
    const b = ctx.readIntArg(1);
    return { kind: "int", value: a < b ? a : b };
  };

  hostFunctions[HostId.MATH_MIN_LONG] = (ctx) => {
    const a = ctx.readLongArg(0);
    const b = ctx.readLongArg(1);
    return { kind: "long", value: a < b ? a : b };
  };

  hostFunctions[HostId.MATH_MIN_DOUBLE] = (ctx) => {
    return { kind: "double", value: Math.min(ctx.readDoubleArg(0), ctx.readDoubleArg(1)) };
  };

  hostFunctions[HostId.MATH_MAX_INT] = (ctx) => {
    const a = ctx.readIntArg(0);
    const b = ctx.readIntArg(1);
    return { kind: "int", value: a > b ? a : b };
  };

  hostFunctions[HostId.MATH_MAX_LONG] = (ctx) => {
    const a = ctx.readLongArg(0);
    const b = ctx.readLongArg(1);
    return { kind: "long", value: a > b ? a : b };
  };

  hostFunctions[HostId.MATH_MAX_DOUBLE] = (ctx) => {
    return { kind: "double", value: Math.max(ctx.readDoubleArg(0), ctx.readDoubleArg(1)) };
  };

  hostFunctions[HostId.MATH_SQRT] = (ctx) => {
    return { kind: "double", value: Math.sqrt(ctx.readDoubleArg(0)) };
  };

  hostFunctions[HostId.MATH_POW] = (ctx) => {
    return { kind: "double", value: Math.pow(ctx.readDoubleArg(0), ctx.readDoubleArg(1)) };
  };

  hostFunctions[HostId.MATH_FLOOR] = (ctx) => {
    return { kind: "double", value: Math.floor(ctx.readDoubleArg(0)) };
  };

  hostFunctions[HostId.MATH_CEIL] = (ctx) => {
    return { kind: "double", value: Math.ceil(ctx.readDoubleArg(0)) };
  };

  hostFunctions[HostId.MATH_ROUND] = (ctx) => {
    const v = ctx.readDoubleArg(0);
    if (Number.isNaN(v)) return { kind: "long", value: 0n };
    if (v >= 9223372036854775808) {
      return { kind: "long", value: 9223372036854775807n };
    }
    if (v <= -9223372036854775808) {
      return { kind: "long", value: -9223372036854775808n };
    }
    if (Math.abs(v) >= 4503599627370496) {
      return { kind: "long", value: BigInt(v) };
    }
    return { kind: "long", value: BigInt(Math.floor(v + 0.5)) };
  };

  hostFunctions[HostId.MATH_SIN] = (ctx) => {
    return { kind: "double", value: Math.sin(ctx.readDoubleArg(0)) };
  };

  hostFunctions[HostId.MATH_COS] = (ctx) => {
    return { kind: "double", value: Math.cos(ctx.readDoubleArg(0)) };
  };

  hostFunctions[HostId.INT_PARSE_INT] = (ctx) => {
    const s = readStringOrNull(ctx.readRefArg(0), ctx.heap);
    if (s === null) {
      return { kind: "trap", trapKind: VmTrapKind.NumberFormatException, message: "Cannot parse null string" };
    }
    if (!/^[+-]?\d+$/.test(s)) {
      return { kind: "trap", trapKind: VmTrapKind.NumberFormatException, message: `For input string: "${s}"` };
    }
    const big = BigInt(s);
    if (big < -2147483648n || big > 2147483647n) {
      return { kind: "trap", trapKind: VmTrapKind.NumberFormatException, message: `For input string: "${s}"` };
    }
    return { kind: "int", value: Number(big) | 0 };
  };

  hostFunctions[HostId.DOUBLE_PARSE_DOUBLE] = (ctx) => {
    const s = readStringOrNull(ctx.readRefArg(0), ctx.heap);
    if (s === null) {
      return { kind: "trap", trapKind: VmTrapKind.NullPointerException, message: "NullPointerException in Double.parseDouble" };
    }
    // Java Double.parseDouble trims leading/trailing ASCII control & space chars (<= 0x20)
    let start = 0;
    let end = s.length;
    while (start < end && s.charCodeAt(start) <= 0x20) start++;
    while (end > start && s.charCodeAt(end - 1) <= 0x20) end--;
    const trimmed = s.slice(start, end);
    if (trimmed.length === 0) {
      return { kind: "trap", trapKind: VmTrapKind.NumberFormatException, message: "empty String" };
    }
    if (trimmed === "NaN" || trimmed === "+NaN" || trimmed === "-NaN") {
      return { kind: "double", value: Number.NaN };
    }
    if (trimmed === "Infinity" || trimmed === "+Infinity") {
      return { kind: "double", value: Number.POSITIVE_INFINITY };
    }
    if (trimmed === "-Infinity") {
      return { kind: "double", value: Number.NEGATIVE_INFINITY };
    }
    if (!/^[+-]?(?:(?:\d+\.?\d*)|(?:\.\d+))(?:[eE][+-]?\d+)?[fFdD]?$/.test(trimmed)) {
      return { kind: "trap", trapKind: VmTrapKind.NumberFormatException, message: `For input string: "${s}"` };
    }
    const clean = /[fFdD]$/.test(trimmed) ? trimmed.slice(0, -1) : trimmed;
    const n = Number(clean);
    if (Number.isNaN(n)) {
      return { kind: "trap", trapKind: VmTrapKind.NumberFormatException, message: `For input string: "${s}"` };
    }
    return { kind: "double", value: n };
  };

  hostFunctions[HostId.DOUBLE_IS_NAN] = (ctx) => {
    return { kind: "int", value: Number.isNaN(ctx.readDoubleArg(0)) ? 1 : 0 };
  };

  hostFunctions[HostId.DOUBLE_IS_INFINITE] = (ctx) => {
    const v = ctx.readDoubleArg(0);
    return { kind: "int", value: !Number.isFinite(v) && !Number.isNaN(v) ? 1 : 0 };
  };

  hostFunctions[HostId.SET_STATICS_OBJ] = (ctx) => {
    staticsObjId = ctx.readRefArg(0);
    return { kind: "void" };
  };

  hostFunctions[HostId.GET_STATICS_OBJ] = () => {
    return { kind: "ref", value: staticsObjId };
  };

  hostFunctions[HostId.STR_CONCAT_STRICT] = (ctx) => {
    const a = readStringOrNull(ctx.readRefArg(0), ctx.heap);
    if (a === null) {
      return { kind: "trap", trapKind: VmTrapKind.NullPointerException, message: "Cannot invoke String.concat() on null" };
    }
    const b = readStringOrNull(ctx.readRefArg(1), ctx.heap);
    if (b === null) {
      return { kind: "trap", trapKind: VmTrapKind.NullPointerException, message: "Cannot pass null to String.concat()" };
    }
    return allocStringObj(ctx, a + b);
  };

  hostFunctions[HostId.OBJ_EQUALS] = (ctx) => {
    const recv = ctx.readRefArg(0);
    if (recv === NULL_OBJ_ID) {
      return { kind: "trap", trapKind: VmTrapKind.NullPointerException, message: "Cannot invoke Object.equals() on null" };
    }
    const other = ctx.readRefArg(1);
    const s1 = readStringOrNull(recv, ctx.heap);
    if (s1 !== null) {
      const s2 = readStringOrNull(other, ctx.heap);
      return { kind: "int", value: s2 !== null && s1 === s2 ? 1 : 0 };
    }
    const r1 = ctx.heap.get(recv);
    if (r1 !== null && r1.kind === HeapRecordKind.OBJECT && r1.classId === INTEGER_CLASS_ID) {
      const r2 = other === NULL_OBJ_ID ? null : ctx.heap.get(other);
      if (r2 !== null && r2.kind === HeapRecordKind.OBJECT && r2.classId === INTEGER_CLASS_ID) {
        return { kind: "int", value: (r1.fieldsNum[0]! | 0) === (r2.fieldsNum[0]! | 0) ? 1 : 0 };
      }
      return { kind: "int", value: 0 };
    }
    return { kind: "int", value: recv === other ? 1 : 0 };
  };

  hostFunctions[HostId.OBJ_TO_STRING] = (ctx) => {
    const recv = ctx.readRefArg(0);
    if (recv === NULL_OBJ_ID) {
      return { kind: "trap", trapKind: VmTrapKind.NullPointerException, message: "Cannot invoke Object.toString() on null" };
    }
    return allocStringObj(ctx, refToDisplayString(recv, ctx.heap));
  };

  hostFunctions[HostId.TRAP_CLASS_CAST] = () => {
    return { kind: "trap", trapKind: VmTrapKind.ClassCastException, message: "ClassCastException" };
  };

  hostFunctions[HostId.TRAP_ASSERTION_FAILED] = (ctx) => {
    const msg = readStringOrNull(ctx.readRefArg(0), ctx.heap) ?? "Assertion failed";
    return { kind: "trap", trapKind: VmTrapKind.AssertionFailedError, message: msg };
  };

  hostFunctions[HostId.TURTLE_FORWARD] = (ctx) => {
    turtlePort.forward(ctx.readDoubleArg(0));
    return { kind: "void" };
  };
  hostFunctions[HostId.TURTLE_BACKWARD] = (ctx) => {
    turtlePort.backward(ctx.readDoubleArg(0));
    return { kind: "void" };
  };
  hostFunctions[HostId.TURTLE_LEFT] = (ctx) => {
    turtlePort.left(ctx.readDoubleArg(0));
    return { kind: "void" };
  };
  hostFunctions[HostId.TURTLE_RIGHT] = (ctx) => {
    turtlePort.right(ctx.readDoubleArg(0));
    return { kind: "void" };
  };
  hostFunctions[HostId.TURTLE_TURN_TO] = (ctx) => {
    turtlePort.turnTo(ctx.readDoubleArg(0));
    return { kind: "void" };
  };
  hostFunctions[HostId.TURTLE_MOVE_TO] = (ctx) => {
    turtlePort.moveTo(ctx.readDoubleArg(0), ctx.readDoubleArg(1));
    return { kind: "void" };
  };
  hostFunctions[HostId.TURTLE_JUMP_TO] = (ctx) => {
    turtlePort.jumpTo(ctx.readDoubleArg(0), ctx.readDoubleArg(1));
    return { kind: "void" };
  };
  hostFunctions[HostId.TURTLE_HOME] = () => {
    turtlePort.home();
    return { kind: "void" };
  };
  hostFunctions[HostId.TURTLE_PEN_UP] = () => {
    turtlePort.penUp();
    return { kind: "void" };
  };
  hostFunctions[HostId.TURTLE_PEN_DOWN] = () => {
    turtlePort.penDown();
    return { kind: "void" };
  };
  hostFunctions[HostId.TURTLE_SET_COLOR] = (ctx) => {
    const color = readStringOrNull(ctx.readRefArg(0), ctx.heap) ?? "#0072B2";
    turtlePort.setColor(color);
    return { kind: "void" };
  };
  hostFunctions[HostId.TURTLE_SET_WIDTH] = (ctx) => {
    turtlePort.setWidth(ctx.readDoubleArg(0));
    return { kind: "void" };
  };
  hostFunctions[HostId.TURTLE_BEGIN_FILL] = () => {
    turtlePort.beginFill();
    return { kind: "void" };
  };
  hostFunctions[HostId.TURTLE_END_FILL] = () => {
    turtlePort.endFill();
    return { kind: "void" };
  };
  hostFunctions[HostId.TURTLE_DOT] = (ctx) => {
    turtlePort.dot(ctx.readDoubleArg(0));
    return { kind: "void" };
  };
  hostFunctions[HostId.TURTLE_CIRCLE] = (ctx) => {
    turtlePort.circle(ctx.readDoubleArg(0));
    return { kind: "void" };
  };
  hostFunctions[HostId.TURTLE_WRITE] = (ctx) => {
    const text = readStringOrNull(ctx.readRefArg(0), ctx.heap) ?? "";
    turtlePort.write(text);
    return { kind: "void" };
  };
  hostFunctions[HostId.TURTLE_GET_X] = () => {
    return { kind: "double", value: turtlePort.x };
  };
  hostFunctions[HostId.TURTLE_GET_Y] = () => {
    return { kind: "double", value: turtlePort.y };
  };
  hostFunctions[HostId.TURTLE_GET_HEADING] = () => {
    return { kind: "double", value: turtlePort.heading };
  };
  hostFunctions[HostId.TURTLE_IS_PEN_DOWN] = () => {
    return { kind: "int", value: turtlePort.isPenDown ? 1 : 0 };
  };

  hostFunctions[HostId.TRAP_INDEX_OUT_OF_BOUNDS] = (ctx) => {
    const msg = readStringOrNull(ctx.readRefArg(0), ctx.heap) ?? "Index out of bounds";
    return { kind: "trap", trapKind: VmTrapKind.IndexOutOfBoundsException, message: msg };
  };

  hostFunctions[HostId.OBJ_HASH_CODE] = (ctx) => {
    const ref = ctx.readRefArg(0);
    if (ref === NULL_OBJ_ID) {
      return { kind: "int", value: 0 };
    }
    const rec = ctx.heap.get(ref);
    if (rec === null) {
      return { kind: "int", value: 0 };
    }
    if (rec.kind === HeapRecordKind.OBJECT) {
      if (rec.classId === STRING_CLASS_ID) {
        const s = stringTable[rec.fieldsNum[0]! | 0] ?? "";
        let h = 0;
        for (let i = 0; i < s.length; i++) {
          h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
        }
        return { kind: "int", value: h };
      }
      if (rec.classId === INTEGER_CLASS_ID) {
        return { kind: "int", value: rec.fieldsNum[0]! | 0 };
      }
    }
    return { kind: "int", value: ref | 0 };
  };

  hostFunctions[HostId.BOX_INT] = (ctx) => {
    return allocIntegerObj(ctx, ctx.readIntArg(0));
  };

  hostFunctions[HostId.UNBOX_INT] = (ctx) => {
    const ref = ctx.readRefArg(0);
    if (ref === NULL_OBJ_ID) {
      return {
        kind: "trap",
        trapKind: VmTrapKind.NullPointerException,
        message: "Cannot unbox null Integer",
      };
    }
    const rec = ctx.heap.get(ref);
    if (rec === null || rec.kind !== HeapRecordKind.OBJECT || rec.classId !== INTEGER_CLASS_ID) {
      return {
        kind: "trap",
        trapKind: VmTrapKind.ClassCastException,
        message: "Expected Integer object for unboxing",
      };
    }
    return { kind: "int", value: rec.fieldsNum[0]! | 0 };
  };

  hostFunctions[HostId.DB_EXECUTE] = (ctx) => {
    const sql = readStringOrNull(ctx.readRefArg(0), ctx.heap);
    if (sql === null) {
      lastDbResult = {
        ok: false,
        errorMessage: "SQL-Anweisung darf nicht null sein.",
      };
      return { kind: "int", value: 0 };
    }
    if (databasePort === undefined) {
      lastDbResult = {
        ok: false,
        errorMessage: "Keine Datenbankverbindung konfiguriert.",
      };
      return { kind: "int", value: 0 };
    }
    try {
      lastDbResult = databasePort.executeStatement(sql);
      return { kind: "int", value: lastDbResult.ok ? 1 : 0 };
    } catch (err: unknown) {
      lastDbResult = {
        ok: false,
        errorMessage: err instanceof Error ? err.message : String(err),
      };
      return { kind: "int", value: 0 };
    }
  };

  hostFunctions[HostId.DB_GET_ERROR] = (ctx) => {
    const msg = lastDbResult?.errorMessage;
    if (msg === undefined || msg === null) {
      return { kind: "ref", value: NULL_OBJ_ID };
    }
    return allocStringObj(ctx, msg);
  };

  hostFunctions[HostId.DB_GET_ROW_COUNT] = () => {
    return { kind: "int", value: lastDbResult?.data?.length ?? 0 };
  };

  hostFunctions[HostId.DB_GET_COL_COUNT] = () => {
    return { kind: "int", value: lastDbResult?.columnNames?.length ?? 0 };
  };

  hostFunctions[HostId.DB_GET_COL_NAME] = (ctx) => {
    const col = ctx.readIntArg(0);
    const name = lastDbResult?.columnNames?.[col];
    if (name === undefined || name === null) {
      return { kind: "ref", value: NULL_OBJ_ID };
    }
    return allocStringObj(ctx, name);
  };

  hostFunctions[HostId.DB_GET_COL_TYPE] = (ctx) => {
    const col = ctx.readIntArg(0);
    const colType = lastDbResult?.columnTypes?.[col];
    if (colType === undefined || colType === null) {
      return { kind: "ref", value: NULL_OBJ_ID };
    }
    return allocStringObj(ctx, colType);
  };

  hostFunctions[HostId.DB_GET_CELL] = (ctx) => {
    const row = ctx.readIntArg(0);
    const col = ctx.readIntArg(1);
    const cell = lastDbResult?.data?.[row]?.[col];
    if (cell === undefined || cell === null) {
      return { kind: "ref", value: NULL_OBJ_ID };
    }
    return allocStringObj(ctx, cell);
  };

  hostFunctions[HostId.DB_CLOSE] = () => {
    lastDbResult = null;
    if (databasePort?.close !== undefined) {
      try {
        databasePort.close();
      } catch {
        // Swallow port teardown errors so DatabaseConnector.close() never crashes the VM uncaught.
      }
    }
    return { kind: "void" };
  };

  const doubleHashBuf = new ArrayBuffer(8);
  const doubleHashF64 = new Float64Array(doubleHashBuf);
  const doubleHashI32 = new Int32Array(doubleHashBuf);

  hostFunctions[HostId.DOUBLE_EQUALS_BITS] = (ctx) => {
    const a = ctx.readDoubleArg(0);
    const b = ctx.readDoubleArg(1);
    return { kind: "int", value: Object.is(a, b) ? 1 : 0 };
  };

  hostFunctions[HostId.DOUBLE_HASH_CODE] = (ctx) => {
    const v = ctx.readDoubleArg(0);
    if (Number.isNaN(v)) {
      return { kind: "int", value: 0x7ff80000 };
    }
    doubleHashF64[0] = v;
    return { kind: "int", value: (doubleHashI32[0]! ^ doubleHashI32[1]!) | 0 };
  };

  hostFunctions[HostId.TRAP_ILLEGAL_ARGUMENT] = (ctx) => {
    const msg = readStringOrNull(ctx.readRefArg(0), ctx.heap) ?? "Illegal argument";
    return { kind: "trap", trapKind: VmTrapKind.IllegalArgumentException, message: msg };
  };

  hostFunctions[HostId.TRAP_NULL_POINTER] = (ctx) => {
    const msg = readStringOrNull(ctx.readRefArg(0), ctx.heap) ?? "NullPointerException";
    return { kind: "trap", trapKind: VmTrapKind.NullPointerException, message: msg };
  };

  return {
    hostFunctions,
    getStdout(): string {
      return stdoutChunks.join("");
    },
    getStderr(): string {
      return stderrChunks.join("");
    },
    readString(objId: ObjId, heap: HostCallContext["heap"]): string | null {
      return readStringOrNull(objId, heap);
    },
  };
}

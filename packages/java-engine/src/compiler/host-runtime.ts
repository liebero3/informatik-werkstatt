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
  OUT_OF_MEMORY_MESSAGE,
  VmTrapKind,
  type ClassLayout,
  type HeapObjectRecord,
  type HostCallContext,
  type HostCallReturn,
  type HostFunction,
  type ObjId,
  type RegisterVm,
  type VmExceptionSupport,
} from "../vm/index.js";
import { createExceptionHost, type ExceptionHostOptions } from "./host-exceptions.js";
import { createTextHostFunctions, DEFAULT_RANDOM_SEED, MAX_TEXT_LENGTH, nullArgument } from "./host-text.js";
import {
  compareTexts,
  createWrapperHost,
  equalWrapped,
  hashDouble,
  hashWrapped,
  readWrapped,
  WRAPPER_CLASSES,
  type WrappedValue,
} from "./host-wrappers.js";
import { copyText } from "./java-chars.js";
import { displayThrowableName } from "../semantics/java-throwables.js";

export const STRING_CLASS_ID = 0;
export const STATICS_CLASS_ID = 1;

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
  GRID_MOVE: 90,
  GRID_TURN_LEFT: 91,
  GRID_TURN_RIGHT: 92,
  GRID_PICK_UP: 93,
  GRID_PUT_DOWN: 94,
  GRID_SET_MARKER: 95,
  GRID_CLEAR_MARKER: 96,
  GRID_IS_FRONT_CLEAR: 97,
  GRID_IS_LEFT_CLEAR: 98,
  GRID_IS_RIGHT_CLEAR: 99,
  GRID_IS_ON_ITEM: 100,
  GRID_IS_ON_GOAL: 101,
  GRID_GET_X: 102,
  GRID_GET_Y: 103,
  GRID_GET_HEADING: 104,
  GRID_SET_TILE: 105,
  GRID_SET_LABEL: 106,
  PIXEL_CREATE: 107,
  PIXEL_GET_WIDTH: 108,
  PIXEL_GET_HEIGHT: 109,
  PIXEL_GET_RED: 110,
  PIXEL_GET_GREEN: 111,
  PIXEL_GET_BLUE: 112,
  PIXEL_SET_PIXEL: 113,
  PIXEL_FILL: 114,
  PIXEL_FILL_RECT: 115,
  PIXEL_DRAW_LINE: 116,
  PIXEL_FLUSH: 117,
  PLOT_CREATE: 118,
  PLOT_ADD_LINE: 119,
  PLOT_ADD_SCATTER: 120,
  PLOT_ADD_BAR: 121,
  PLOT_SHOW: 122,
  GET_SYSTEM_IN: 123,
  STDIN_READ_CHUNK: 124,
  STDIN_IS_VALID_INT: 125,
  STDIN_IS_VALID_DOUBLE: 126,
  TRAP_NO_SUCH_ELEMENT: 127,
  TRAP_INPUT_MISMATCH: 128,
  TRAP_ILLEGAL_STATE: 129,
  STR_INDEX_OF_CHAR: 130,
  STR_LAST_INDEX_OF: 131,
  STR_LAST_INDEX_OF_CHAR: 132,
  STR_REPLACE_CHAR: 133,
  STR_EQUALS_IGNORE_CASE: 134,
  STR_COMPARE_TO_IGNORE_CASE: 135,
  STR_REPEAT: 136,
  STR_IS_BLANK: 137,
  STR_TO_CHAR_ARRAY: 138,
  STR_FROM_CHAR_ARRAY: 139,
  STR_SPLIT: 140,
  STR_JOIN: 141,
  STR_FORMAT: 142,
  CHAR_IS_DIGIT: 143,
  CHAR_IS_LETTER: 144,
  CHAR_IS_LETTER_OR_DIGIT: 145,
  CHAR_IS_UPPER_CASE: 146,
  CHAR_IS_LOWER_CASE: 147,
  CHAR_IS_WHITESPACE: 148,
  CHAR_TO_UPPER_CASE: 149,
  CHAR_TO_LOWER_CASE: 150,
  CHAR_GET_NUMERIC_VALUE: 151,
  MATH_RANDOM: 152,
  CHAR_TO_STRING: 153,
  TRAP_STRING_INDEX_OUT_OF_BOUNDS: 154,
  EXCEPTION_CAPTURE_TRACE: 155,
  EXCEPTION_CLASS_NAME: 156,
  EXCEPTION_PRINT_TRACE: 157,
  BOX_LONG: 158,
  BOX_DOUBLE: 159,
  BOX_CHAR: 160,
  BOX_BOOLEAN: 161,
  UNBOX_LONG: 162,
  UNBOX_DOUBLE: 163,
  UNBOX_CHAR: 164,
  UNBOX_BOOLEAN: 165,
  NUMBER_INT_VALUE: 166,
  NUMBER_LONG_VALUE: 167,
  NUMBER_DOUBLE_VALUE: 168,
  COMPARE_OBJECTS: 169,
  COMPARE_INTS: 170,
  COMPARE_LONGS: 171,
  COMPARE_CHARS: 172,
  COMPARE_DOUBLES: 173,
  LONG_PARSE_LONG: 174,
  BOOLEAN_PARSE_BOOLEAN: 175,
  TRAP_CONCURRENT_MODIFICATION: 176,
  TRAP_UNSUPPORTED_OPERATION: 177,
  TRAP_MISSING_ELEMENT: 178,
  TRAP_WRONG_STATE: 179,
  BOX_BYTE: 180,
  BOX_SHORT: 181,
  UNBOX_BYTE: 182,
  UNBOX_SHORT: 183,
  BYTE_PARSE_BYTE: 184,
  SHORT_PARSE_SHORT: 185,
  MATH_ROUND_WHOLE: 186,
  HOST_COUNT: 187,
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

/**
 * Pure 0-DOM port interface for `@oide/stage` `GridWorld` / `GridRobot`.
 * Keeps `@oide/java-engine` 100% dependency-free.
 */
export interface StageGridPort {
  move(): unknown;
  turnLeft(): unknown;
  turnRight(): unknown;
  pickUp(): unknown;
  putDown(): unknown;
  setMarker(): unknown;
  clearMarker(): unknown;
  isFrontClear(): boolean;
  isLeftClear(): boolean;
  isRightClear(): boolean;
  isOnItem(): boolean;
  isOnGoal(): boolean;
  getX(): number;
  getY(): number;
  getHeading(): number;
  setTile(x: number, y: number, kind: string): unknown;
  setLabel(x: number, y: number, label: string): unknown;
}

/**
 * Pure 0-DOM port interface for `@oide/stage` `PixelCanvas`.
 * Keeps `@oide/java-engine` 100% dependency-free.
 */
export interface StagePixelPort {
  create(width: number, height: number): number;
  getWidth(id: number): number;
  getHeight(id: number): number;
  getRed(id: number, x: number, y: number): number;
  getGreen(id: number, x: number, y: number): number;
  getBlue(id: number, x: number, y: number): number;
  setPixel(id: number, x: number, y: number, r: number, g: number, b: number): unknown;
  fill(id: number, r: number, g: number, b: number): unknown;
  fillRect(
    id: number,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number,
    g: number,
    b: number,
  ): unknown;
  drawLine(
    id: number,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    r: number,
    g: number,
    b: number,
  ): unknown;
  flush(id: number): unknown;
}

/**
 * Pure 0-DOM port interface for `@oide/stage` `Plot`.
 * Keeps `@oide/java-engine` 100% dependency-free.
 */
export interface StagePlotPort {
  create(title: string, xLabel: string, yLabel: string): number;
  addLine(
    id: number,
    xs: readonly number[],
    ys: readonly number[],
    label: string,
    color?: string,
  ): unknown;
  addScatter(
    id: number,
    xs: readonly number[],
    ys: readonly number[],
    label: string,
    color?: string,
  ): unknown;
  addBar(
    id: number,
    xs: readonly number[],
    ys: readonly number[],
    label: string,
    color?: string,
  ): unknown;
  show(id: number): unknown;
}

export interface JavaHostRuntimeOptions {
  readonly turtlePort?: StageTurtlePort;
  readonly databasePort?: JavaDatabasePort;
  readonly gridPort?: StageGridPort;
  readonly pixelPort?: StagePixelPort;
  readonly plotPort?: StagePlotPort;
  /** Pre-buffered raw stdin text (deterministic across browser, Worker, and Node grader). */
  readonly stdin?: string;
  /** Pre-buffered stdin lines (each line is delivered with a trailing `\\n`). */
  readonly stdinLines?: readonly string[];
  /**
   * When `true`, exhausting stdin suspends execution with `VmYield.WaitingForInput`
   * instead of returning EOF, allowing callers/Workers to prompt and resume without `SharedArrayBuffer`.
   */
  readonly interactiveInput?: boolean;
  /** Optional synchronous callback invoked when stdin is exhausted; return `null` for EOF. */
  readonly onReadLine?: (prompt: string) => string | null;
  /** Start value of `Math.random()`; equal seeds give equal sequences. */
  readonly randomSeed?: number;
  /** Longest output kept; reaching it ends the current `vm.runSlice()`. Default: unlimited. */
  readonly maxOutputLength?: number;
  /** The program, if it contains the exception classes. */
  readonly exceptions?: Pick<ExceptionHostOptions, "table" | "program" | "lineTable">;
}

export interface JavaHostRuntime {
  readonly hostFunctions: readonly HostFunction[];
  /** Set if the program contains the exception classes. */
  readonly exceptionSupport?: VmExceptionSupport;
  getStdout(): string;
  /** `getStdout().length` without building the text. */
  getStdoutLength(): number;
  getStderr(): string;
  /** `getStderr().length` without building the text. */
  getStderrLength(): number;
  readString(objId: ObjId, heap: HostCallContext["heap"]): string | null;
  /** Enqueue an interactive input line (or `null` for EOF) before resuming a suspended VM. */
  provideInputLine(line: string | null): void;
  isOutputFull(): boolean;
  /**
   * Frees the texts of strings the program no longer uses, once enough have piled up.
   * Call only between `vm.runSlice()` calls. Returns `false` if the program holds too much text.
   */
  releaseUnusedText(vm: RegisterVm): boolean;
}

/** Text piled up before unused strings are freed (characters and number of strings). */
const TEXT_RELEASE_CHARS = 8 * 1024 * 1024;
const TEXT_RELEASE_STRINGS = 100_000;
/**
 * Text read by string methods after which the live strings are copied, because a string may be a
 * part of a longer, unused one and keep it alive. Joining with `+` does not count: it cuts nothing
 * out, and copying a long text again and again while it is built would take too long.
 */
const TEXT_COPY_CHARS = 32 * 1024 * 1024;
/** Most characters a program may hold in strings at the same time. */
const MAX_LIVE_TEXT_CHARS = 64 * 1024 * 1024;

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
  // Java writes at least two digits and takes the nearest ones, `4.9E-324` for the least `double`.
  const [mantissa, rawExp] = (exp.includes(".") ? exp : value.toExponential(1)).split("e");
  const cleanExp = rawExp!.startsWith("+") ? rawExp!.slice(1) : rawExp!;
  return `${mantissa}E${cleanExp}`;
}

export function createJavaHostRuntime(
  initialStringLiterals: readonly string[],
  classNamesById: readonly string[],
  options: JavaHostRuntimeOptions = {},
): JavaHostRuntime {
  let stringTable: string[] = [...initialStringLiterals];
  let newTextChars = 0;
  let newStrings = 0;
  /** Strings and outputs before these positions are copies of their own already. */
  let copiedStrings = 0;
  let copiedOutputs = 0;
  let readTextChars = 0;
  const maxOutputLength = options.maxOutputLength ?? Number.POSITIVE_INFINITY;
  let outputLength = 0;
  const literalObjCache: ObjId[] = new Array<ObjId>(initialStringLiterals.length).fill(NULL_OBJ_ID);
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  let staticsObjId: ObjId = NULL_OBJ_ID;
  let systemInObjId: ObjId = NULL_OBJ_ID;

  // Zero-SharedArrayBuffer stdin queue for `System.in` / `java.util.Scanner`
  const stdinQueue: string[] = [];
  let stdinEof = false;
  if (options.stdinLines !== undefined) {
    for (const line of options.stdinLines) {
      stdinQueue.push(`${line}\n`);
    }
  } else if (options.stdin !== undefined && options.stdin.length > 0) {
    let start = 0;
    for (let i = 0; i < options.stdin.length; i++) {
      if (options.stdin.charCodeAt(i) === 10) {
        stdinQueue.push(options.stdin.slice(start, i + 1));
        start = i + 1;
      }
    }
    if (start < options.stdin.length) {
      stdinQueue.push(options.stdin.slice(start));
    }
  }

  let lastPromptStdoutOffset = 0;

  function getCurrentPrompt(): string {
    const full = stdoutChunks.join("");
    const sinceLast = full.slice(lastPromptStdoutOffset);
    const lastNl = sinceLast.lastIndexOf("\n");
    return lastNl >= 0 ? sinceLast.slice(lastNl + 1) : sinceLast;
  }

  function markPromptConsumed(): void {
    lastPromptStdoutOffset = stdoutChunks.join("").length;
  }

  const inputStreamClassIdx = classNamesById.indexOf("InputStream");
  const systemInLayout: ClassLayout = buildClassLayouts([
    {
      id: inputStreamClassIdx >= 0 ? inputStreamClassIdx : STATICS_CLASS_ID,
      name: "InputStream",
      fieldKinds: [],
    },
  ])[0]!;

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

  // Default fallback no-op grid state if no StageGridPort is injected
  const fallbackGrid: StageGridPort = {
    move() {},
    turnLeft() {},
    turnRight() {},
    pickUp() {},
    putDown() {},
    setMarker() {},
    clearMarker() {},
    isFrontClear: () => false,
    isLeftClear: () => false,
    isRightClear: () => false,
    isOnItem: () => false,
    isOnGoal: () => false,
    getX: () => 0,
    getY: () => 0,
    getHeading: () => 0,
    setTile() {},
    setLabel() {},
  };
  const gridPort: StageGridPort = options.gridPort ?? fallbackGrid;

  // Default fallback no-op pixel state if no StagePixelPort is injected
  const MAX_FALLBACK_CANVASES = 64;
  let fallbackPixelNextId = 0;
  const fallbackPixelDims = new Map<number, readonly [number, number]>();
  const fallbackPixel: StagePixelPort = {
    create(width: number, height: number): number {
      if (fallbackPixelDims.size >= MAX_FALLBACK_CANVASES) {
        throw new RangeError(
          `Maximum fallback PixelCanvas count (${MAX_FALLBACK_CANVASES}) exceeded`,
        );
      }
      const id = fallbackPixelNextId++;
      fallbackPixelDims.set(id, [width, height]);
      return id;
    },
    getWidth(id: number): number {
      return fallbackPixelDims.get(id)?.[0] ?? 0;
    },
    getHeight(id: number): number {
      return fallbackPixelDims.get(id)?.[1] ?? 0;
    },
    getRed: () => 0,
    getGreen: () => 0,
    getBlue: () => 0,
    setPixel() {},
    fill() {},
    fillRect() {},
    drawLine() {},
    flush() {},
  };
  const pixelPort: StagePixelPort = options.pixelPort ?? fallbackPixel;

  // Default fallback no-op plot state if no StagePlotPort is injected
  let fallbackPlotNextId = 0;
  const fallbackPlot: StagePlotPort = {
    create(): number {
      return fallbackPlotNextId++;
    },
    addLine() {},
    addScatter() {},
    addBar() {},
    show() {},
  };
  const plotPort: StagePlotPort = options.plotPort ?? fallbackPlot;

  const stringClassDesc: ClassDescriptor = {
    id: STRING_CLASS_ID,
    name: "String",
    fieldKinds: [FieldKind.INT],
  };
  const stringLayout: ClassLayout = buildClassLayouts([stringClassDesc])[0]!;

  function allocStringObj(ctx: Pick<HostCallContext, "heap" | "vm">, text: string, literalIdx?: number): HostCallReturn {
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
    }

    const obj = ctx.heap.allocObject(stringLayout);
    if (obj === null) {
      return {
        kind: "trap",
        trapKind: VmTrapKind.OutOfMemoryError,
        message: OUT_OF_MEMORY_MESSAGE,
      };
    }
    obj.fieldsNum[0] = strIdx;
    if (literalIdx !== undefined) {
      literalObjCache[literalIdx] = obj.objId;
    } else {
      stringTable.push(text);
      newStrings += 1;
      newTextChars += text.length;
      if (newTextChars >= TEXT_RELEASE_CHARS || newStrings >= TEXT_RELEASE_STRINGS) {
        ctx.vm.requestYield();
      }
    }
    return { kind: "ref", value: obj.objId };
  }

  function writeOutput(ctx: HostCallContext, text: string, chunks = stdoutChunks): HostCallReturn {
    chunks.push(text);
    outputLength += text.length;
    if (outputLength > maxOutputLength) ctx.vm.requestYield();
    return { kind: "void" };
  }

  function readStringOrNull(objId: ObjId, heap: HostCallContext["heap"]): string | null {
    if (objId === NULL_OBJ_ID) return null;
    const rec = heap.get(objId);
    if (rec === null || rec.kind !== HeapRecordKind.OBJECT || rec.classId !== STRING_CLASS_ID) {
      return null;
    }
    const text = stringTable[rec.fieldsNum[0]! | 0] ?? "";
    readTextChars += text.length;
    return text;
  }

  /** Stages keep the texts they get, so hand out copies that keep nothing else alive. */
  function readStageText(ctx: HostCallContext, slot: number): string | null {
    const text = readStringOrNull(ctx.readRefArg(slot), ctx.heap);
    return text === null ? null : copyText(text);
  }

  const MAX_PLOT_POINTS = 16_384;

  function readBoundedDoubleArray(
    objId: ObjId,
    heap: HostCallContext["heap"],
  ):
    | { readonly ok: true; readonly data: number[] | null }
    | { readonly ok: false; readonly length: number } {
    if (objId === NULL_OBJ_ID) return { ok: true, data: null };
    const rec = heap.get(objId);
    if (rec === null || rec.kind !== HeapRecordKind.DOUBLE_ARRAY) {
      return { ok: true, data: null };
    }
    if (rec.data.length > MAX_PLOT_POINTS) {
      return { ok: false, length: rec.data.length };
    }
    return { ok: true, data: Array.from(rec.data) };
  }

  function guardPortCall(fn: () => HostCallReturn): HostCallReturn {
    try {
      return fn();
    } catch (err: unknown) {
      return {
        kind: "trap",
        trapKind: VmTrapKind.IllegalArgumentException,
        message: err instanceof Error ? err.message : String(err),
        isFinal: true,
      };
    }
  }

  function wrappedText(wrapped: WrappedValue): string {
    if (wrapped.type === "double") return formatJavaDouble(wrapped.value);
    return wrapped.type === "char" ? String.fromCharCode(wrapped.value) : String(wrapped.value);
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
      const wrapped = readWrapped(rec);
      if (wrapped !== null) return wrappedText(wrapped);
      const clsName = classNamesById[rec.classId] ?? `Class#${rec.classId}`;
      return `${displayThrowableName(clsName)}@${objId.toString(16)}`;
    }
    return `[Array@${objId.toString(16)}]`;
  }

  const hostFunctions: HostFunction[] = new Array<HostFunction>(HostId.HOST_COUNT);

  const textFunctions = createTextHostFunctions({
    classNamesById,
    randomSeed: options.randomSeed ?? DEFAULT_RANDOM_SEED,
    allocString: allocStringObj,
    readString: readStringOrNull,
    toDisplayString: (objId, heap) => readStringOrNull(objId, heap) ?? refToDisplayString(objId, heap),
    formatDouble: formatJavaDouble,
  });
  hostFunctions[HostId.STR_INDEX_OF_CHAR] = textFunctions.indexOfChar;
  hostFunctions[HostId.STR_LAST_INDEX_OF] = textFunctions.lastIndexOf;
  hostFunctions[HostId.STR_LAST_INDEX_OF_CHAR] = textFunctions.lastIndexOfChar;
  hostFunctions[HostId.STR_REPLACE_CHAR] = textFunctions.replaceChar;
  hostFunctions[HostId.STR_EQUALS_IGNORE_CASE] = textFunctions.equalsIgnoreCase;
  hostFunctions[HostId.STR_COMPARE_TO_IGNORE_CASE] = textFunctions.compareToIgnoreCase;
  hostFunctions[HostId.STR_REPEAT] = textFunctions.repeat;
  hostFunctions[HostId.STR_IS_BLANK] = textFunctions.isBlank;
  hostFunctions[HostId.STR_TO_CHAR_ARRAY] = textFunctions.toCharArray;
  hostFunctions[HostId.STR_FROM_CHAR_ARRAY] = textFunctions.fromCharArray;
  hostFunctions[HostId.STR_SPLIT] = textFunctions.split;
  hostFunctions[HostId.STR_JOIN] = textFunctions.join;
  hostFunctions[HostId.STR_FORMAT] = textFunctions.format;
  hostFunctions[HostId.CHAR_IS_DIGIT] = textFunctions.charIsDigit;
  hostFunctions[HostId.CHAR_IS_LETTER] = textFunctions.charIsLetter;
  hostFunctions[HostId.CHAR_IS_LETTER_OR_DIGIT] = textFunctions.charIsLetterOrDigit;
  hostFunctions[HostId.CHAR_IS_UPPER_CASE] = textFunctions.charIsUpperCase;
  hostFunctions[HostId.CHAR_IS_LOWER_CASE] = textFunctions.charIsLowerCase;
  hostFunctions[HostId.CHAR_IS_WHITESPACE] = textFunctions.charIsWhitespace;
  hostFunctions[HostId.CHAR_TO_UPPER_CASE] = textFunctions.charToUpperCase;
  hostFunctions[HostId.CHAR_TO_LOWER_CASE] = textFunctions.charToLowerCase;
  hostFunctions[HostId.CHAR_GET_NUMERIC_VALUE] = textFunctions.charGetNumericValue;
  hostFunctions[HostId.CHAR_TO_STRING] = textFunctions.charToString;
  hostFunctions[HostId.MATH_RANDOM] = textFunctions.mathRandom;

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
    return writeOutput(ctx, withNewline ? `${text}\n` : text);
  };

  hostFunctions[HostId.PRINTLN_EMPTY] = (ctx) => writeOutput(ctx, "\n");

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
        javaMessage: `Index ${idx} out of bounds for length ${s.length}`,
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
        javaMessage: `Range [${start}, ${s.length}) out of bounds for length ${s.length}`,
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
      return nullArgument("String.indexOf");
    }
    return { kind: "int", value: s.indexOf(sub) };
  };

  hostFunctions[HostId.STR_INDEX_OF2] = (ctx) => {
    const s = readStringOrNull(ctx.readRefArg(0), ctx.heap);
    const sub = readStringOrNull(ctx.readRefArg(1), ctx.heap);
    if (s === null || sub === null) {
      return nullArgument("String.indexOf", 'Cannot invoke "String.length()" because "tgtStr" is null');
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
      return nullArgument("String.contains");
    }
    return { kind: "int", value: s.includes(sub) ? 1 : 0 };
  };

  hostFunctions[HostId.STR_STARTS_WITH] = (ctx) => {
    const s = readStringOrNull(ctx.readRefArg(0), ctx.heap);
    const p = readStringOrNull(ctx.readRefArg(1), ctx.heap);
    if (s === null || p === null) {
      return nullArgument("String.startsWith");
    }
    return { kind: "int", value: s.startsWith(p) ? 1 : 0 };
  };

  hostFunctions[HostId.STR_ENDS_WITH] = (ctx) => {
    const s = readStringOrNull(ctx.readRefArg(0), ctx.heap);
    const p = readStringOrNull(ctx.readRefArg(1), ctx.heap);
    if (s === null || p === null) {
      return nullArgument("String.endsWith");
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
      return nullArgument("String.compareTo");
    }
    return { kind: "int", value: compareTexts(s, o) };
  };

  hostFunctions[HostId.STR_REPLACE] = (ctx) => {
    const s = readStringOrNull(ctx.readRefArg(0), ctx.heap);
    const target = readStringOrNull(ctx.readRefArg(1), ctx.heap);
    const replacement = readStringOrNull(ctx.readRefArg(2), ctx.heap);
    if (s === null || target === null || replacement === null) {
      const name = target === null ? "target" : "replacement";
      return nullArgument("String.replace", `Cannot invoke "java.lang.CharSequence.toString()" because "${name}" is null`);
    }
    // An empty search text matches before every character and at the end.
    const parts = target === "" ? ["", ...s.split(""), ""] : s.split(target);
    const growth = (parts.length - 1) * (replacement.length - target.length);
    if (growth > 0 && s.length + growth > MAX_TEXT_LENGTH) {
      return { kind: "trap", trapKind: VmTrapKind.OutOfMemoryError, message: OUT_OF_MEMORY_MESSAGE };
    }
    return allocStringObj(ctx, parts.join(replacement));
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
    // `v + 0.5` would already round up the number just below 0.5.
    const below = Math.floor(v);
    return { kind: "long", value: BigInt(v - below >= 0.5 ? below + 1 : below) };
  };

  // Java has no variant for whole numbers: they become a `float`, whose result is an `int`.
  hostFunctions[HostId.MATH_ROUND_WHOLE] = (ctx) => {
    const float = Math.fround(Number(ctx.readLongArg(0)));
    return { kind: "int", value: Math.max(-2147483648, Math.min(2147483647, float)) };
  };

  hostFunctions[HostId.MATH_SIN] = (ctx) => {
    return { kind: "double", value: Math.sin(ctx.readDoubleArg(0)) };
  };

  hostFunctions[HostId.MATH_COS] = (ctx) => {
    return { kind: "double", value: Math.cos(ctx.readDoubleArg(0)) };
  };

  hostFunctions[HostId.DOUBLE_PARSE_DOUBLE] = (ctx) => {
    const s = readStringOrNull(ctx.readRefArg(0), ctx.heap);
    if (s === null) {
      return nullArgument("Double.parseDouble");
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
      return nullArgument("String.concat");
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
    const wrapped = r1?.kind === HeapRecordKind.OBJECT ? readWrapped(r1) : null;
    if (wrapped !== null) {
      const r2 = other === NULL_OBJ_ID ? null : ctx.heap.get(other);
      const otherWrapped = r2?.kind === HeapRecordKind.OBJECT ? readWrapped(r2) : null;
      return { kind: "int", value: equalWrapped(wrapped, otherWrapped) ? 1 : 0 };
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

  hostFunctions[HostId.TRAP_CLASS_CAST] = (ctx) => {
    const target = readStringOrNull(ctx.readRefArg(1), ctx.heap);
    return {
      kind: "trap",
      trapKind: VmTrapKind.ClassCastException,
      message: "ClassCastException",
      ...(exceptionHost !== null && target !== null
        ? { javaMessage: exceptionHost.describeCast(ctx.readRefArg(0), target, ctx.heap) }
        : {}),
    };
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
    const color = readStageText(ctx, 0) ?? "#0072B2";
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
    const text = readStageText(ctx, 0) ?? "";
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

  hostFunctions[HostId.TRAP_STRING_INDEX_OUT_OF_BOUNDS] = (ctx) => {
    const msg = readStringOrNull(ctx.readRefArg(0), ctx.heap) ?? "Index out of bounds";
    return { kind: "trap", trapKind: VmTrapKind.StringIndexOutOfBoundsException, message: msg };
  };

  hostFunctions[HostId.OBJ_HASH_CODE] = (ctx) => {
    const ref = ctx.readRefArg(0);
    if (ref === NULL_OBJ_ID) {
      return { kind: "trap", trapKind: VmTrapKind.NullPointerException, message: "Cannot invoke Object.hashCode() on null" };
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
      const wrapped = readWrapped(rec);
      if (wrapped !== null) return { kind: "int", value: hashWrapped(wrapped) };
    }
    return { kind: "int", value: ref | 0 };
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

  hostFunctions[HostId.DOUBLE_EQUALS_BITS] = (ctx) => {
    const a = ctx.readDoubleArg(0);
    const b = ctx.readDoubleArg(1);
    return { kind: "int", value: Object.is(a, b) ? 1 : 0 };
  };

  hostFunctions[HostId.DOUBLE_HASH_CODE] = (ctx) => {
    return { kind: "int", value: hashDouble(ctx.readDoubleArg(0)) };
  };

  hostFunctions[HostId.TRAP_ILLEGAL_ARGUMENT] = (ctx) => {
    const msg = readStringOrNull(ctx.readRefArg(0), ctx.heap) ?? "Illegal argument";
    return { kind: "trap", trapKind: VmTrapKind.IllegalArgumentException, message: msg };
  };

  hostFunctions[HostId.TRAP_NULL_POINTER] = (ctx) => {
    const msg = readStringOrNull(ctx.readRefArg(0), ctx.heap) ?? "NullPointerException";
    const javaMessage = msg === "source" ? { javaMessage: null } : {};
    return { kind: "trap", trapKind: VmTrapKind.NullPointerException, message: msg, ...javaMessage };
  };

  // --- StageGridPort (OideGrid.*) ---

  hostFunctions[HostId.GRID_MOVE] = () =>
    guardPortCall(() => {
      gridPort.move();
      return { kind: "void" };
    });
  hostFunctions[HostId.GRID_TURN_LEFT] = () =>
    guardPortCall(() => {
      gridPort.turnLeft();
      return { kind: "void" };
    });
  hostFunctions[HostId.GRID_TURN_RIGHT] = () =>
    guardPortCall(() => {
      gridPort.turnRight();
      return { kind: "void" };
    });
  hostFunctions[HostId.GRID_PICK_UP] = () =>
    guardPortCall(() => {
      gridPort.pickUp();
      return { kind: "void" };
    });
  hostFunctions[HostId.GRID_PUT_DOWN] = () =>
    guardPortCall(() => {
      gridPort.putDown();
      return { kind: "void" };
    });
  hostFunctions[HostId.GRID_SET_MARKER] = () =>
    guardPortCall(() => {
      gridPort.setMarker();
      return { kind: "void" };
    });
  hostFunctions[HostId.GRID_CLEAR_MARKER] = () =>
    guardPortCall(() => {
      gridPort.clearMarker();
      return { kind: "void" };
    });
  hostFunctions[HostId.GRID_IS_FRONT_CLEAR] = () =>
    guardPortCall(() => ({ kind: "int", value: gridPort.isFrontClear() ? 1 : 0 }));
  hostFunctions[HostId.GRID_IS_LEFT_CLEAR] = () =>
    guardPortCall(() => ({ kind: "int", value: gridPort.isLeftClear() ? 1 : 0 }));
  hostFunctions[HostId.GRID_IS_RIGHT_CLEAR] = () =>
    guardPortCall(() => ({ kind: "int", value: gridPort.isRightClear() ? 1 : 0 }));
  hostFunctions[HostId.GRID_IS_ON_ITEM] = () =>
    guardPortCall(() => ({ kind: "int", value: gridPort.isOnItem() ? 1 : 0 }));
  hostFunctions[HostId.GRID_IS_ON_GOAL] = () =>
    guardPortCall(() => ({ kind: "int", value: gridPort.isOnGoal() ? 1 : 0 }));
  hostFunctions[HostId.GRID_GET_X] = () =>
    guardPortCall(() => ({ kind: "int", value: gridPort.getX() | 0 }));
  hostFunctions[HostId.GRID_GET_Y] = () =>
    guardPortCall(() => ({ kind: "int", value: gridPort.getY() | 0 }));
  hostFunctions[HostId.GRID_GET_HEADING] = () =>
    guardPortCall(() => ({ kind: "int", value: gridPort.getHeading() | 0 }));
  hostFunctions[HostId.GRID_SET_TILE] = (ctx) => {
    const x = ctx.readIntArg(0);
    const y = ctx.readIntArg(1);
    const kind = readStageText(ctx, 2);
    if (kind === null || kind.length === 0) {
      return { kind: "void" };
    }
    return guardPortCall(() => {
      gridPort.setTile(x, y, kind);
      return { kind: "void" };
    });
  };
  hostFunctions[HostId.GRID_SET_LABEL] = (ctx) => {
    const x = ctx.readIntArg(0);
    const y = ctx.readIntArg(1);
    const label = readStageText(ctx, 2) ?? "";
    return guardPortCall(() => {
      gridPort.setLabel(x, y, label);
      return { kind: "void" };
    });
  };

  // --- StagePixelPort (OidePixel.*) ---

  hostFunctions[HostId.PIXEL_CREATE] = (ctx) => {
    const width = ctx.readIntArg(0);
    const height = ctx.readIntArg(1);
    if (width < 1 || width > 1024 || height < 1 || height > 1024) {
      return {
        kind: "trap",
        trapKind: VmTrapKind.IllegalArgumentException,
        message: `Invalid PixelCanvas dimensions ${width}x${height}: must be in 1..1024`,
      };
    }
    return guardPortCall(() => {
      const id = pixelPort.create(width, height);
      return { kind: "int", value: id | 0 };
    });
  };
  hostFunctions[HostId.PIXEL_GET_WIDTH] = (ctx) =>
    guardPortCall(() => ({ kind: "int", value: pixelPort.getWidth(ctx.readIntArg(0)) | 0 }));
  hostFunctions[HostId.PIXEL_GET_HEIGHT] = (ctx) =>
    guardPortCall(() => ({ kind: "int", value: pixelPort.getHeight(ctx.readIntArg(0)) | 0 }));
  hostFunctions[HostId.PIXEL_GET_RED] = (ctx) =>
    guardPortCall(() => ({
      kind: "int",
      value: pixelPort.getRed(ctx.readIntArg(0), ctx.readIntArg(1), ctx.readIntArg(2)) | 0,
    }));
  hostFunctions[HostId.PIXEL_GET_GREEN] = (ctx) =>
    guardPortCall(() => ({
      kind: "int",
      value: pixelPort.getGreen(ctx.readIntArg(0), ctx.readIntArg(1), ctx.readIntArg(2)) | 0,
    }));
  hostFunctions[HostId.PIXEL_GET_BLUE] = (ctx) =>
    guardPortCall(() => ({
      kind: "int",
      value: pixelPort.getBlue(ctx.readIntArg(0), ctx.readIntArg(1), ctx.readIntArg(2)) | 0,
    }));
  hostFunctions[HostId.PIXEL_SET_PIXEL] = (ctx) =>
    guardPortCall(() => {
      pixelPort.setPixel(
        ctx.readIntArg(0),
        ctx.readIntArg(1),
        ctx.readIntArg(2),
        ctx.readIntArg(3),
        ctx.readIntArg(4),
        ctx.readIntArg(5),
      );
      return { kind: "void" };
    });
  hostFunctions[HostId.PIXEL_FILL] = (ctx) =>
    guardPortCall(() => {
      pixelPort.fill(
        ctx.readIntArg(0),
        ctx.readIntArg(1),
        ctx.readIntArg(2),
        ctx.readIntArg(3),
      );
      return { kind: "void" };
    });
  hostFunctions[HostId.PIXEL_FILL_RECT] = (ctx) =>
    guardPortCall(() => {
      pixelPort.fillRect(
        ctx.readIntArg(0),
        ctx.readIntArg(1),
        ctx.readIntArg(2),
        ctx.readIntArg(3),
        ctx.readIntArg(4),
        ctx.readIntArg(5),
        ctx.readIntArg(6),
        ctx.readIntArg(7),
      );
      return { kind: "void" };
    });
  hostFunctions[HostId.PIXEL_DRAW_LINE] = (ctx) =>
    guardPortCall(() => {
      pixelPort.drawLine(
        ctx.readIntArg(0),
        ctx.readIntArg(1),
        ctx.readIntArg(2),
        ctx.readIntArg(3),
        ctx.readIntArg(4),
        ctx.readIntArg(5),
        ctx.readIntArg(6),
        ctx.readIntArg(7),
      );
      return { kind: "void" };
    });
  hostFunctions[HostId.PIXEL_FLUSH] = (ctx) =>
    guardPortCall(() => {
      pixelPort.flush(ctx.readIntArg(0));
      return { kind: "void" };
    });

  // --- StagePlotPort (OidePlot.*) ---

  hostFunctions[HostId.PLOT_CREATE] = (ctx) => {
    const title = readStageText(ctx, 0) ?? "";
    const xLabel = readStageText(ctx, 1) ?? "x";
    const yLabel = readStageText(ctx, 2) ?? "y";
    return guardPortCall(() => {
      const id = plotPort.create(title, xLabel, yLabel);
      return { kind: "int", value: id | 0 };
    });
  };

  function handlePlotSeries(
    ctx: HostCallContext,
    addFn: (
      id: number,
      xs: readonly number[],
      ys: readonly number[],
      label: string,
      color?: string,
    ) => unknown,
  ): HostCallReturn {
    const id = ctx.readIntArg(0);
    const xsRes = readBoundedDoubleArray(ctx.readRefArg(1), ctx.heap);
    if (!xsRes.ok) {
      return {
        kind: "trap",
        trapKind: VmTrapKind.IllegalArgumentException,
        message: `Plot series x-array length ${xsRes.length} exceeds maximum ${MAX_PLOT_POINTS} points`,
        isFinal: true,
      };
    }
    const ysRes = readBoundedDoubleArray(ctx.readRefArg(2), ctx.heap);
    if (!ysRes.ok) {
      return {
        kind: "trap",
        trapKind: VmTrapKind.IllegalArgumentException,
        message: `Plot series y-array length ${ysRes.length} exceeds maximum ${MAX_PLOT_POINTS} points`,
        isFinal: true,
      };
    }
    if (xsRes.data === null || ysRes.data === null) {
      return { kind: "void" };
    }
    const label = readStageText(ctx, 3) ?? "";
    const color = readStageText(ctx, 4) ?? undefined;
    return guardPortCall(() => {
      addFn(id, xsRes.data!, ysRes.data!, label, color);
      return { kind: "void" };
    });
  }

  hostFunctions[HostId.PLOT_ADD_LINE] = (ctx) =>
    handlePlotSeries(ctx, (id, xs, ys, label, color) => plotPort.addLine(id, xs, ys, label, color));
  hostFunctions[HostId.PLOT_ADD_SCATTER] = (ctx) =>
    handlePlotSeries(ctx, (id, xs, ys, label, color) => plotPort.addScatter(id, xs, ys, label, color));
  hostFunctions[HostId.PLOT_ADD_BAR] = (ctx) =>
    handlePlotSeries(ctx, (id, xs, ys, label, color) => plotPort.addBar(id, xs, ys, label, color));
  hostFunctions[HostId.PLOT_SHOW] = (ctx) =>
    guardPortCall(() => {
      plotPort.show(ctx.readIntArg(0));
      return { kind: "void" };
    });

  // --- Stdin / `System.in` / `Scanner` leaf host intrinsics ---

  hostFunctions[HostId.GET_SYSTEM_IN] = (ctx) => {
    if (systemInObjId !== NULL_OBJ_ID) {
      const existing = ctx.heap.get(systemInObjId);
      if (
        existing !== null &&
        existing.kind === HeapRecordKind.OBJECT &&
        existing.classId === systemInLayout.classId
      ) {
        return { kind: "ref", value: systemInObjId };
      }
    }
    const obj = ctx.heap.allocObject(systemInLayout);
    if (obj === null) {
      return {
        kind: "trap",
        trapKind: VmTrapKind.OutOfMemoryError,
        message: OUT_OF_MEMORY_MESSAGE,
      };
    }
    systemInObjId = obj.objId;
    return { kind: "ref", value: systemInObjId };
  };

  hostFunctions[HostId.STDIN_READ_CHUNK] = (ctx) => {
    if (stdinQueue.length > 0) {
      // Take the line only once its string exists: the VM retries when memory was full.
      const text = allocStringObj(ctx, stdinQueue[0]!);
      if (text.kind === "ref") {
        stdinQueue.shift();
        markPromptConsumed();
      }
      return text;
    }
    if (stdinEof) {
      return { kind: "ref", value: NULL_OBJ_ID };
    }
    if (options.onReadLine !== undefined) {
      const prompt = getCurrentPrompt();
      markPromptConsumed();
      const line = options.onReadLine(prompt);
      if (line === null) {
        stdinEof = true;
        return { kind: "ref", value: NULL_OBJ_ID };
      }
      stdinQueue.push(`${line}\n`);
      const text = allocStringObj(ctx, stdinQueue[0]!);
      if (text.kind === "ref") stdinQueue.shift();
      return text;
    }
    if (options.interactiveInput === true) {
      return { kind: "suspend_input", prompt: getCurrentPrompt() };
    }
    stdinEof = true;
    return { kind: "ref", value: NULL_OBJ_ID };
  };

  hostFunctions[HostId.STDIN_IS_VALID_INT] = (ctx) => {
    const s = readStringOrNull(ctx.readRefArg(0), ctx.heap);
    if (s === null || !/^[+-]?\d+$/.test(s)) {
      return { kind: "int", value: 0 };
    }
    const big = BigInt(s);
    return { kind: "int", value: big >= -2147483648n && big <= 2147483647n ? 1 : 0 };
  };

  hostFunctions[HostId.STDIN_IS_VALID_DOUBLE] = (ctx) => {
    const s = readStringOrNull(ctx.readRefArg(0), ctx.heap);
    if (s === null || s.length === 0) {
      return { kind: "int", value: 0 };
    }
    if (
      s === "NaN" ||
      s === "+NaN" ||
      s === "-NaN" ||
      s === "Infinity" ||
      s === "+Infinity" ||
      s === "-Infinity"
    ) {
      return { kind: "int", value: 1 };
    }
    if (!/^[+-]?(?:(?:\d+\.?\d*)|(?:\.\d+))(?:[eE][+-]?\d+)?$/.test(s)) {
      return { kind: "int", value: 0 };
    }
    const n = Number(s);
    return { kind: "int", value: Number.isNaN(n) ? 0 : 1 };
  };

  hostFunctions[HostId.TRAP_NO_SUCH_ELEMENT] = (ctx) => {
    const msg = readStringOrNull(ctx.readRefArg(0), ctx.heap) ?? "NoSuchElementException";
    const javaMessage = msg === "No more tokens" ? null : msg;
    return { kind: "trap", trapKind: VmTrapKind.NoSuchElementException, message: msg, javaMessage };
  };

  hostFunctions[HostId.TRAP_INPUT_MISMATCH] = (ctx) => {
    const msg = readStringOrNull(ctx.readRefArg(0), ctx.heap) ?? "InputMismatchException";
    // Java only names a number that is too large.
    const javaMessage = /"[+-]?\d+"$/.test(msg) ? msg : null;
    return { kind: "trap", trapKind: VmTrapKind.InputMismatchException, message: msg, javaMessage };
  };

  // `getMessage()` gives `null` for these in Java.
  hostFunctions[HostId.TRAP_MISSING_ELEMENT] = () => ({
    kind: "trap",
    trapKind: VmTrapKind.NoSuchElementException,
    message: "Es gibt kein weiteres Element. Frage vorher mit hasNext() nach.",
    javaMessage: null,
  });
  hostFunctions[HostId.TRAP_WRONG_STATE] = () => ({
    kind: "trap",
    trapKind: VmTrapKind.IllegalStateException,
    message: "Rufe vor jedem remove() einmal next() auf.",
    javaMessage: null,
  });
  hostFunctions[HostId.TRAP_CONCURRENT_MODIFICATION] = () => ({
    kind: "trap",
    trapKind: VmTrapKind.ConcurrentModificationException,
    message: "Die Sammlung wurde verändert, während eine Schleife sie durchläuft.",
    javaMessage: null,
  });
  hostFunctions[HostId.TRAP_UNSUPPORTED_OPERATION] = (ctx) => {
    const message = readStringOrNull(ctx.readRefArg(0), ctx.heap);
    return {
      kind: "trap",
      trapKind: VmTrapKind.UnsupportedOperationException,
      message: message ?? "Diese Sammlung kann das nicht.",
      javaMessage: message,
    };
  };

  hostFunctions[HostId.TRAP_ILLEGAL_STATE] = (ctx) => {
    const msg = readStringOrNull(ctx.readRefArg(0), ctx.heap) ?? "IllegalStateException";
    return { kind: "trap", trapKind: VmTrapKind.IllegalStateException, message: msg };
  };

  const exceptionHost =
    options.exceptions !== undefined
      ? createExceptionHost({
          ...options.exceptions,
          classNamesById,
          allocString: allocStringObj,
          readString: readStringOrNull,
          writeError: (ctx, text) => writeOutput(ctx, text, stderrChunks),
        })
      : null;
  const wrappers = createWrapperHost({
    readString: readStringOrNull,
    describeCast: (objId, target, heap) => exceptionHost?.describeCast(objId, target, heap) ?? null,
  });
  hostFunctions[HostId.BOX_BYTE] = wrappers.box.byte;
  hostFunctions[HostId.BOX_SHORT] = wrappers.box.short;
  hostFunctions[HostId.BOX_INT] = wrappers.box.int;
  hostFunctions[HostId.BOX_LONG] = wrappers.box.long;
  hostFunctions[HostId.BOX_DOUBLE] = wrappers.box.double;
  hostFunctions[HostId.BOX_CHAR] = wrappers.box.char;
  hostFunctions[HostId.BOX_BOOLEAN] = wrappers.box.boolean;
  hostFunctions[HostId.UNBOX_BYTE] = wrappers.unbox.byte;
  hostFunctions[HostId.UNBOX_SHORT] = wrappers.unbox.short;
  hostFunctions[HostId.UNBOX_INT] = wrappers.unbox.int;
  hostFunctions[HostId.UNBOX_LONG] = wrappers.unbox.long;
  hostFunctions[HostId.UNBOX_DOUBLE] = wrappers.unbox.double;
  hostFunctions[HostId.UNBOX_CHAR] = wrappers.unbox.char;
  hostFunctions[HostId.UNBOX_BOOLEAN] = wrappers.unbox.boolean;
  hostFunctions[HostId.NUMBER_INT_VALUE] = wrappers.numberToInt;
  hostFunctions[HostId.NUMBER_LONG_VALUE] = wrappers.numberToLong;
  hostFunctions[HostId.NUMBER_DOUBLE_VALUE] = wrappers.numberToDouble;
  hostFunctions[HostId.COMPARE_OBJECTS] = wrappers.compareObjects;
  hostFunctions[HostId.COMPARE_INTS] = wrappers.compareInts;
  hostFunctions[HostId.COMPARE_LONGS] = wrappers.compareLongs;
  hostFunctions[HostId.COMPARE_CHARS] = wrappers.compareChars;
  hostFunctions[HostId.COMPARE_DOUBLES] = wrappers.compareDoubles;
  hostFunctions[HostId.BYTE_PARSE_BYTE] = wrappers.parseByte;
  hostFunctions[HostId.SHORT_PARSE_SHORT] = wrappers.parseShort;
  hostFunctions[HostId.INT_PARSE_INT] = wrappers.parseInt;
  hostFunctions[HostId.LONG_PARSE_LONG] = wrappers.parseLong;
  hostFunctions[HostId.BOOLEAN_PARSE_BOOLEAN] = wrappers.parseBoolean;

  const needsExceptions: HostFunction = () => {
    throw new Error("This program has no exception classes");
  };
  hostFunctions[HostId.EXCEPTION_CAPTURE_TRACE] = exceptionHost?.captureTrace ?? needsExceptions;
  hostFunctions[HostId.EXCEPTION_CLASS_NAME] = exceptionHost?.className ?? needsExceptions;
  hostFunctions[HostId.EXCEPTION_PRINT_TRACE] = exceptionHost?.printTrace ?? needsExceptions;

  return {
    hostFunctions,
    ...(exceptionHost !== null ? { exceptionSupport: exceptionHost.support } : {}),
    getStdout(): string {
      return stdoutChunks.join("").slice(0, maxOutputLength);
    },
    getStdoutLength(): number {
      return stdoutChunks.reduce((length, chunk) => length + chunk.length, 0);
    },
    getStderr(): string {
      return stderrChunks.join("").slice(0, maxOutputLength);
    },
    getStderrLength(): number {
      return stderrChunks.reduce((length, chunk) => length + chunk.length, 0);
    },
    readString(objId: ObjId, heap: HostCallContext["heap"]): string | null {
      return readStringOrNull(objId, heap);
    },
    provideInputLine(line: string | null): void {
      if (line === null) {
        stdinEof = true;
      } else {
        stdinQueue.push(`${line}\n`);
      }
    },
    isOutputFull: () => outputLength > maxOutputLength,
    releaseUnusedText(vm: RegisterVm): boolean {
      if (newTextChars < TEXT_RELEASE_CHARS && newStrings < TEXT_RELEASE_STRINGS) return true;
      vm.collectGarbage();
      const copied: HeapObjectRecord[] = [];
      const uncopied: HeapObjectRecord[] = [];
      let liveChars = 0;
      for (const objId of vm.heap.getLiveObjectIds()) {
        const rec = vm.heap.get(objId);
        if (rec?.kind !== HeapRecordKind.OBJECT || rec.classId !== STRING_CLASS_ID) continue;
        const index = rec.fieldsNum[0]! | 0;
        if (index < initialStringLiterals.length) continue;
        liveChars += stringTable[index]!.length;
        (index < copiedStrings ? copied : uncopied).push(rec);
      }
      if (liveChars > MAX_LIVE_TEXT_CHARS) return false;

      const kept = stringTable.slice(0, initialStringLiterals.length);
      const keep = (rec: HeapObjectRecord, copy: boolean): void => {
        const text = stringTable[rec.fieldsNum[0]! | 0]!;
        rec.fieldsNum[0] = kept.push(copy ? copyText(text) : text) - 1;
      };
      for (const rec of copied) keep(rec, false);
      copiedStrings = kept.length;
      const copyNow = readTextChars >= TEXT_COPY_CHARS;
      for (const rec of uncopied) keep(rec, copyNow);
      stringTable = kept;
      if (copyNow) {
        copiedStrings = kept.length;
        stdoutChunks.push(copyText(stdoutChunks.splice(copiedOutputs).join("")));
        copiedOutputs = stdoutChunks.length;
        readTextChars = 0;
      }
      newTextChars = 0;
      newStrings = 0;
      return true;
    },
  };
}

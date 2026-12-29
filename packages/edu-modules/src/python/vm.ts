import { StageMode, type CommandBatchPacket } from "@oide/contracts/stage-protocol";
import {
  CommandBatchEncoder,
  GridWorldEngine,
  MAX_PLOT_SERIES,
  OKABE_ITO_PALETTE,
  PixelCanvasEngine,
  PlotEngine,
  StageCommandLimitError,
  StagePrng,
  TurtleEngine,
  parseGridWorldV1,
  type GridRobot,
  type GridTileName,
  type GridWorldDocument,
} from "@oide/stage/core";
import {
  MAX_STAGE_BYTES,
  packetBytes,
  PLOT_POINT_BYTES,
  RECORD_BYTES,
  STAGE_OBJECT_BYTES,
  textBytes,
  TOO_MUCH_ON_STAGE_MESSAGE,
} from "../stage/stage-memory.js";
import {
  bindBuiltinArguments,
  parsePythonFloat,
  parsePythonInt,
  searchRange,
  splitForReplace,
  splitText,
  stripText,
  takes,
  type BuiltinSignature,
} from "./builtins.js";
import { PythonSyntaxError, type PythonDiagnostic } from "./lexer.js";
import {
  parsePython,
  type PyAssignTarget,
  type PyExpr,
  type PyParam,
  type PyStmt,
} from "./parser.js";

/**
 * Clean-Room deterministic step-traced Python 3 VM with `@oide/stage` `werkstatt` bridge.
 * 100% isomorphic (0 DOM, 0 Preact, 0 node:*), 0 `eval`/`new Function`, prototype-safe (`Map`).
 */

/** Most steps of a run in the workbench, in the debugger and in the grader. */
export const MAX_STEPS = 5_000_000;
/** Default deterministic PRNG seed matching `StagePrng` (`@oide/stage/core`). */
export const DEFAULT_RANDOM_SEED = 0x5eed1234;
/** The debugger records this many steps; the program then runs on without being recorded. */
export const MAX_TRACE_FRAMES = 2_000;
/**
 * Every Python call takes 1 to 2.5 KB of the JavaScript stack. Workers in Chromium have about 500 KB,
 * threads on iPad and Mac 512 KB by default; calls inside several loops and conditions managed 199
 * levels there. Calls that need more stack end with the same message, see `isStackOverflow`.
 */
export const MAX_CALL_DEPTH = 200;
export const MAX_STRING_LENGTH = 16_384;
export const MAX_COLLECTION_SIZE = 10_000;
const TOO_DEEP_MESSAGE =
  "Zu viele Funktionsaufrufe stecken ineinander. Vielleicht endet eine Rekursion nicht.";
export const MAX_STDOUT_BYTES = 65_536;
export const MAX_STRUCT_DEPTH = 32;
/** Deepest nesting that can be turned into text; deeper lists could fill the JavaScript stack. */
const MAX_TEXT_DEPTH = 1_000;

export type PythonExitStatus =
  | "ok"
  | "syntax_error"
  | "runtime_error"
  | "step_limit"
  | "call_depth_exceeded"
  | "memory_limit"
  | "output_limit"
  | "stage_limit";

type PythonLimitKind = Exclude<PythonExitStatus, "ok" | "syntax_error" | "runtime_error">;

export type PythonTerminatedReason = PythonExitStatus | "awaiting_input";

export interface PythonTraceFrame {
  readonly stepIndex: number;
  readonly line: number;
  readonly locals: Readonly<Record<string, string>>;
  readonly stdoutLen: number;
  readonly stageSeq: number;
}

export interface PythonRunOptions {
  readonly trace?: boolean;
  readonly maxSteps?: number;
  readonly fileName?: string;
  /** Initial seed for the deterministic `random` module (default: `DEFAULT_RANDOM_SEED`). */
  readonly randomSeed?: number;
  /** Pre-buffered raw stdin text (lines separated by `\n` or `\r\n`). */
  readonly stdin?: string;
  /** Pre-buffered stdin lines (trailing `\r\n` / `\n` stripped, matching CPython 3). */
  readonly stdinLines?: readonly string[];
  /**
   * When `true`, exhausting stdin returns `terminatedReason: "awaiting_input"`
   * with `inputPrompt` instead of raising `EOFError`.
   */
  readonly interactiveInput?: boolean;
  /** Optional synchronous callback invoked when stdin is exhausted; return `null` for EOF. */
  readonly onReadLine?: (prompt: string) => string | null;
  /**
   * Project files by path that the program may open, e.g. `GridWorld.load("level.grid.json")`.
   * This map is the only source; the VM never touches a real file system.
   */
  readonly files?: Readonly<Record<string, string>>;
}

export interface PythonRunResult {
  readonly exitStatus: PythonExitStatus;
  readonly terminatedReason?: PythonTerminatedReason;
  readonly inputPrompt?: string;
  readonly stdout: string;
  readonly diagnostics: readonly PythonDiagnostic[];
  readonly stepsExecuted: number;
  readonly trace: readonly PythonTraceFrame[];
  readonly stagePackets: readonly CommandBatchPacket[];
  readonly plotSvg: string | null;
  readonly finalLocals: Readonly<Record<string, string>>;
}

// --- Prototype-Safe Runtime Values ---

interface PyEnv {
  readonly values: Map<string, PyValue>;
  readonly parent: PyEnv | null;
  /** Names this function or class declared `global`: reads and writes go to the module level. */
  readonly globalNames?: ReadonlySet<string>;
}

type PyBuiltinHandler = (
  args: readonly PyValue[],
  kwargs: ReadonlyMap<string, PyValue>,
  vm: PythonVm,
  line: number,
) => PyValue;

interface PyFunctionVal {
  readonly kind: "function";
  readonly name: string;
  readonly params: readonly PyParam[];
  readonly defaults: readonly (PyValue | undefined)[];
  readonly body: readonly PyStmt[] | PyExpr;
  readonly closure: PyEnv;
  readonly globalNames?: ReadonlySet<string>;
  readonly isLambda: boolean;
}

interface PyClassVal {
  readonly kind: "class";
  readonly name: string;
  readonly methods: Map<string, PyFunctionVal>;
}

interface PyInstanceVal {
  readonly kind: "instance";
  readonly cls: PyClassVal;
  readonly attrs: Map<string, PyValue>;
}

interface PyNativeVal {
  readonly kind: "native";
  readonly typeName: string;
  readonly getAttr?: (name: string, vm: PythonVm, line: number) => PyValue | undefined;
  readonly setAttr?: (name: string, val: PyValue, vm: PythonVm, line: number) => void;
  readonly getItem?: (index: PyValue, vm: PythonVm, line: number) => PyValue;
  readonly setItem?: (index: PyValue, val: PyValue, vm: PythonVm, line: number) => void;
  readonly len?: () => number;
  readonly iterate?: () => Iterable<PyValue>;
  readonly repr?: () => string;
}

type PyValue =
  | { readonly kind: "none" }
  | { readonly kind: "bool"; readonly value: boolean }
  | { readonly kind: "int"; readonly value: number }
  | { readonly kind: "float"; readonly value: number }
  | { readonly kind: "str"; readonly value: string }
  | { readonly kind: "list"; readonly items: PyValue[] }
  | { readonly kind: "tuple"; readonly items: readonly PyValue[] }
  | { readonly kind: "dict"; readonly entries: Map<string, { key: PyValue; value: PyValue }> }
  | PyFunctionVal
  | { readonly kind: "bound_method"; readonly self: PyValue; readonly fn: PyFunctionVal }
  | PyClassVal
  | PyInstanceVal
  | { readonly kind: "module"; readonly name: string; readonly members: Map<string, PyValue> }
  | {
      readonly kind: "builtin";
      readonly name: string;
      readonly call: PyBuiltinHandler;
      /** Checked before `call`; without it, as on the stage, `call` gets the arguments as they are. */
      readonly signature?: BuiltinSignature;
      /** Attributes on a native class, e.g. `GridWorld.load`. */
      readonly attrs?: ReadonlyMap<string, PyValue>;
    }
  | PyNativeVal;

/** Rough cost of one cell or item that a grid world keeps. */
const GRID_CELL_BYTES = 128;

const PY_NONE: PyValue = { kind: "none" };
const PY_TRUE: PyValue = { kind: "bool", value: true };
const PY_FALSE: PyValue = { kind: "bool", value: false };

function pyBool(v: boolean): PyValue {
  return v ? PY_TRUE : PY_FALSE;
}

/** Type name of what `t.fill(...)` returns; it only takes effect in a `with` statement. */
const TURTLE_FILL_CONTEXT = "TurtleFillContext";

function pyInt(n: number): PyValue {
  return { kind: "int", value: Math.trunc(n) + 0 }; // + 0: an int has no negative zero
}

function pyFloat(n: number): PyValue {
  return { kind: "float", value: n };
}

function pyNum(n: number, forceFloat = false): PyValue {
  if (forceFloat || !Number.isInteger(n)) {
    return { kind: "float", value: n };
  }
  return pyInt(n);
}

/**
 * Python's `//` and `%`: the quotient is rounded down, so the remainder has the sign of the divisor
 * (-7 // 2 == -4, -7 % 2 == 1). The quotient is derived from the exact remainder, because `a / b` is
 * already rounded: 1 / 0.1 gives 10, although 0.1 as a float fits only 9 times into 1.
 */
function floorDivMod(a: number, b: number): { readonly quotient: number; readonly remainder: number } {
  const rest = a % b;
  // Without its remainder, `a` is a multiple of `b`, so only a rounding error can follow the point.
  // Exactly .5 occurs with very large numbers; Python rounds it down.
  const divided = (a - rest) / b;
  const below = Math.floor(divided);
  const quotient = divided - below > 0.5 ? below + 1 : below;
  if (rest !== 0 && rest < 0 !== b < 0) return { quotient: quotient - 1, remainder: rest + b };
  // As in Python, a zero keeps the sign of the exact result.
  return {
    quotient: quotient === 0 ? 0 * (a / b) : quotient,
    remainder: rest === 0 ? (b < 0 ? -0 : 0) : rest,
  };
}

function pyStr(s: string, line: number): PyValue {
  if (s.length > MAX_STRING_LENGTH) {
    throw new PyRuntimeLimitError(
      "memory_limit",
      `Zeichenkettenlimit (${MAX_STRING_LENGTH} Zeichen) überschritten.`,
      line,
    );
  }
  return { kind: "str", value: s };
}

/** Title or label of a plot. An SVG text from `to_svg()` can be longer than all other texts. */
function plotText(val: PyValue | undefined, line: number): string | undefined {
  if (val?.kind !== "str") return undefined;
  pyStr(val.value, line);
  return val.value;
}

class PyRuntimeError extends Error {
  readonly line: number;
  readonly messageDe: string;

  constructor(messageDe: string, line: number) {
    super(`Zeile ${line}: ${messageDe}`);
    this.name = "PyRuntimeError";
    this.line = line;
    this.messageDe = messageDe;
  }
}

class PyRuntimeLimitError extends PyRuntimeError {
  readonly limitKind: PythonLimitKind;

  constructor(
    limitKind: PythonLimitKind,
    messageDe: string,
    line: number,
  ) {
    super(messageDe, line);
    this.limitKind = limitKind;
  }
}

/** `break`, `continue` or `return` on its way to the loop or function that it ends. */
type PyJump =
  | { readonly kind: "break" | "continue"; readonly line: number }
  | { readonly kind: "return"; readonly line: number; readonly value: PyValue };

function rejectJump(jump: PyJump | undefined): void {
  if (jump === undefined) return;
  throw new PyRuntimeError(
    `'${jump.kind}' ist nur in einer ${jump.kind === "return" ? "Funktion" : "Schleife"} erlaubt.`,
    jump.line,
  );
}

/** V8 and JavaScriptCore throw a RangeError, Firefox an InternalError; only the text is specific. */
function isStackOverflow(err: unknown): boolean {
  return err instanceof Error && /call stack size|too much recursion/i.test(err.message);
}

class PyAwaitingInputSignal {
  readonly prompt: string;
  readonly line: number;
  constructor(prompt: string, line: number) {
    this.prompt = prompt;
    this.line = line;
  }
}

function isNumeric(v: PyValue): v is Extract<PyValue, { readonly kind: "int" | "float" | "bool" }> {
  return v.kind === "int" || v.kind === "float" || v.kind === "bool";
}

function toNumber(v: PyValue, line: number, context = "Zahl"): number {
  if (v.kind === "int" || v.kind === "float") return v.value;
  if (v.kind === "bool") return v.value ? 1 : 0;
  throw new PyRuntimeError(`${context} erwartet, aber Typ '${pyTypeName(v)}' erhalten.`, line);
}

function toInt(v: PyValue, line: number, context = "Ganzzahl"): number {
  if (v.kind === "int") return v.value;
  if (v.kind === "bool") return v.value ? 1 : 0;
  if (v.kind === "float" && Number.isInteger(v.value)) return v.value;
  throw new PyRuntimeError(`${context} erwartet, aber Typ '${pyTypeName(v)}' erhalten.`, line);
}

/** Whole number where Python accepts no float, not even 2.0; `toInt` is for places on the stage. */
function toIndex(v: PyValue, line: number, context: string): number {
  if (v.kind === "float") {
    throw new PyRuntimeError(
      `${context} muss eine ganze Zahl sein, keine Kommazahl (${formatPyValue(v, line)}). Ganzzahlig teilst du mit //.`,
      line,
    );
  }
  return toInt(v, line, context);
}

/** A whole number that may be left out or `None`. */
function toOptionalIndex(v: PyValue | undefined, line: number, context: string): number | undefined {
  return v === undefined || v.kind === "none" ? undefined : toIndex(v, line, context);
}

/** Whole number for `random` functions: rejects floats (even `1.0`) and non-finite ints. */
function toRandomInt(v: PyValue, line: number, context: string): number {
  if (v.kind === "int") {
    if (!Number.isFinite(v.value) || !Number.isInteger(v.value)) {
      throw new PyRuntimeError(
        `${context} muss eine endliche ganze Zahl sein (ValueError).`,
        line,
      );
    }
    return v.value;
  }
  if (v.kind === "bool") return v.value ? 1 : 0;
  if (v.kind === "float") {
    throw new PyRuntimeError(
      `${context} muss eine ganze Zahl sein, keine Kommazahl (${formatPyValue(v, line)}). Ganzzahlig teilst du mit // (TypeError).`,
      line,
    );
  }
  throw new PyRuntimeError(
    `${context} erwartet eine ganze Zahl, aber Typ '${pyTypeName(v)}' erhalten (TypeError).`,
    line,
  );
}

function toRandomNumber(v: PyValue, line: number, context: string): number {
  if (v.kind === "int" || v.kind === "float") return v.value;
  if (v.kind === "bool") return v.value ? 1 : 0;
  throw new PyRuntimeError(
    `${context} erwartet eine Zahl, aber Typ '${pyTypeName(v)}' erhalten (TypeError).`,
    line,
  );
}

function finalizeHash32(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

function hashSeedString(tag: number, text: string): number {
  let h = 0x811c9dc5;
  h ^= tag;
  h = Math.imul(h, 0x01000193);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    h ^= code & 0xff;
    h = Math.imul(h, 0x01000193);
    h ^= code >>> 8;
    h = Math.imul(h, 0x01000193);
  }
  return finalizeHash32(h);
}

/**
 * Maps a numeric Python seed (`int`, `bool`, or `float`) to a deterministic 32-bit `StagePrng` state.
 * - Positive 32-bit integers `[1, 0xFFFFFFFF]` map directly so `random.seed(42)` matches
 *   `new StagePrng(42)` and `{ randomSeed: 42 }` across all workshop languages.
 * - `0` (including `-0`, `0.0`, `False`) maps to state `0`, distinct from `1` (`True`, `1.0`).
 * - Negative / out-of-range integers and non-integer/non-finite floats are hashed deterministically.
 */
function seedStateFromNumber(n: number): number {
  if (n === 0) return 0;
  if (Number.isInteger(n)) {
    if (n >= 1 && n <= 0xffffffff) return n >>> 0;
    return hashSeedString(0x49 /* 'I' */, String(n));
  }
  const canonical = Number.isNaN(n) ? Number.NaN : n;
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, canonical, false);
  let h = 0x811c9dc5;
  h ^= 0x46; // 'F'
  h = Math.imul(h, 0x01000193);
  for (let i = 0; i < 8; i++) {
    h ^= view.getUint8(i);
    h = Math.imul(h, 0x01000193);
  }
  return finalizeHash32(h);
}

/** Maps a Python `str` seed to a deterministic 32-bit `StagePrng` state. */
function seedStateFromString(text: string): number {
  return hashSeedString(0x53 /* 'S' */, text);
}

function pyTypeName(v: PyValue): string {
  switch (v.kind) {
    case "none":
      return "NoneType";
    case "bool":
      return "bool";
    case "int":
      return "int";
    case "float":
      return "float";
    case "str":
      return "str";
    case "list":
      return "list";
    case "tuple":
      return "tuple";
    case "dict":
      return "dict";
    case "function":
    case "bound_method":
      return "function";
    case "class":
      return "type";
    case "instance":
      return v.cls.name;
    case "module":
      return "module";
    case "builtin":
      return "builtin_function_or_method";
    case "native":
      return v.typeName;
  }
}

function isTruthy(v: PyValue): boolean {
  switch (v.kind) {
    case "none":
      return false;
    case "bool":
      return v.value;
    case "int":
    case "float":
      return v.value !== 0;
    case "str":
      return v.value.length > 0;
    case "list":
    case "tuple":
      return v.items.length > 0;
    case "dict":
      return v.entries.size > 0;
    case "native":
      return v.len !== undefined ? v.len() > 0 : true;
    default:
      return true;
  }
}

interface FormatLimits {
  readonly items: number;
  readonly entries: number;
  readonly depth: number;
}

const COMPLETE: FormatLimits = { items: Infinity, entries: Infinity, depth: Infinity };
/** Short form for the variables of the debugger and for messages. */
const PREVIEW: FormatLimits = { items: 24, entries: 16, depth: 4 };
const PREVIEW_CHARS = 256;

/**
 * A text that needs more than `maxChars` is cut off and is then longer than `maxChars`. The caller
 * reports that as an error where the complete text matters.
 */
function formatPyValue(
  v: PyValue,
  line: number,
  reprMode = false,
  maxChars = MAX_STRING_LENGTH,
  limits = COMPLETE,
): string {
  const chunks: string[] = [];
  const budget = { remaining: Math.max(0, maxChars), truncated: false };
  const seen = new Set<object>();

  const append = (text: string): void => {
    if (budget.truncated || text.length === 0) return;
    if (text.length > budget.remaining) {
      if (budget.remaining > 0) {
        chunks.push(text.slice(0, budget.remaining));
      }
      chunks.push("...");
      budget.remaining = 0;
      budget.truncated = true;
      return;
    }
    chunks.push(text);
    budget.remaining -= text.length;
  };

  const visit = (val: PyValue, isRepr: boolean, depth: number): void => {
    if (budget.truncated) return;
    if (depth > limits.depth) {
      append("...");
      return;
    }
    if (depth > MAX_TEXT_DEPTH) {
      throw new PyRuntimeError(
        "Hier stecken zu viele Listen oder Wörterbücher ineinander, um sie als Text zu zeigen.",
        line,
      );
    }
    switch (val.kind) {
      case "none":
        append("None");
        return;
      case "bool":
        append(val.value ? "True" : "False");
        return;
      case "int":
        append(String(val.value));
        return;
      case "float":
        append(String(val.value).replace(/^-?\d+$/, "$&.0"));
        return;
      case "str": {
        if (!isRepr) {
          append(val.value);
          return;
        }
        append("'");
        const sliceLen = Math.min(val.value.length, budget.remaining + 1);
        const escaped = val.value
          .slice(0, sliceLen)
          .replaceAll("\\", "\\\\")
          .replaceAll("'", "\\'");
        append(escaped);
        if (!budget.truncated) {
          append("'");
        }
        return;
      }
      case "list": {
        if (seen.has(val)) {
          append("[...]");
          return;
        }
        seen.add(val);
        try {
          append("[");
          const limit = Math.min(val.items.length, limits.items);
          for (let i = 0; i < limit && !budget.truncated; i++) {
            if (i > 0) append(", ");
            visit(val.items[i]!, true, depth + 1);
          }
          if (!budget.truncated && val.items.length > limits.items) {
            append(", ...");
          }
          if (!budget.truncated) append("]");
        } finally {
          seen.delete(val);
        }
        return;
      }
      case "tuple": {
        if (seen.has(val)) {
          append("(...)");
          return;
        }
        seen.add(val);
        try {
          append("(");
          const limit = Math.min(val.items.length, limits.items);
          for (let i = 0; i < limit && !budget.truncated; i++) {
            if (i > 0) append(", ");
            visit(val.items[i]!, true, depth + 1);
          }
          if (!budget.truncated) {
            if (val.items.length === 1) append(",");
            else if (val.items.length > limits.items) append(", ...");
            append(")");
          }
        } finally {
          seen.delete(val);
        }
        return;
      }
      case "dict": {
        if (seen.has(val)) {
          append("{...}");
          return;
        }
        seen.add(val);
        try {
          append("{");
          let count = 0;
          for (const entry of val.entries.values()) {
            if (budget.truncated) break;
            if (count > 0) append(", ");
            if (count >= limits.entries) {
              append("...");
              break;
            }
            visit(entry.key, true, depth + 1);
            append(": ");
            visit(entry.value, true, depth + 1);
            count += 1;
          }
          if (!budget.truncated) append("}");
        } finally {
          seen.delete(val);
        }
        return;
      }
      case "function":
        append(`<function ${val.name}>`);
        return;
      case "bound_method":
        append(`<bound method ${val.fn.name}>`);
        return;
      case "class":
        append(`<class '${val.name}'>`);
        return;
      case "instance":
        append(`<${val.cls.name} object>`);
        return;
      case "module":
        append(`<module '${val.name}'>`);
        return;
      case "builtin":
        append(`<built-in function ${val.name}>`);
        return;
      case "native":
        append(val.repr ? val.repr() : `<${val.typeName}>`);
        return;
    }
  };

  visit(v, reprMode, 0);
  return chunks.join("");
}

function dictKeyString(
  key: PyValue,
  line: number,
  depth = 0,
  seen: Set<object> = new Set(),
): string {
  if (depth > MAX_STRUCT_DEPTH) {
    throw new PyRuntimeError(
      "Maximale Verschachtelungstiefe beim Vergleichen überschritten.",
      line,
    );
  }
  switch (key.kind) {
    case "str":
      return `s:${key.value}`;
    case "int":
    case "float":
      return `n:${key.value}`;
    case "bool":
      return `n:${key.value ? 1 : 0}`;
    case "none":
      return "none";
    case "tuple": {
      if (seen.has(key)) {
        throw new PyRuntimeError(
          "Maximale Verschachtelungstiefe beim Vergleichen überschritten.",
          line,
        );
      }
      seen.add(key);
      try {
        const parts: string[] = [];
        let totalLen = 4;
        for (let i = 0; i < key.items.length; i++) {
          const part = dictKeyString(key.items[i]!, line, depth + 1, seen);
          totalLen += part.length + 1;
          if (totalLen > MAX_STRING_LENGTH) {
            throw new PyRuntimeLimitError(
              "memory_limit",
              `Schlüsselgröße überschreitet das Limit (${MAX_STRING_LENGTH} Zeichen).`,
              line,
            );
          }
          parts.push(part);
        }
        return `t:(${parts.join(",")})`;
      } finally {
        seen.delete(key);
      }
    }
    default:
      throw new PyRuntimeError(
        `Typ '${pyTypeName(key)}' kann nicht als Schlüssel in einem Wörterbuch verwendet werden.`,
        line,
      );
  }
}

function pyEquals(
  a: PyValue,
  b: PyValue,
  line: number,
  depth = 0,
  activeA: Set<object> = new Set(),
  activeB: Set<object> = new Set(),
): boolean {
  if (a === b) return true;
  if (depth > MAX_STRUCT_DEPTH) {
    throw new PyRuntimeError(
      "Maximale Verschachtelungstiefe beim Vergleichen überschritten.",
      line,
    );
  }
  if (isNumeric(a) && isNumeric(b)) {
    const na = a.kind === "bool" ? (a.value ? 1 : 0) : a.value;
    const nb = b.kind === "bool" ? (b.value ? 1 : 0) : b.value;
    return na === nb;
  }
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "none":
      return true;
    case "str":
      return a.value === (b as { value: string }).value;
    case "list":
    case "tuple": {
      if (activeA.has(a) || activeB.has(b)) {
        throw new PyRuntimeError(
          "Maximale Verschachtelungstiefe beim Vergleichen überschritten.",
          line,
        );
      }
      const bItems = (b as { items: readonly PyValue[] }).items;
      if (a.items.length !== bItems.length) return false;
      activeA.add(a);
      activeB.add(b);
      try {
        for (let i = 0; i < a.items.length; i++) {
          if (!pyEquals(a.items[i]!, bItems[i]!, line, depth + 1, activeA, activeB)) return false;
        }
        return true;
      } finally {
        activeA.delete(a);
        activeB.delete(b);
      }
    }
    case "dict": {
      if (activeA.has(a) || activeB.has(b)) {
        throw new PyRuntimeError(
          "Maximale Verschachtelungstiefe beim Vergleichen überschritten.",
          line,
        );
      }
      const bEntries = (b as { entries: Map<string, { key: PyValue; value: PyValue }> }).entries;
      if (a.entries.size !== bEntries.size) return false;
      activeA.add(a);
      activeB.add(b);
      try {
        for (const [k, entry] of a.entries) {
          const other = bEntries.get(k);
          if (other === undefined || !pyEquals(entry.value, other.value, line, depth + 1, activeA, activeB)) {
            return false;
          }
        }
        return true;
      } finally {
        activeA.delete(a);
        activeB.delete(b);
      }
    }
    default:
      return false;
  }
}

function pyCompareOrder(
  a: PyValue,
  b: PyValue,
  line: number,
  depth = 0,
  activeA: Set<object> = new Set(),
  activeB: Set<object> = new Set(),
): number {
  if (depth > MAX_STRUCT_DEPTH) {
    throw new PyRuntimeError(
      "Maximale Verschachtelungstiefe beim Vergleichen überschritten.",
      line,
    );
  }
  if (isNumeric(a) && isNumeric(b)) {
    const na = a.kind === "bool" ? (a.value ? 1 : 0) : a.value;
    const nb = b.kind === "bool" ? (b.value ? 1 : 0) : b.value;
    return na < nb ? -1 : na > nb ? 1 : 0;
  }
  if (a.kind === "str" && b.kind === "str") {
    return a.value < b.value ? -1 : a.value > b.value ? 1 : 0;
  }
  if ((a.kind === "list" && b.kind === "list") || (a.kind === "tuple" && b.kind === "tuple")) {
    if (activeA.has(a) || activeB.has(b)) {
      throw new PyRuntimeError(
        "Maximale Verschachtelungstiefe beim Vergleichen überschritten.",
        line,
      );
    }
    activeA.add(a);
    activeB.add(b);
    try {
      const len = Math.min(a.items.length, b.items.length);
      for (let i = 0; i < len; i++) {
        const cmp = pyCompareOrder(a.items[i]!, b.items[i]!, line, depth + 1, activeA, activeB);
        if (cmp !== 0) return cmp;
      }
      return a.items.length < b.items.length ? -1 : a.items.length > b.items.length ? 1 : 0;
    } finally {
      activeA.delete(a);
      activeB.delete(b);
    }
  }
  throw new PyRuntimeError(
    `Vergleich zwischen '${pyTypeName(a)}' und '${pyTypeName(b)}' nicht möglich.`,
    line,
  );
}

function createRangeValue(start: number, stop: number, step: number, line: number): PyNativeVal {
  if (step === 0) {
    throw new PyRuntimeError("range() Schrittweite darf nicht 0 sein.", line);
  }
  const length =
    step > 0
      ? stop > start
        ? Math.ceil((stop - start) / step)
        : 0
      : start > stop
        ? Math.ceil((start - stop) / -step)
        : 0;

  return {
    kind: "native",
    typeName: "range",
    len: () => length,
    getItem: (idxVal, _vm, l) => {
      let idx = toIndex(idxVal, l, "Index");
      if (idx < 0) idx += length;
      if (idx < 0 || idx >= length) {
        throw new PyRuntimeError("range-Index außerhalb des gültigen Bereichs.", l);
      }
      return pyInt(start + idx * step);
    },
    iterate: function* () {
      for (let i = 0; i < length; i++) {
        yield pyInt(start + i * step);
      }
    },
    repr: () => (step === 1 ? `range(${start}, ${stop})` : `range(${start}, ${stop}, ${step})`),
  };
}

function getIterable(v: PyValue, line: number): Iterable<PyValue> {
  if (v.kind === "list" || v.kind === "tuple") return v.items;
  if (v.kind === "str") {
    return (function* () {
      for (const ch of v.value) {
        yield { kind: "str", value: ch } as PyValue;
      }
    })();
  }
  if (v.kind === "dict") {
    return (function* () {
      for (const entry of v.entries.values()) {
        yield entry.key;
      }
    })();
  }
  if (v.kind === "native" && v.iterate !== undefined) {
    return v.iterate();
  }
  throw new PyRuntimeError(`Objekt vom Typ '${pyTypeName(v)}' ist nicht iterierbar.`, line);
}

function materializeIterable(v: PyValue, line: number): PyValue[] {
  if (v.kind === "native" && v.len !== undefined && v.len() > MAX_COLLECTION_SIZE) {
    throw new PyRuntimeLimitError(
      "memory_limit",
      `Sammlung überschreitet das Limit von ${MAX_COLLECTION_SIZE} Elementen.`,
      line,
    );
  }
  const out: PyValue[] = [];
  for (const item of getIterable(v, line)) {
    if (out.length >= MAX_COLLECTION_SIZE) {
      throw new PyRuntimeLimitError(
        "memory_limit",
        `Sammlung überschreitet das Limit von ${MAX_COLLECTION_SIZE} Elementen.`,
        line,
      );
    }
    out.push(item);
  }
  return out;
}

function applyFormatSpec(val: PyValue, spec: string, line: number): string {
  // Support basic Python format specs like `.2f`, `.3f`, `d`, `04d`, `>8`
  const fixedMatch = /^\.(\d+)f$/.exec(spec);
  if (fixedMatch !== null) {
    const digits = Math.min(12, Number.parseInt(fixedMatch[1]!, 10));
    return toNumber(val, line, "Zahl für Formatierung").toFixed(digits);
  }
  const intMatch = /^(0?)(\d*)d$/.exec(spec);
  if (intMatch !== null) {
    const padChar = intMatch[1] === "0" ? "0" : " ";
    const width = intMatch[2] ? Math.min(64, Number.parseInt(intMatch[2], 10)) : 0;
    const raw = String(Math.trunc(toNumber(val, line, "Ganzzahl für Formatierung")));
    return raw.padStart(width, padChar);
  }
  return formatPyValue(val, line);
}

function createDefaultGridDoc(cols = 6, rows = 5): GridWorldDocument {
  const safeCols = Math.max(2, Math.min(32, Math.floor(cols)));
  const safeRows = Math.max(2, Math.min(32, Math.floor(rows)));
  const cells: { tile: GridTileName; items?: number }[] = [];
  for (let y = 0; y < safeRows; y++) {
    for (let x = 0; x < safeCols; x++) {
      if (x === 0 && y === 0) {
        cells.push({ tile: "start" });
      } else if (x === safeCols - 1 && y === safeRows - 1) {
        cells.push({ tile: "goal" });
      } else {
        cells.push({ tile: "floor" });
      }
    }
  }
  return {
    schema: "oide.gridworld.v1",
    title: "Python GridWorld",
    cols: safeCols,
    rows: safeRows,
    theme: "clean",
    cells,
    actors: [{ id: "bot", x: 0, y: 0, dir: "east", skin: "robot" }],
  };
}

type StmtOf<K extends PyStmt["kind"]> = Extract<PyStmt, { readonly kind: K }>;
type ExprOf<K extends PyExpr["kind"]> = Extract<PyExpr, { readonly kind: K }>;

/**
 * Every Python call nests `execBlock`, `execStmt`, `evalExpr`, `callValue` and `invokeFunction` on
 * the small JavaScript stack of a worker. All local variables of a method take part of that stack,
 * so these five handle only the simplest cases themselves.
 */
class PythonVm {
  readonly fileName: string;
  readonly traceEnabled: boolean;
  readonly maxSteps: number;

  stepsExecuted = 0;
  callDepth = 0;
  currentLine = 1;
  stdout = "";
  plotSvg: string | null = null;

  readonly trace: PythonTraceFrame[] = [];
  readonly stagePackets: CommandBatchPacket[] = [];
  private latestStageSeq = 0;
  private stageBytes = 0;
  private readonly flushHooks = new Set<() => void>();
  private readonly turtleEncoder = new CommandBatchEncoder({
    mode: StageMode.Turtle,
    onFlush: (packet) => this.recordStagePacket(packet),
  });
  private readonly flushTurtles = (): void => {
    const packet = this.turtleEncoder.flush();
    if (packet !== null) this.recordStagePacket(packet);
  };
  private turtleCount = 0;

  readonly globalEnv: PyEnv;
  private readonly builtinMap: Map<string, PyValue>;
  private readonly moduleCache = new Map<string, PyValue>();
  private readonly initialRandomState: number;
  private readonly prng: StagePrng;
  private readonly stdinQueue: string[] = [];
  private readonly interactiveInput: boolean;
  private readonly onReadLine?: (prompt: string) => string | null;
  private readonly files: Readonly<Record<string, string>>;

  constructor(options: PythonRunOptions) {
    this.fileName = options.fileName ?? "main.py";
    this.traceEnabled = options.trace ?? false;
    this.maxSteps = options.maxSteps ?? MAX_STEPS;
    this.interactiveInput = options.interactiveInput === true;
    this.files = options.files ?? {};
    this.initialRandomState = seedStateFromNumber(options.randomSeed ?? DEFAULT_RANDOM_SEED);
    this.prng = new StagePrng(DEFAULT_RANDOM_SEED);
    this.prng.setState(this.initialRandomState);
    if (options.onReadLine !== undefined) {
      this.onReadLine = options.onReadLine;
    }
    if (options.stdinLines !== undefined) {
      for (const line of options.stdinLines) {
        this.stdinQueue.push(line.replace(/\r?\n$/, ""));
      }
    } else if (options.stdin !== undefined && options.stdin.length > 0) {
      const parts = options.stdin.split("\n");
      if (options.stdin.endsWith("\n")) {
        parts.pop();
      }
      for (const part of parts) {
        this.stdinQueue.push(part.endsWith("\r") ? part.slice(0, -1) : part);
      }
    }
    this.builtinMap = this.createBuiltins();
    this.globalEnv = { values: new Map(), parent: null };
  }

  readStdinLine(prompt: string, line: number): PyValue {
    if (this.stdinQueue.length > 0) {
      return pyStr(this.stdinQueue.shift()!, line);
    }
    if (this.onReadLine !== undefined) {
      const next = this.onReadLine(prompt);
      if (next !== null) {
        return pyStr(next.replace(/\r?\n$/, ""), line);
      }
      throw new PyRuntimeError("EOFError: EOF when reading a line", line);
    }
    if (this.interactiveInput) {
      throw new PyAwaitingInputSignal(prompt, line);
    }
    throw new PyRuntimeError("EOFError: EOF when reading a line", line);
  }

  private requireStageMemory(bytes: number, line: number): void {
    if (this.stageBytes + bytes > MAX_STAGE_BYTES) {
      throw new PyRuntimeLimitError("stage_limit", TOO_MUCH_ON_STAGE_MESSAGE, line);
    }
  }

  /** Call before a stage stores something; the number of commands is limited by the stages. */
  private reserveStageMemory(bytes: number, line: number): void {
    this.requireStageMemory(bytes, line);
    this.stageBytes += bytes;
  }

  private flushPixels(engine: PixelCanvasEngine): void {
    const changed = engine.getDirtyRect();
    if (changed === null) return;
    this.requireStageMemory(changed.w * changed.h * 4, this.currentLine);
    engine.flush();
  }

  recordStagePacket(packet: CommandBatchPacket): void {
    this.reserveStageMemory(packetBytes(packet), this.currentLine);
    this.stagePackets.push(packet);
    if (packet.endSeq > this.latestStageSeq) {
      this.latestStageSeq = packet.endSeq;
    }
  }

  /** Registering a hook again moves it to the end, so the stage created last is flushed last. */
  registerFlushHook(fn: () => void): void {
    this.flushHooks.delete(fn);
    this.flushHooks.add(fn);
  }

  /** All turtles share one encoder, so their commands stay in program order with rising numbers. */
  createTurtle(width: number, height: number): PyNativeVal {
    const engine = new TurtleEngine({
      turtleId: this.turtleCount++,
      width,
      height,
      encoder: this.turtleEncoder,
    });
    this.registerFlushHook(this.flushTurtles);
    return this.wrapTurtle(engine);
  }

  /** Flushes every stage, even if one of them is full, and then reports the first problem. */
  flushAllStages(): void {
    let problem: unknown;
    for (const hook of this.flushHooks) {
      try {
        hook();
      } catch (err) {
        problem ??= err;
      }
    }
    if (problem !== undefined) throw problem;
  }

  appendStdout(text: string, line: number): void {
    if (this.stdout.length + text.length > MAX_STDOUT_BYTES) {
      throw new PyRuntimeLimitError(
        "output_limit",
        `Das Programm hat mehr als ${MAX_STDOUT_BYTES.toLocaleString("de-DE")} Zeichen ausgegeben. Vielleicht enthält es eine Endlosschleife.`,
        line,
      );
    }
    this.stdout += text;
  }

  step(line: number, env: PyEnv): void {
    this.currentLine = line;
    this.stepsExecuted += 1;
    if (this.stepsExecuted > this.maxSteps) {
      throw new PyRuntimeLimitError(
        "step_limit",
        `Das Programm wurde nach ${this.maxSteps.toLocaleString("de-DE")} Schritten angehalten. Vielleicht enthält es eine Endlosschleife.`,
        line,
      );
    }
    if (this.traceEnabled && this.trace.length < MAX_TRACE_FRAMES) {
      this.trace.push({
        stepIndex: this.stepsExecuted,
        line,
        locals: this.snapshotEnv(env),
        stdoutLen: this.stdout.length,
        stageSeq: this.latestStageSeq,
      });
    }
  }

  snapshotEnv(env: PyEnv): Readonly<Record<string, string>> {
    const out: Record<string, string> = Object.create(null) as Record<string, string>;
    let count = 0;
    for (const [k, v] of env.values) {
      if (count >= 32) break;
      if (v.kind === "module" || v.kind === "builtin" || v.kind === "function" || v.kind === "class") {
        continue;
      }
      out[k] = formatPyValue(v, this.currentLine, true, PREVIEW_CHARS, PREVIEW);
      count += 1;
    }
    return out;
  }

  lookupVar(name: string, env: PyEnv, line: number): PyValue {
    let cur: PyEnv | null = env;
    while (cur !== null) {
      if (cur.globalNames?.has(name) === true) {
        cur = this.globalEnv;
      }
      const val = cur.values.get(name);
      if (val !== undefined) return val;
      cur = cur.parent;
    }
    const builtin = this.builtinMap.get(name);
    if (builtin !== undefined) return builtin;
    throw new PyRuntimeError(`Name '${name}' ist nicht definiert.`, line);
  }

  /** Binds a name in the current scope, or at module level if the function declared it `global`. */
  private bindName(name: string, value: PyValue, env: PyEnv): void {
    const scope = env.globalNames?.has(name) === true ? this.globalEnv : env;
    scope.values.set(name, value);
  }

  executeProgram(stmts: readonly PyStmt[]): void {
    rejectJump(this.execBlock(stmts, this.globalEnv));
  }

  /** Runs the statements up to the first jump and returns that one. */
  private execBlock(stmts: readonly PyStmt[], env: PyEnv): PyJump | undefined {
    for (let i = 0; i < stmts.length; i++) {
      const jump = this.execStmt(stmts[i]!, env);
      if (jump !== undefined) return jump;
    }
    return undefined;
  }

  private execStmt(stmt: PyStmt, env: PyEnv): PyJump | undefined {
    this.step(stmt.line, env);

    switch (stmt.kind) {
      case "PassStmt":
      case "GlobalStmt":
        return;
      case "BreakStmt":
        return { kind: "break", line: stmt.line };
      case "ContinueStmt":
        return { kind: "continue", line: stmt.line };
      case "ReturnStmt": {
        const val = stmt.value !== null ? this.evalExpr(stmt.value, env) : PY_NONE;
        return { kind: "return", line: stmt.line, value: val };
      }
      case "ExprStmt": {
        const result = this.evalExpr(stmt.expr, env);
        if (result.kind === "native" && result.typeName === TURTLE_FILL_CONTEXT) {
          throw new PyRuntimeError(
            "fill() füllt nur zusammen mit 'with': with t.fill(\"blue\"): und darunter eingerückt die Fläche zeichnen.",
            stmt.line,
          );
        }
        return;
      }
      case "AssignStmt": {
        const val = this.evalExpr(stmt.value, env);
        for (let i = 0; i < stmt.targets.length; i++) {
          this.assignTarget(stmt.targets[i]!, val, env);
        }
        return;
      }
      case "AugAssignStmt":
        this.execAugAssign(stmt, env);
        return;
      case "IfStmt": {
        if (isTruthy(this.evalExpr(stmt.test, env))) {
          return this.execBlock(stmt.body, env);
        }
        for (let i = 0; i < stmt.elifs.length; i++) {
          const el = stmt.elifs[i]!;
          this.step(el.line, env);
          if (isTruthy(this.evalExpr(el.test, env))) {
            return this.execBlock(el.body, env);
          }
        }
        return this.execBlock(stmt.elseBody, env);
      }
      case "WhileStmt":
        return this.execWhile(stmt, env);
      case "ForStmt":
        return this.execFor(stmt, env);
      case "DefStmt":
        this.execDef(stmt, env);
        return;
      case "ClassStmt":
        this.execClass(stmt, env);
        return;
      case "WithStmt":
        return this.execWith(stmt, env);
      case "ImportStmt":
        this.execImport(stmt, env);
        return;
      case "FromImportStmt":
        this.execFromImport(stmt, env);
        return;
    }
  }

  private execAugAssign(stmt: StmtOf<"AugAssignStmt">, env: PyEnv): void {
    const current = this.readTarget(stmt.target, env);
    const rhs = this.evalExpr(stmt.value, env);
    const op = stmt.op.slice(0, -1) as "+" | "-" | "*" | "/" | "//" | "%";
    const next = this.applyBinaryOp(op, current, rhs, stmt.line);
    this.assignTarget(stmt.target, next, env);
  }

  private execWhile(stmt: StmtOf<"WhileStmt">, env: PyEnv): PyJump | undefined {
    while (isTruthy(this.evalExpr(stmt.test, env))) {
      this.step(stmt.line, env);
      const jump = this.execBlock(stmt.body, env);
      if (jump?.kind === "break") break;
      if (jump?.kind === "return") return jump;
    }
  }

  private execFor(stmt: StmtOf<"ForStmt">, env: PyEnv): PyJump | undefined {
    const iterVal = this.evalExpr(stmt.iter, env);
    for (const item of getIterable(iterVal, stmt.line)) {
      this.step(stmt.line, env);
      this.assignTarget(stmt.target, item, env);
      const jump = this.execBlock(stmt.body, env);
      if (jump?.kind === "break") break;
      if (jump?.kind === "return") return jump;
    }
  }

  private execDef(stmt: StmtOf<"DefStmt">, env: PyEnv): void {
    const defaults = stmt.params.map((p) =>
      p.defaultValue !== undefined ? this.evalExpr(p.defaultValue, env) : undefined,
    );
    const fnVal: PyFunctionVal = {
      kind: "function",
      name: stmt.name,
      params: stmt.params,
      defaults,
      body: stmt.body,
      closure: env,
      globalNames: stmt.globalNames,
      isLambda: false,
    };
    this.bindName(stmt.name, fnVal, env);
  }

  private execClass(stmt: StmtOf<"ClassStmt">, env: PyEnv): void {
    const classEnv: PyEnv = { values: new Map(), parent: env, globalNames: stmt.globalNames };
    rejectJump(this.execBlock(stmt.body, classEnv));
    const methods = new Map<string, PyFunctionVal>();
    for (const [k, v] of classEnv.values) {
      if (v.kind === "function") {
        methods.set(k, v);
      }
    }
    this.bindName(stmt.name, { kind: "class", name: stmt.name, methods }, env);
  }

  private execWith(stmt: StmtOf<"WithStmt">, env: PyEnv): PyJump | undefined {
    const ctxVal = this.evalExpr(stmt.context, env);
    const enterFn = this.getAttribute(ctxVal, "__enter__", stmt.line, true);
    const entered = enterFn !== undefined ? this.callValue(enterFn, [], new Map(), stmt.line) : ctxVal;
    if (stmt.alias !== null) {
      this.bindName(stmt.alias, entered, env);
    }
    try {
      return this.execBlock(stmt.body, env);
    } finally {
      const exitFn = this.getAttribute(ctxVal, "__exit__", stmt.line, true);
      if (exitFn !== undefined) {
        this.callValue(exitFn, [PY_NONE, PY_NONE, PY_NONE], new Map(), stmt.line);
      }
    }
  }

  private execImport(stmt: StmtOf<"ImportStmt">, env: PyEnv): void {
    for (const item of stmt.names) {
      const mod = this.resolveModule(item.name, stmt.line);
      this.bindName(item.alias, mod, env);
    }
  }

  private execFromImport(stmt: StmtOf<"FromImportStmt">, env: PyEnv): void {
    const mod = this.resolveModule(stmt.module, stmt.line);
    if (mod.kind !== "module") {
      throw new PyRuntimeError(`Modul '${stmt.module}' konnte nicht geladen werden.`, stmt.line);
    }
    for (const item of stmt.names) {
      if (item.name === "*") {
        for (const [k, v] of mod.members) {
          this.bindName(k, v, env);
        }
      } else {
        const member = mod.members.get(item.name);
        if (member === undefined) {
          throw new PyRuntimeError(
            `Kann '${item.name}' nicht aus Modul '${stmt.module}' importieren.`,
            stmt.line,
          );
        }
        this.bindName(item.alias, member, env);
      }
    }
  }

  private readTarget(target: PyAssignTarget, env: PyEnv): PyValue {
    switch (target.kind) {
      case "NameTarget":
        return this.lookupVar(target.name, env, target.line);
      case "AttrTarget": {
        const obj = this.evalExpr(target.object, env);
        return this.getAttribute(obj, target.attr, target.line, false)!;
      }
      case "SubscriptTarget": {
        const obj = this.evalExpr(target.object, env);
        const idx = this.evalExpr(target.index, env);
        return this.getItem(obj, idx, target.line);
      }
      case "TupleTarget":
        throw new PyRuntimeError("Erweiterte Zuweisung ist für Tupel nicht erlaubt.", target.line);
    }
  }

  private assignTarget(target: PyAssignTarget, value: PyValue, env: PyEnv): void {
    switch (target.kind) {
      case "NameTarget":
        this.bindName(target.name, value, env);
        return;
      case "AttrTarget": {
        const obj = this.evalExpr(target.object, env);
        if (obj.kind === "instance") {
          obj.attrs.set(target.attr, value);
          return;
        }
        if (obj.kind === "native" && obj.setAttr !== undefined) {
          obj.setAttr(target.attr, value, this, target.line);
          return;
        }
        throw new PyRuntimeError(
          `Attribut '${target.attr}' kann auf Typ '${pyTypeName(obj)}' nicht gesetzt werden.`,
          target.line,
        );
      }
      case "SubscriptTarget": {
        const obj = this.evalExpr(target.object, env);
        const idx = this.evalExpr(target.index, env);
        this.setItem(obj, idx, value, target.line);
        return;
      }
      case "TupleTarget": {
        const items = materializeIterable(value, target.line);
        if (items.length !== target.elements.length) {
          throw new PyRuntimeError(
            `Entpackungsfehler: ${target.elements.length} Werte erwartet, aber ${items.length} erhalten.`,
            target.line,
          );
        }
        for (let i = 0; i < target.elements.length; i++) {
          this.assignTarget(target.elements[i]!, items[i]!, env);
        }
        return;
      }
    }
  }

  evalExpr(expr: PyExpr, env: PyEnv): PyValue {
    switch (expr.kind) {
      case "NumberLit":
        return expr.isFloat ? pyFloat(expr.value) : pyInt(expr.value);
      case "StringLit":
        return pyStr(expr.value, expr.line);
      case "FStringExpr":
        return this.evalFString(expr, env);
      case "BoolLit":
        return pyBool(expr.value);
      case "NoneLit":
        return PY_NONE;
      case "NameExpr":
        return this.lookupVar(expr.name, env, expr.line);
      case "ListExpr":
        return this.evalList(expr, env);
      case "ListCompExpr":
        return this.evalListComp(expr, env);
      case "TupleExpr":
        return this.evalTuple(expr, env);
      case "DictExpr":
        return this.evalDict(expr, env);
      case "UnaryExpr":
        return this.evalUnary(expr, env);
      case "BinaryExpr": {
        const left = this.evalExpr(expr.left, env);
        const right = this.evalExpr(expr.right, env);
        return this.applyBinaryOp(expr.op, left, right, expr.line);
      }
      case "BoolOpExpr":
        return this.evalBoolOp(expr, env);
      case "CompareExpr":
        return this.evalCompare(expr, env);
      case "IfExpr":
        return isTruthy(this.evalExpr(expr.test, env))
          ? this.evalExpr(expr.body, env)
          : this.evalExpr(expr.orelse, env);
      case "LambdaExpr":
        return this.evalLambda(expr, env);
      case "CallExpr": {
        const callee = this.evalExpr(expr.callee, env);
        const posArgs: PyValue[] = [];
        const kwargs = new Map<string, PyValue>();
        for (let i = 0; i < expr.args.length; i++) {
          const arg = expr.args[i]!;
          const val = this.evalExpr(arg.value, env);
          if (arg.keyword !== undefined) {
            kwargs.set(arg.keyword, val);
          } else {
            posArgs.push(val);
          }
        }
        return this.callValue(callee, posArgs, kwargs, expr.line);
      }
      case "AttrExpr": {
        const obj = this.evalExpr(expr.object, env);
        return this.getAttribute(obj, expr.attr, expr.line, false)!;
      }
      case "SubscriptExpr": {
        const obj = this.evalExpr(expr.object, env);
        const idx = this.evalExpr(expr.index, env);
        return this.getItem(obj, idx, expr.line);
      }
      case "SliceExpr":
        return this.evalSlice(expr, env);
    }
  }

  private evalFString(expr: ExprOf<"FStringExpr">, env: PyEnv): PyValue {
    let out = "";
    let line = expr.line;
    for (const seg of expr.segments) {
      if (seg.kind === "text") {
        out += seg.value;
      } else {
        const val = this.evalExpr(seg.expr, env);
        line = seg.expr.line;
        out +=
          seg.formatSpec !== undefined
            ? applyFormatSpec(val, seg.formatSpec, line)
            : formatPyValue(val, line);
      }
      if (out.length > MAX_STRING_LENGTH) {
        throw new PyRuntimeLimitError(
          "memory_limit",
          `Zeichenkettenlimit (${MAX_STRING_LENGTH} Zeichen) überschritten.`,
          line,
        );
      }
    }
    return { kind: "str", value: out };
  }

  private evalList(expr: ExprOf<"ListExpr">, env: PyEnv): PyValue {
    if (expr.elements.length > MAX_COLLECTION_SIZE) {
      throw new PyRuntimeLimitError(
        "memory_limit",
        `Liste überschreitet das Limit von ${MAX_COLLECTION_SIZE} Elementen.`,
        expr.line,
      );
    }
    return { kind: "list", items: expr.elements.map((e) => this.evalExpr(e, env)) };
  }

  private evalListComp(expr: ExprOf<"ListCompExpr">, env: PyEnv): PyValue {
    const iterVal = this.evalExpr(expr.iter, env);
    const compEnv: PyEnv = { values: new Map(), parent: env };
    const items: PyValue[] = [];
    for (const item of getIterable(iterVal, expr.line)) {
      this.step(expr.line, compEnv);
      this.assignTarget(expr.target, item, compEnv);
      if (expr.condition === null || isTruthy(this.evalExpr(expr.condition, compEnv))) {
        if (items.length >= MAX_COLLECTION_SIZE) {
          throw new PyRuntimeLimitError(
            "memory_limit",
            `Liste überschreitet das Limit von ${MAX_COLLECTION_SIZE} Elementen.`,
            expr.line,
          );
        }
        items.push(this.evalExpr(expr.element, compEnv));
      }
    }
    return { kind: "list", items };
  }

  private evalTuple(expr: ExprOf<"TupleExpr">, env: PyEnv): PyValue {
    return { kind: "tuple", items: expr.elements.map((e) => this.evalExpr(e, env)) };
  }

  private evalDict(expr: ExprOf<"DictExpr">, env: PyEnv): PyValue {
    const entries = new Map<string, { key: PyValue; value: PyValue }>();
    for (const entry of expr.entries) {
      if (entries.size >= MAX_COLLECTION_SIZE) {
        throw new PyRuntimeLimitError(
          "memory_limit",
          `Wörterbuch überschreitet das Limit von ${MAX_COLLECTION_SIZE} Einträgen.`,
          expr.line,
        );
      }
      const k = this.evalExpr(entry.key, env);
      const v = this.evalExpr(entry.value, env);
      entries.set(dictKeyString(k, expr.line), { key: k, value: v });
    }
    return { kind: "dict", entries };
  }

  private evalUnary(expr: ExprOf<"UnaryExpr">, env: PyEnv): PyValue {
    const operand = this.evalExpr(expr.operand, env);
    if (expr.op === "not") {
      return pyBool(!isTruthy(operand));
    }
    const n = toNumber(operand, expr.line, "Zahl");
    const isFloat = operand.kind === "float";
    return expr.op === "-" ? pyNum(-n, isFloat) : pyNum(+n, isFloat);
  }

  private evalBoolOp(expr: ExprOf<"BoolOpExpr">, env: PyEnv): PyValue {
    let last: PyValue = PY_NONE;
    for (let i = 0; i < expr.values.length; i++) {
      last = this.evalExpr(expr.values[i]!, env);
      if (expr.op === "and" && !isTruthy(last)) return last;
      if (expr.op === "or" && isTruthy(last)) return last;
    }
    return last;
  }

  private evalCompare(expr: ExprOf<"CompareExpr">, env: PyEnv): PyValue {
    let left = this.evalExpr(expr.left, env);
    for (let i = 0; i < expr.ops.length; i++) {
      const right = this.evalExpr(expr.comparators[i]!, env);
      const op = expr.ops[i]!;
      let ok = false;
      switch (op) {
        case "==":
          ok = pyEquals(left, right, expr.line);
          break;
        case "!=":
          ok = !pyEquals(left, right, expr.line);
          break;
        case "<":
          ok = pyCompareOrder(left, right, expr.line) < 0;
          break;
        case "<=":
          ok = pyCompareOrder(left, right, expr.line) <= 0;
          break;
        case ">":
          ok = pyCompareOrder(left, right, expr.line) > 0;
          break;
        case ">=":
          ok = pyCompareOrder(left, right, expr.line) >= 0;
          break;
        case "is":
          ok = left === right || (left.kind === "none" && right.kind === "none");
          break;
        case "is not":
          ok = !(left === right || (left.kind === "none" && right.kind === "none"));
          break;
        case "in":
          ok = this.checkContains(right, left, expr.line);
          break;
        case "not in":
          ok = !this.checkContains(right, left, expr.line);
          break;
      }
      if (!ok) return PY_FALSE;
      left = right;
    }
    return PY_TRUE;
  }

  private evalLambda(expr: ExprOf<"LambdaExpr">, env: PyEnv): PyValue {
    const defaults = expr.params.map((p) =>
      p.defaultValue !== undefined ? this.evalExpr(p.defaultValue, env) : undefined,
    );
    return {
      kind: "function",
      name: "<lambda>",
      params: expr.params,
      defaults,
      body: expr.body,
      closure: env,
      isLambda: true,
    };
  }

  private evalSlice(expr: ExprOf<"SliceExpr">, env: PyEnv): PyValue {
    const obj = this.evalExpr(expr.object, env);
    const start = expr.start !== null ? this.evalExpr(expr.start, env) : PY_NONE;
    const stop = expr.stop !== null ? this.evalExpr(expr.stop, env) : PY_NONE;
    const step = expr.step !== null ? this.evalExpr(expr.step, env) : PY_NONE;
    return this.sliceValue(obj, start, stop, step, expr.line);
  }

  private checkContains(container: PyValue, item: PyValue, line: number): boolean {
    if (container.kind === "str") {
      if (item.kind !== "str") {
        throw new PyRuntimeError("'in <str>' erwartet eine Zeichenkette links.", line);
      }
      return container.value.includes(item.value);
    }
    if (container.kind === "list" || container.kind === "tuple") {
      return container.items.some((x) => pyEquals(x, item, line));
    }
    if (container.kind === "dict") {
      return container.entries.has(dictKeyString(item, line));
    }
    throw new PyRuntimeError(`'in' wird für Typ '${pyTypeName(container)}' nicht unterstützt.`, line);
  }

  private applyBinaryOp(
    op: "+" | "-" | "*" | "/" | "//" | "%" | "**",
    left: PyValue,
    right: PyValue,
    line: number,
  ): PyValue {
    // String concatenation & repetition
    if (op === "+" && left.kind === "str" && right.kind === "str") {
      if (left.value.length + right.value.length > MAX_STRING_LENGTH) {
        throw new PyRuntimeLimitError(
          "memory_limit",
          `Zeichenkettenlimit (${MAX_STRING_LENGTH} Zeichen) überschritten.`,
          line,
        );
      }
      return { kind: "str", value: left.value + right.value };
    }
    if (op === "*" && ((left.kind === "str" && isNumeric(right)) || (isNumeric(left) && right.kind === "str"))) {
      const str = left.kind === "str" ? left.value : (right as { value: string }).value;
      const count = toIndex(left.kind === "str" ? right : left, line, "Wiederholungszahl");
      if (count <= 0) return { kind: "str", value: "" };
      if (str.length > 0 && count > Math.floor(MAX_STRING_LENGTH / str.length)) {
        throw new PyRuntimeLimitError(
          "memory_limit",
          `Zeichenkettenlimit (${MAX_STRING_LENGTH} Zeichen) überschritten.`,
          line,
        );
      }
      return { kind: "str", value: str.repeat(count) };
    }

    // List concatenation & repetition
    if (op === "+" && left.kind === "list" && right.kind === "list") {
      if (left.items.length + right.items.length > MAX_COLLECTION_SIZE) {
        throw new PyRuntimeLimitError(
          "memory_limit",
          `Liste überschreitet das Limit von ${MAX_COLLECTION_SIZE} Elementen.`,
          line,
        );
      }
      return { kind: "list", items: [...left.items, ...right.items] };
    }
    if (op === "*" && ((left.kind === "list" && isNumeric(right)) || (isNumeric(left) && right.kind === "list"))) {
      const list = left.kind === "list" ? left.items : (right as { items: PyValue[] }).items;
      const count = toIndex(left.kind === "list" ? right : left, line, "Wiederholungszahl");
      if (count <= 0 || list.length === 0) return { kind: "list", items: [] };
      if (count > Math.floor(MAX_COLLECTION_SIZE / list.length)) {
        throw new PyRuntimeLimitError(
          "memory_limit",
          `Liste überschreitet das Limit von ${MAX_COLLECTION_SIZE} Elementen.`,
          line,
        );
      }
      const out: PyValue[] = [];
      for (let i = 0; i < count; i++) {
        for (let j = 0; j < list.length; j++) {
          out.push(list[j]!);
        }
      }
      return { kind: "list", items: out };
    }

    // Tuple concatenation
    if (op === "+" && left.kind === "tuple" && right.kind === "tuple") {
      if (left.items.length + right.items.length > MAX_COLLECTION_SIZE) {
        throw new PyRuntimeLimitError(
          "memory_limit",
          `Tupel überschreitet das Limit von ${MAX_COLLECTION_SIZE} Elementen.`,
          line,
        );
      }
      return { kind: "tuple", items: [...left.items, ...right.items] };
    }

    // Numeric arithmetic
    if (isNumeric(left) && isNumeric(right)) {
      const a = toNumber(left, line);
      const b = toNumber(right, line);
      const anyFloat = left.kind === "float" || right.kind === "float";

      switch (op) {
        case "+":
          return pyNum(a + b, anyFloat);
        case "-":
          return pyNum(a - b, anyFloat);
        case "*":
          return pyNum(a * b, anyFloat);
        case "/": {
          if (b === 0) {
            throw new PyRuntimeError("Division durch Null (ZeroDivisionError).", line);
          }
          return pyFloat(a / b);
        }
        case "//": {
          if (b === 0) {
            throw new PyRuntimeError("Ganzzahldivision durch Null (ZeroDivisionError).", line);
          }
          return pyNum(floorDivMod(a, b).quotient, anyFloat);
        }
        case "%": {
          if (b === 0) {
            throw new PyRuntimeError("Modulo durch Null (ZeroDivisionError).", line);
          }
          return pyNum(floorDivMod(a, b).remainder, anyFloat);
        }
        case "**": {
          const res = a ** b;
          if (!Number.isFinite(res)) {
            throw new PyRuntimeError("Überlauf bei Potenzierung (**).", line);
          }
          return pyNum(res, anyFloat || b < 0);
        }
      }
    }

    throw new PyRuntimeError(
      `Operator '${op}' nicht unterstützt für '${pyTypeName(left)}' und '${pyTypeName(right)}'.`,
      line,
    );
  }

  private getItem(obj: PyValue, index: PyValue, line: number): PyValue {
    if (obj.kind === "list" || obj.kind === "tuple") {
      let idx = toIndex(index, line, "Index");
      if (idx < 0) idx += obj.items.length;
      if (idx < 0 || idx >= obj.items.length) {
        throw new PyRuntimeError(`Index ${idx} außerhalb des gültigen Bereichs.`, line);
      }
      return obj.items[idx]!;
    }
    if (obj.kind === "str") {
      let idx = toIndex(index, line, "Index");
      if (idx < 0) idx += obj.value.length;
      if (idx < 0 || idx >= obj.value.length) {
        throw new PyRuntimeError(`Zeichenketten-Index ${idx} außerhalb des gültigen Bereichs.`, line);
      }
      return { kind: "str", value: obj.value[idx]! };
    }
    if (obj.kind === "dict") {
      const entry = obj.entries.get(dictKeyString(index, line));
      if (entry === undefined) {
        throw new PyRuntimeError(`Schlüssel ${formatPyValue(index, line, true, PREVIEW_CHARS, PREVIEW)} nicht im Wörterbuch gefunden.`, line);
      }
      return entry.value;
    }
    if (obj.kind === "native" && obj.getItem !== undefined) {
      return obj.getItem(index, this, line);
    }
    throw new PyRuntimeError(`Indexzugriff auf Typ '${pyTypeName(obj)}' nicht möglich.`, line);
  }

  private setItem(obj: PyValue, index: PyValue, value: PyValue, line: number): void {
    if (obj.kind === "list") {
      let idx = toIndex(index, line, "Index");
      if (idx < 0) idx += obj.items.length;
      if (idx < 0 || idx >= obj.items.length) {
        throw new PyRuntimeError(`Listen-Index ${idx} außerhalb des gültigen Bereichs.`, line);
      }
      obj.items[idx] = value;
      return;
    }
    if (obj.kind === "dict") {
      const keyStr = dictKeyString(index, line);
      if (!obj.entries.has(keyStr) && obj.entries.size >= MAX_COLLECTION_SIZE) {
        throw new PyRuntimeLimitError(
          "memory_limit",
          `Wörterbuch überschreitet das Limit von ${MAX_COLLECTION_SIZE} Einträgen.`,
          line,
        );
      }
      obj.entries.set(keyStr, { key: index, value });
      return;
    }
    if (obj.kind === "native" && obj.setItem !== undefined) {
      obj.setItem(index, value, this, line);
      return;
    }
    throw new PyRuntimeError(`Elementzuweisung für Typ '${pyTypeName(obj)}' nicht möglich.`, line);
  }

  private sliceValue(
    obj: PyValue,
    startVal: PyValue,
    stopVal: PyValue,
    stepVal: PyValue,
    line: number,
  ): PyValue {
    const step = stepVal.kind === "none" ? 1 : toIndex(stepVal, line, "Slice-Schrittweite");
    if (step === 0) {
      throw new PyRuntimeError("Slice-Schrittweite darf nicht 0 sein.", line);
    }
    const len =
      obj.kind === "list" || obj.kind === "tuple"
        ? obj.items.length
        : obj.kind === "str"
          ? obj.value.length
          : -1;
    if (len < 0) {
      throw new PyRuntimeError(`Slicing wird für Typ '${pyTypeName(obj)}' nicht unterstützt.`, line);
    }

    let start: number;
    let stop: number;
    if (step > 0) {
      start = startVal.kind === "none" ? 0 : toIndex(startVal, line, "Slice-Start");
      stop = stopVal.kind === "none" ? len : toIndex(stopVal, line, "Slice-Ende");
      if (start < 0) start += len;
      if (stop < 0) stop += len;
      start = Math.max(0, Math.min(len, start));
      stop = Math.max(0, Math.min(len, stop));
    } else {
      start = startVal.kind === "none" ? len - 1 : toIndex(startVal, line, "Slice-Start");
      stop = stopVal.kind === "none" ? -1 : toIndex(stopVal, line, "Slice-Ende");
      if (start < 0) start += len;
      if (stopVal.kind !== "none" && stop < 0) stop += len;
      start = Math.max(-1, Math.min(len - 1, start));
      stop = Math.max(-1, Math.min(len - 1, stop));
    }

    if (obj.kind === "str") {
      let out = "";
      if (step > 0) {
        for (let i = start; i < stop; i += step) out += obj.value[i]!;
      } else {
        for (let i = start; i > stop; i += step) out += obj.value[i]!;
      }
      return { kind: "str", value: out };
    }

    const srcItems = obj.kind === "list" || obj.kind === "tuple" ? obj.items : [];
    const out: PyValue[] = [];
    if (step > 0) {
      for (let i = start; i < stop; i += step) out.push(srcItems[i]!);
    } else {
      for (let i = start; i > stop; i += step) out.push(srcItems[i]!);
    }
    return obj.kind === "tuple" ? { kind: "tuple", items: out } : { kind: "list", items: out };
  }

  callValue(
    callee: PyValue,
    args: readonly PyValue[],
    kwargs: ReadonlyMap<string, PyValue>,
    line: number,
  ): PyValue {
    if (callee.kind === "builtin") {
      return callee.call(this.checkArguments(callee, args, kwargs, line), kwargs, this, line);
    }
    if (callee.kind === "bound_method") {
      return this.invokeFunction(callee.fn, [callee.self, ...args], kwargs, line);
    }
    if (callee.kind === "function") {
      return this.invokeFunction(callee, args, kwargs, line);
    }
    if (callee.kind === "class") {
      const instance: PyInstanceVal = {
        kind: "instance",
        cls: callee,
        attrs: new Map(),
      };
      const initFn = callee.methods.get("__init__");
      if (initFn !== undefined) {
        this.invokeFunction(initFn, [instance, ...args], kwargs, line);
      } else if (args.length > 0 || kwargs.size > 0) {
        throw new PyRuntimeError(
          `Klasse '${callee.name}' erwartet keine Konstruktor-Argumente.`,
          line,
        );
      }
      return instance;
    }
    throw new PyRuntimeError(`Objekt vom Typ '${pyTypeName(callee)}' ist nicht aufrufbar.`, line);
  }

  private checkArguments(
    callee: Extract<PyValue, { readonly kind: "builtin" }>,
    args: readonly PyValue[],
    kwargs: ReadonlyMap<string, PyValue>,
    line: number,
  ): readonly PyValue[] {
    if (callee.signature === undefined) return args;
    const bound = bindBuiltinArguments(callee.name, callee.signature, args, kwargs, PY_NONE);
    if (typeof bound === "string") throw new PyRuntimeError(bound, line);
    return bound;
  }

  /** Python values in order; `key` is called once for each value, as in Python. */
  private sortValues(
    values: readonly PyValue[],
    kwargs: ReadonlyMap<string, PyValue>,
    line: number,
  ): PyValue[] {
    const reverse = kwargs.get("reverse");
    const direction = reverse !== undefined && isTruthy(reverse) ? -1 : 1;
    return this.withKeys(values, kwargs, line)
      .sort((a, b) => direction * pyCompareOrder(a.key, b.key, line))
      .map((entry) => entry.value);
  }

  private withKeys(
    values: readonly PyValue[],
    kwargs: ReadonlyMap<string, PyValue>,
    line: number,
  ): { readonly key: PyValue; readonly value: PyValue }[] {
    const keyFn = kwargs.get("key") ?? PY_NONE;
    return values.map((value) => ({
      key: keyFn.kind === "none" ? value : this.callValue(keyFn, [value], new Map(), line),
      value,
    }));
  }

  /** `min` (sign -1) and `max` (sign 1): the first of the smallest or largest values. */
  private extremeValue(
    name: string,
    sign: 1 | -1,
    args: readonly PyValue[],
    kwargs: ReadonlyMap<string, PyValue>,
    line: number,
  ): PyValue {
    const defaultValue = kwargs.get("default");
    if (args.length > 1 && defaultValue !== undefined) {
      throw new PyRuntimeError(`${name}() erlaubt 'default' nur zusammen mit einer einzigen Liste.`, line);
    }
    const values = args.length === 1 ? materializeIterable(args[0]!, line) : args;
    const [first, ...others] = this.withKeys(values, kwargs, line);
    if (first === undefined) {
      if (defaultValue !== undefined) return defaultValue;
      throw new PyRuntimeError(`${name}() auf leerer Sequenz.`, line);
    }
    let best = first;
    for (const entry of others) {
      if (sign * pyCompareOrder(entry.key, best.key, line) > 0) best = entry;
    }
    return best.value;
  }

  private invokeFunction(
    fn: PyFunctionVal,
    args: readonly PyValue[],
    kwargs: ReadonlyMap<string, PyValue>,
    line: number,
  ): PyValue {
    this.callDepth += 1;
    if (this.callDepth > MAX_CALL_DEPTH) {
      this.callDepth -= 1;
      throw new PyRuntimeLimitError(
        "call_depth_exceeded",
        TOO_DEEP_MESSAGE,
        line,
      );
    }

    try {
      const localEnv = this.bindArguments(fn, args, kwargs, line);
      if (fn.isLambda) {
        this.step(line, localEnv);
        return this.evalExpr(fn.body as PyExpr, localEnv);
      }
      const jump = this.execBlock(fn.body as readonly PyStmt[], localEnv);
      if (jump?.kind === "return") return jump.value;
      rejectJump(jump);
      return PY_NONE;
    } finally {
      this.callDepth -= 1;
    }
  }

  private bindArguments(
    fn: PyFunctionVal,
    args: readonly PyValue[],
    kwargs: ReadonlyMap<string, PyValue>,
    line: number,
  ): PyEnv {
    const localEnv: PyEnv = {
      values: new Map(),
      parent: fn.closure,
      ...(fn.globalNames !== undefined ? { globalNames: fn.globalNames } : {}),
    };
    if (args.length > fn.params.length) {
      throw new PyRuntimeError(
        `Funktion '${fn.name}' erwartet höchstens ${fn.params.length} Argumente, aber ${args.length} erhalten.`,
        line,
      );
    }
    const bound = new Set<string>();
    for (let i = 0; i < args.length; i++) {
      const p = fn.params[i]!;
      localEnv.values.set(p.name, args[i]!);
      bound.add(p.name);
    }
    for (const [k, v] of kwargs) {
      if (!fn.params.some((p) => p.name === k)) {
        throw new PyRuntimeError(
          `Unerwartetes Schlüsselwortargument '${k}' für Funktion '${fn.name}'.`,
          line,
        );
      }
      if (bound.has(k)) {
        throw new PyRuntimeError(
          `Parameter '${k}' wurde mehrfach übergeben.`,
          line,
        );
      }
      localEnv.values.set(k, v);
      bound.add(k);
    }
    for (let i = 0; i < fn.params.length; i++) {
      const p = fn.params[i]!;
      if (!bound.has(p.name)) {
        const defVal = fn.defaults[i];
        if (defVal === undefined) {
          throw new PyRuntimeError(
            `Fehlendes Pflichtargument '${p.name}' für Funktion '${fn.name}'.`,
            line,
          );
        }
        localEnv.values.set(p.name, defVal);
      }
    }
    return localEnv;
  }

  private getAttribute(
    obj: PyValue,
    attr: string,
    line: number,
    optional: boolean,
  ): PyValue | undefined {
    if (obj.kind === "module") {
      const m = obj.members.get(attr);
      if (m !== undefined) return m;
    } else if (obj.kind === "instance") {
      const a = obj.attrs.get(attr);
      if (a !== undefined) return a;
      const method = obj.cls.methods.get(attr);
      if (method !== undefined) {
        return { kind: "bound_method", self: obj, fn: method };
      }
    } else if (obj.kind === "class") {
      const method = obj.methods.get(attr);
      if (method !== undefined) return method;
    } else if (obj.kind === "builtin") {
      const member = obj.attrs?.get(attr);
      if (member !== undefined) return member;
    } else if (obj.kind === "native" && obj.getAttr !== undefined) {
      const val = obj.getAttr(attr, this, line);
      if (val !== undefined) return val;
    } else if (obj.kind === "str") {
      const m = this.getStringMethod(obj.value, attr);
      if (m !== undefined) return m;
    } else if (obj.kind === "list") {
      const m = this.getListMethod(obj.items, attr);
      if (m !== undefined) return m;
    } else if (obj.kind === "dict") {
      const m = this.getDictMethod(obj.entries, attr);
      if (m !== undefined) return m;
    }

    if (optional) return undefined;
    if (obj.kind === "builtin") {
      const available = [...(obj.attrs?.keys() ?? [])];
      throw new PyRuntimeError(
        `'${obj.name}' hat kein Attribut '${attr}'.${
          available.length > 0 ? ` Vorhanden: ${available.join(", ")}.` : ""
        }`,
        line,
      );
    }
    throw new PyRuntimeError(
      `Typ '${pyTypeName(obj)}' hat kein Attribut '${attr}'.`,
      line,
    );
  }

  private getStringMethod(str: string, attr: string): PyValue | undefined {
    switch (attr) {
      case "upper":
        return {
          kind: "builtin",
          name: "str.upper",
          signature: takes(0),
          call: (_a, _k, _v, l) => pyStr(str.toUpperCase(), l),
        };
      case "lower":
        return {
          kind: "builtin",
          name: "str.lower",
          signature: takes(0),
          call: (_a, _k, _v, l) => pyStr(str.toLowerCase(), l),
        };
      case "strip":
        return {
          kind: "builtin",
          name: "str.strip",
          signature: takes(0, 1),
          call: ([chars = PY_NONE], _k, _v, l) => {
            if (chars.kind === "none") return pyStr(str.trim(), l);
            if (chars.kind !== "str") throw new PyRuntimeError("strip() erwartet eine Zeichenkette.", l);
            return pyStr(stripText(str, chars.value), l);
          },
        };
      case "split":
        return {
          kind: "builtin",
          name: "str.split",
          signature: takes(0, 2, { sep: 0, maxsplit: 1 }),
          call: ([separator = PY_NONE, limit = pyInt(-1)], _k, _v, l) => {
            if (separator.kind !== "none" && (separator.kind !== "str" || separator.value === "")) {
              throw new PyRuntimeError("split() erwartet ein Trennzeichen, das nicht leer ist.", l);
            }
            const parts = splitText(
              str,
              separator.kind === "none" ? null : separator.value,
              toIndex(limit, l, "maxsplit"),
            );
            if (parts.length > MAX_COLLECTION_SIZE) {
              throw new PyRuntimeLimitError("memory_limit", `Liste überschreitet ${MAX_COLLECTION_SIZE} Elemente.`, l);
            }
            return { kind: "list", items: parts.map((p) => ({ kind: "str", value: p })) };
          },
        };
      case "join":
        return {
          kind: "builtin",
          name: "str.join",
          signature: takes(1),
          call: (args, _k, _v, l) => {
            const items = materializeIterable(args[0] ?? PY_NONE, l);
            const strs: string[] = [];
            let totalLen = items.length > 1 ? (items.length - 1) * str.length : 0;
            if (totalLen > MAX_STRING_LENGTH) {
              throw new PyRuntimeLimitError(
                "memory_limit",
                `Zeichenkettenlimit (${MAX_STRING_LENGTH} Zeichen) überschritten.`,
                l,
              );
            }
            for (let i = 0; i < items.length; i++) {
              const x = items[i]!;
              if (x.kind !== "str") {
                throw new PyRuntimeError("join() erwartet eine Sequenz aus Zeichenketten.", l);
              }
              totalLen += x.value.length;
              if (totalLen > MAX_STRING_LENGTH) {
                throw new PyRuntimeLimitError(
                  "memory_limit",
                  `Zeichenkettenlimit (${MAX_STRING_LENGTH} Zeichen) überschritten.`,
                  l,
                );
              }
              strs.push(x.value);
            }
            return pyStr(strs.join(str), l);
          },
        };
      case "replace":
        return {
          kind: "builtin",
          name: "str.replace",
          signature: takes(2, 3, { count: 2 }),
          call: ([oldText, newText, count = pyInt(-1)], _k, _v, l) => {
            if (oldText?.kind !== "str" || newText?.kind !== "str") {
              throw new PyRuntimeError("replace(alt, neu) erwartet zwei Zeichenketten.", l);
            }
            const parts = splitForReplace(str, oldText.value, toIndex(count, l, "Anzahl"));
            const replaced = parts.length - 1;
            if (str.length + replaced * (newText.value.length - oldText.value.length) > MAX_STRING_LENGTH) {
              throw new PyRuntimeLimitError(
                "memory_limit",
                `Zeichenkettenlimit (${MAX_STRING_LENGTH} Zeichen) überschritten.`,
                l,
              );
            }
            return pyStr(parts.join(newText.value), l);
          },
        };
      case "startswith":
        return this.searchMethod(str, attr, (part, wanted) => pyBool(part?.startsWith(wanted) ?? false));
      case "endswith":
        return this.searchMethod(str, attr, (part, wanted) => pyBool(part?.endsWith(wanted) ?? false));
      case "find":
        return this.searchMethod(str, attr, (part, wanted, offset) => {
          const found = part?.indexOf(wanted) ?? -1;
          return pyInt(found === -1 ? -1 : offset + found);
        });
      default:
        return undefined;
    }
  }

  /** `text.find(wanted, start, end)` and its relatives; `part` is `null` if the range is empty. */
  private searchMethod(
    str: string,
    name: string,
    search: (part: string | null, wanted: string, offset: number) => PyValue,
  ): PyValue {
    return {
      kind: "builtin",
      name: `str.${name}`,
      signature: takes(1, 3),
      call: ([wanted, start, end], _k, _v, l) => {
        if (wanted?.kind !== "str") {
          throw new PyRuntimeError(`${name}() erwartet eine Zeichenkette.`, l);
        }
        const range = searchRange(
          str,
          toOptionalIndex(start, l, "Start"),
          toOptionalIndex(end, l, "Ende"),
        );
        return search(range?.part ?? null, wanted.value, range?.offset ?? 0);
      },
    };
  }

  private getListMethod(items: PyValue[], attr: string): PyValue | undefined {
    switch (attr) {
      case "append":
        return {
          kind: "builtin",
          name: "list.append",
          signature: takes(1),
          call: (args, _k, _v, l) => {
            if (items.length >= MAX_COLLECTION_SIZE) {
              throw new PyRuntimeLimitError("memory_limit", `Liste überschreitet ${MAX_COLLECTION_SIZE} Elemente.`, l);
            }
            items.push(args[0] ?? PY_NONE);
            return PY_NONE;
          },
        };
      case "pop":
        return {
          kind: "builtin",
          name: "list.pop",
          signature: takes(0, 1),
          call: (args, _k, _v, l) => {
            if (items.length === 0) throw new PyRuntimeError("pop() auf leerer Liste.", l);
            if (args.length === 0) return items.pop()!;
            let idx = toIndex(args[0]!, l, "Index");
            if (idx < 0) idx += items.length;
            if (idx < 0 || idx >= items.length) throw new PyRuntimeError("Listen-Index außerhalb des Bereichs.", l);
            return items.splice(idx, 1)[0]!;
          },
        };
      case "extend":
        return {
          kind: "builtin",
          name: "list.extend",
          signature: takes(1),
          call: (args, _k, _v, l) => {
            const extra = materializeIterable(args[0] ?? PY_NONE, l);
            if (items.length + extra.length > MAX_COLLECTION_SIZE) {
              throw new PyRuntimeLimitError("memory_limit", `Liste überschreitet ${MAX_COLLECTION_SIZE} Elemente.`, l);
            }
            items.push(...extra);
            return PY_NONE;
          },
        };
      case "clear":
        return {
          kind: "builtin",
          name: "list.clear",
          signature: takes(0),
          call: () => {
            items.length = 0;
            return PY_NONE;
          },
        };
      case "copy":
        return {
          kind: "builtin",
          name: "list.copy",
          signature: takes(0),
          call: () => ({ kind: "list", items: items.slice() }),
        };
      case "reverse":
        return {
          kind: "builtin",
          name: "list.reverse",
          signature: takes(0),
          call: () => {
            items.reverse();
            return PY_NONE;
          },
        };
      case "sort":
        return {
          kind: "builtin",
          name: "list.sort",
          signature: takes(0, 0, { key: null, reverse: null }),
          call: (_args, kwargs, vm, l) => {
            // As in Python, the list is empty while `key` runs.
            let values = items.splice(0);
            let changed = false;
            try {
              values = vm.sortValues(values, kwargs, l);
            } finally {
              changed = items.length > 0;
              items.length = 0;
              for (const value of values) items.push(value);
            }
            if (changed) {
              throw new PyRuntimeError("Die Liste wurde verändert, während sort() sie sortiert.", l);
            }
            return PY_NONE;
          },
        };
      default:
        return undefined;
    }
  }

  private getDictMethod(
    entries: Map<string, { key: PyValue; value: PyValue }>,
    attr: string,
  ): PyValue | undefined {
    switch (attr) {
      case "keys":
        return {
          kind: "builtin",
          name: "dict.keys",
          signature: takes(0),
          call: () => ({ kind: "list", items: Array.from(entries.values(), (e) => e.key) }),
        };
      case "values":
        return {
          kind: "builtin",
          name: "dict.values",
          signature: takes(0),
          call: () => ({ kind: "list", items: Array.from(entries.values(), (e) => e.value) }),
        };
      case "items":
        return {
          kind: "builtin",
          name: "dict.items",
          signature: takes(0),
          call: () => ({
            kind: "list",
            items: Array.from(entries.values(), (e) => ({ kind: "tuple", items: [e.key, e.value] })),
          }),
        };
      case "get":
        return {
          kind: "builtin",
          name: "dict.get",
          signature: takes(1, 2),
          call: (args, _k, _v, l) => {
            const key = args[0] ?? PY_NONE;
            const found = entries.get(dictKeyString(key, l));
            return found !== undefined ? found.value : (args[1] ?? PY_NONE);
          },
        };
      case "pop":
        return {
          kind: "builtin",
          name: "dict.pop",
          signature: takes(1, 2),
          call: (args, _k, _v, l) => {
            const key = args[0] ?? PY_NONE;
            const k = dictKeyString(key, l);
            const found = entries.get(k);
            if (found !== undefined) {
              entries.delete(k);
              return found.value;
            }
            if (args.length >= 2) return args[1]!;
            throw new PyRuntimeError(`Schlüssel ${formatPyValue(key, l, true, PREVIEW_CHARS, PREVIEW)} nicht im Wörterbuch.`, l);
          },
        };
      case "clear":
        return {
          kind: "builtin",
          name: "dict.clear",
          signature: takes(0),
          call: () => {
            entries.clear();
            return PY_NONE;
          },
        };
      default:
        return undefined;
    }
  }

  private createBuiltins(): Map<string, PyValue> {
    const map = new Map<string, PyValue>();
    const def = (name: string, signature: BuiltinSignature, call: PyBuiltinHandler) => {
      map.set(name, { kind: "builtin", name, signature, call });
    };

    // The output is always visible at once, so `flush` needs no work.
    const printSignature = takes(0, Infinity, { sep: null, end: null, flush: null });
    def("print", printSignature, (args, kwargs, vm, line) => {
      const textOption = (name: string, standard: string): string => {
        const value = kwargs.get(name) ?? PY_NONE;
        if (value.kind === "none") return standard;
        if (value.kind === "str") return value.value;
        throw new PyRuntimeError(
          `print() erwartet für '${name}' eine Zeichenkette, aber Typ '${pyTypeName(value)}' erhalten.`,
          line,
        );
      };
      const sep = textOption("sep", " ");
      const end = textOption("end", "\n");
      let text = "";
      for (let i = 0; i < args.length && text.length <= MAX_STDOUT_BYTES; i++) {
        text += (i > 0 ? sep : "") + formatPyValue(args[i]!, line, false, MAX_STDOUT_BYTES);
      }
      vm.appendStdout(text + end, line);
      return PY_NONE;
    });

    def("input", takes(0, 1), (args, _k, vm, line) => {
      const prompt = args.length === 1 ? formatPyValue(args[0]!, line, false, MAX_STDOUT_BYTES) : "";
      if (prompt.length > 0) {
        vm.appendStdout(prompt, line);
      }
      return vm.readStdinLine(prompt, line);
    });

    def("range", takes(1, 3), (args, _k, _vm, line) => {
      if (args.length === 1) {
        return createRangeValue(0, toIndex(args[0]!, line, "range-Ende"), 1, line);
      }
      if (args.length === 2) {
        return createRangeValue(
          toIndex(args[0]!, line, "range-Start"),
          toIndex(args[1]!, line, "range-Ende"),
          1,
          line,
        );
      }
      return createRangeValue(
        toIndex(args[0]!, line, "range-Start"),
        toIndex(args[1]!, line, "range-Ende"),
        toIndex(args[2]!, line, "range-Schrittweite"),
        line,
      );
    });

    def("len", takes(1), (args, _k, _vm, line) => {
      const obj = args[0]!;
      if (obj.kind === "list" || obj.kind === "tuple") return pyInt(obj.items.length);
      if (obj.kind === "str") return pyInt(obj.value.length);
      if (obj.kind === "dict") return pyInt(obj.entries.size);
      if (obj.kind === "native" && obj.len !== undefined) return pyInt(obj.len());
      throw new PyRuntimeError(`Objekt vom Typ '${pyTypeName(obj)}' hat keine Länge.`, line);
    });

    def("abs", takes(1), (args, _k, _vm, line) => {
      const v = args[0]!;
      const n = toNumber(v, line);
      return pyNum(Math.abs(n), v.kind === "float");
    });

    const extremeSignature = takes(1, Infinity, { key: null, default: null });
    def("min", extremeSignature, (args, kwargs, vm, line) => vm.extremeValue("min", -1, args, kwargs, line));
    def("max", extremeSignature, (args, kwargs, vm, line) => vm.extremeValue("max", 1, args, kwargs, line));

    def("sum", takes(1, 2, { start: 1 }), (args, _k, _vm, line) => {
      const items = materializeIterable(args[0]!, line);
      let acc = args[1] !== undefined ? toNumber(args[1], line) : 0;
      let isFloat = args[1]?.kind === "float";
      for (const item of items) {
        if (item.kind === "float") isFloat = true;
        acc += toNumber(item, line);
      }
      return pyNum(acc, isFloat);
    });

    def("round", takes(1, 2, { number: 0, ndigits: 1 }), (args, _k, _vm, line) => {
      const n = toNumber(args[0]!, line);
      if (args.length === 1 || args[1]!.kind === "none") {
        return pyInt(Math.round(n));
      }
      const digits = toIndex(args[1]!, line, "Zahl der Nachkommastellen");
      const factor = 10 ** digits;
      return pyFloat(Math.round(n * factor) / factor);
    });

    def("int", takes(0, 2, { base: 1 }), (args, _k, _vm, line) => {
      if (args.length === 0) return pyInt(0);
      const v = args[0]!;
      if (args.length === 2 && v.kind !== "str") {
        throw new PyRuntimeError("int() mit Basis erwartet eine Zeichenkette.", line);
      }
      if (v.kind === "int") return v;
      if (v.kind === "float") return pyInt(Math.trunc(v.value));
      if (v.kind === "bool") return pyInt(v.value ? 1 : 0);
      if (v.kind === "str") {
        const base = args[1] !== undefined ? toIndex(args[1], line, "Basis") : 10;
        if (base < 2 || base > 36) {
          throw new PyRuntimeError("Die Basis von int() muss zwischen 2 und 36 liegen.", line);
        }
        const parsed = parsePythonInt(v.value, base);
        if (parsed === null) {
          throw new PyRuntimeError(`Kann '${v.value}' nicht in int umwandeln.`, line);
        }
        return pyInt(parsed);
      }
      throw new PyRuntimeError(`int() unterstützt Typ '${pyTypeName(v)}' nicht.`, line);
    });

    def("float", takes(0, 1), (args, _k, _vm, line) => {
      if (args.length === 0) return pyFloat(0);
      const v = args[0]!;
      if (v.kind === "float" || v.kind === "int") return pyFloat(v.value);
      if (v.kind === "bool") return pyFloat(v.value ? 1 : 0);
      if (v.kind === "str") {
        const parsed = parsePythonFloat(v.value);
        if (parsed === null) {
          throw new PyRuntimeError(`Kann '${v.value}' nicht in float umwandeln.`, line);
        }
        return pyFloat(parsed);
      }
      throw new PyRuntimeError(`float() unterstützt Typ '${pyTypeName(v)}' nicht.`, line);
    });

    def("str", takes(0, 1), (args, _k, _vm, line) => {
      if (args.length === 0) return { kind: "str", value: "" };
      return pyStr(formatPyValue(args[0]!, line), line);
    });

    def("bool", takes(0, 1), (args) => {
      if (args.length === 0) return PY_FALSE;
      return pyBool(isTruthy(args[0]!));
    });

    def("list", takes(0, 1), (args, _k, _vm, line) => {
      if (args.length === 0) return { kind: "list", items: [] };
      return { kind: "list", items: materializeIterable(args[0]!, line) };
    });

    def("tuple", takes(0, 1), (args, _k, _vm, line) => {
      if (args.length === 0) return { kind: "tuple", items: [] };
      return { kind: "tuple", items: materializeIterable(args[0]!, line) };
    });

    def("dict", takes(0, 1, "any"), (args, kwargs, _vm, line) => {
      const entries = new Map<string, { key: PyValue; value: PyValue }>();
      const source = args[0];
      if (source?.kind === "dict") {
        for (const [k, v] of source.entries) {
          entries.set(k, { key: v.key, value: v.value });
        }
      } else if (source !== undefined) {
        for (const pair of materializeIterable(source, line)) {
          const items = materializeIterable(pair, line);
          if (items.length !== 2) {
            throw new PyRuntimeError(
              `dict() erwartet Paare aus Schlüssel und Wert, aber ein Eintrag hat die Länge ${items.length}.`,
              line,
            );
          }
          entries.set(dictKeyString(items[0]!, line), { key: items[0]!, value: items[1]! });
        }
      }
      for (const [k, v] of kwargs) {
        const keyVal: PyValue = { kind: "str", value: k };
        entries.set(dictKeyString(keyVal, line), { key: keyVal, value: v });
      }
      return { kind: "dict", entries };
    });

    def("sorted", takes(1, 1, { key: null, reverse: null }), (args, kwargs, vm, line) => ({
      kind: "list",
      items: vm.sortValues(materializeIterable(args[0]!, line), kwargs, line),
    }));

    def("reversed", takes(1), (args, _k, _vm, line) => {
      const items = materializeIterable(args[0]!, line);
      items.reverse();
      return { kind: "list", items };
    });

    def("enumerate", takes(1, 2, { iterable: 0, start: 1 }), (args, _k, _vm, line) => {
      const start = args[1] !== undefined ? toIndex(args[1], line, "Startwert") : 0;
      const items = materializeIterable(args[0]!, line);
      return {
        kind: "list",
        items: items.map((val, i) => ({ kind: "tuple", items: [pyInt(start + i), val] })),
      };
    });

    def("zip", takes(0, Infinity), (args, _k, _vm, line) => {
      if (args.length === 0) return { kind: "list", items: [] };
      const lists = args.map((a) => materializeIterable(a, line));
      const minLen = Math.min(...lists.map((l) => l.length));
      const out: PyValue[] = [];
      for (let i = 0; i < minLen; i++) {
        out.push({ kind: "tuple", items: lists.map((l) => l[i]!) });
      }
      return { kind: "list", items: out };
    });

    def("chr", takes(1), (args, _k, _vm, line) => {
      const code = toIndex(args[0]!, line, "Zeichencode");
      if (code < 0 || code > 0x10ffff) {
        throw new PyRuntimeError(`chr() Argument ${code} außerhalb des Unicode-Bereichs.`, line);
      }
      return { kind: "str", value: String.fromCodePoint(code) };
    });

    def("ord", takes(1), (args, _k, _vm, line) => {
      const s = args[0];
      if (s?.kind !== "str" || Array.from(s.value).length !== 1) {
        throw new PyRuntimeError("ord() erwartet genau ein Zeichen.", line);
      }
      return pyInt(s.value.codePointAt(0)!);
    });

    def("type", takes(1), (args) => ({
      kind: "str",
      value: `<class '${pyTypeName(args[0]!)}'>`,
    }));

    return map;
  }

  private resolveModule(moduleName: string, line: number): PyValue {
    const cached = this.moduleCache.get(moduleName);
    if (cached !== undefined) return cached;

    if (moduleName === "math") {
      const mod = this.createMathModule();
      this.moduleCache.set(moduleName, mod);
      return mod;
    }

    if (moduleName === "random") {
      const mod = this.createRandomModule();
      this.moduleCache.set(moduleName, mod);
      return mod;
    }

    if (
      moduleName === "werkstatt" ||
      moduleName === "oide" ||
      moduleName === "oide.turtle" ||
      moduleName === "oide.grid" ||
      moduleName === "oide.pixel" ||
      moduleName === "oide.plot" ||
      moduleName === "oide.stage"
    ) {
      const mod = this.createWerkstattModule(moduleName);
      this.moduleCache.set(moduleName, mod);
      return mod;
    }

    throw new PyRuntimeError(
      `Modul '${moduleName}' nicht gefunden. Verfügbar: math, random, werkstatt (und oide.*).`,
      line,
    );
  }

  private createMathModule(): PyValue {
    const members = new Map<string, PyValue>();
    members.set("pi", pyFloat(Math.PI));
    members.set("e", pyFloat(Math.E));
    members.set("tau", pyFloat(Math.PI * 2));

    const unary = (name: string, fn: (x: number) => number, intResult = false) => {
      members.set(name, {
        kind: "builtin",
        name: `math.${name}`,
        signature: takes(1),
        call: (args, _k, _vm, l) => {
          const x = toNumber(args[0] ?? PY_NONE, l, `Argument für math.${name}`);
          const res = fn(x);
          if (!Number.isFinite(res)) {
            throw new PyRuntimeError(`Ungültiger Definitionsbereich in math.${name}().`, l);
          }
          return intResult ? pyInt(res) : pyFloat(res);
        },
      });
    };

    unary("sin", Math.sin);
    unary("cos", Math.cos);
    unary("tan", Math.tan);
    unary("sqrt", Math.sqrt);
    unary("floor", Math.floor, true);
    unary("ceil", Math.ceil, true);
    unary("radians", (d) => (d * Math.PI) / 180);
    unary("degrees", (r) => (r * 180) / Math.PI);
    unary("exp", Math.exp);
    unary("fabs", Math.abs);

    members.set("log", {
      kind: "builtin",
      name: "math.log",
      signature: takes(1, 2),
      call: (args, _k, _vm, l) => {
        const x = toNumber(args[0] ?? PY_NONE, l);
        const res = args[1] !== undefined ? Math.log(x) / Math.log(toNumber(args[1], l)) : Math.log(x);
        if (!Number.isFinite(res)) throw new PyRuntimeError("math.log() Definitionsbereichsfehler.", l);
        return pyFloat(res);
      },
    });
    members.set("atan2", {
      kind: "builtin",
      name: "math.atan2",
      signature: takes(2),
      call: (args, _k, _vm, l) => pyFloat(Math.atan2(toNumber(args[0] ?? PY_NONE, l), toNumber(args[1] ?? PY_NONE, l))),
    });
    members.set("pow", {
      kind: "builtin",
      name: "math.pow",
      signature: takes(2),
      call: (args, _k, _vm, l) => {
        const res = Math.pow(toNumber(args[0] ?? PY_NONE, l), toNumber(args[1] ?? PY_NONE, l));
        if (!Number.isFinite(res)) throw new PyRuntimeError("Überlauf in math.pow().", l);
        return pyFloat(res);
      },
    });

    return { kind: "module", name: "math", members };
  }

  private randBelow(count: number, line: number): number {
    if (!Number.isFinite(count) || count <= 0) {
      throw new PyRuntimeError("random: Ungültiger Zahlenbereich (ValueError).", line);
    }
    if (count === 1) return 0;
    if (count <= 0x100000000) {
      return this.prng.nextInt(0, count - 1);
    }
    return Number(this.randBelowBigInt(BigInt(Math.trunc(count)), line));
  }

  private randBelowBigInt(count: bigint, line: number): bigint {
    if (count <= 0n) {
      throw new PyRuntimeError("random: Ungültiger Zahlenbereich (ValueError).", line);
    }
    if (count === 1n) return 0n;
    if (count <= 0x100000000n) {
      return BigInt(this.prng.nextInt(0, Number(count) - 1));
    }
    // Combine two 32-bit Mulberry32 draws into an exact 53-bit uniform integer in [0, 2^53).
    const hi = BigInt(this.prng.nextUint32() >>> 5);
    const lo = BigInt(this.prng.nextUint32() >>> 6);
    const u53 = (hi << 26n) | lo;
    return (u53 * count) >> 53n;
  }

  private createRandomModule(): PyValue {
    const members = new Map<string, PyValue>();

    const def = (name: string, signature: BuiltinSignature, call: PyBuiltinHandler) => {
      members.set(name, { kind: "builtin", name: `random.${name}`, signature, call });
    };

    // Deterministic reseed: `seed()` / `seed(None)` resets to the VM's initial seed
    // (`options.randomSeed ?? DEFAULT_RANDOM_SEED`) without consulting system time.
    def("seed", takes(0, 1, { a: 0 }), (args, _k, _vm, line) => {
      const seedVal = args[0];
      if (seedVal === undefined || seedVal.kind === "none") {
        this.prng.setState(this.initialRandomState);
        return PY_NONE;
      }
      if (seedVal.kind === "int" || seedVal.kind === "float") {
        this.prng.setState(seedStateFromNumber(seedVal.value));
        return PY_NONE;
      }
      if (seedVal.kind === "bool") {
        this.prng.setState(seedStateFromNumber(seedVal.value ? 1 : 0));
        return PY_NONE;
      }
      if (seedVal.kind === "str") {
        this.prng.setState(seedStateFromString(seedVal.value));
        return PY_NONE;
      }
      throw new PyRuntimeError(
        `random.seed(): Typ '${pyTypeName(seedVal)}' ist kein gültiger Seed. Erlaubt: None, int, float, str (TypeError).`,
        line,
      );
    });

    def("random", takes(0), () => pyFloat(this.prng.nextFloat()));

    def("uniform", takes(2, 2, { a: 0, b: 1 }), (args, _k, _vm, line) => {
      const a = toRandomNumber(args[0]!, line, "random.uniform() erster Wert");
      const b = toRandomNumber(args[1]!, line, "random.uniform() zweiter Wert");
      return pyFloat(this.prng.nextRange(a, b));
    });

    def("randint", takes(2, 2, { a: 0, b: 1 }), (args, _k, _vm, line) => {
      const a = toRandomInt(args[0]!, line, "random.randint() Untergrenze");
      const b = toRandomInt(args[1]!, line, "random.randint() Obergrenze");
      if (a > b) {
        throw new PyRuntimeError(
          `random.randint(): Leerer Bereich (${a} bis ${b}); Untergrenze darf nicht größer als Obergrenze sein (ValueError).`,
          line,
        );
      }
      const span = b - a + 1;
      if (Number.isSafeInteger(a) && Number.isSafeInteger(b) && Number.isSafeInteger(span)) {
        return pyInt(a + this.randBelow(span, line));
      }
      const exactSpan = BigInt(b) - BigInt(a) + 1n;
      return pyInt(Number(BigInt(a) + this.randBelowBigInt(exactSpan, line)));
    });

    def("randrange", takes(1, 3, { start: 0, stop: 1, step: 2 }), (args, _k, _vm, line) => {
      const start = toRandomInt(args[0]!, line, "random.randrange() Startwert");
      const stopArg = args[1];
      const stepArg = args[2];
      if (stopArg === undefined || stopArg.kind === "none") {
        // Match CPython sentinel identity: accept omitted step or exact int `1`, reject `True` / `1.0` / other values.
        if (stepArg !== undefined && !(stepArg.kind === "int" && stepArg.value === 1)) {
          throw new PyRuntimeError(
            "random.randrange(): Endwert fehlt bei angegebener Schrittweite (TypeError).",
            line,
          );
        }
        if (start <= 0) {
          throw new PyRuntimeError(
            `random.randrange(): Leerer Bereich für randrange(${start}) (ValueError).`,
            line,
          );
        }
        return pyInt(
          Number.isSafeInteger(start)
            ? this.randBelow(start, line)
            : Number(this.randBelowBigInt(BigInt(start), line)),
        );
      }

      const stop = toRandomInt(stopArg, line, "random.randrange() Endwert");
      const step =
        stepArg !== undefined ? toRandomInt(stepArg, line, "random.randrange() Schrittweite") : 1;
      if (step === 0) {
        throw new PyRuntimeError(
          "random.randrange(): Schrittweite darf nicht 0 sein (ValueError).",
          line,
        );
      }
      const width = step > 0 ? stop - start : start - stop;
      if (width <= 0) {
        throw new PyRuntimeError(
          `random.randrange(): Leerer Bereich für randrange(${start}, ${stop}, ${step}) (ValueError).`,
          line,
        );
      }
      if (
        Number.isSafeInteger(start) &&
        Number.isSafeInteger(stop) &&
        Number.isSafeInteger(step) &&
        Number.isSafeInteger(width)
      ) {
        const absStep = Math.abs(step);
        const count = Math.floor((width - 1) / absStep) + 1;
        return pyInt(start + this.randBelow(count, line) * step);
      }
      const bigStart = BigInt(start);
      const bigStop = BigInt(stop);
      const bigStep = BigInt(step);
      const exactWidth = bigStep > 0n ? bigStop - bigStart : bigStart - bigStop;
      const absStep = bigStep > 0n ? bigStep : -bigStep;
      const exactCount = (exactWidth - 1n) / absStep + 1n;
      const idx = this.randBelowBigInt(exactCount, line);
      return pyInt(Number(bigStart + idx * bigStep));
    });

    def("choice", takes(1, 1, { seq: 0 }), (args, _k, vm, line) => {
      const seq = args[0]!;
      if (seq.kind === "list" || seq.kind === "tuple") {
        if (seq.items.length === 0) {
          throw new PyRuntimeError(
            "random.choice(): Auswahl aus leerer Sequenz nicht möglich (IndexError).",
            line,
          );
        }
        return seq.items[this.randBelow(seq.items.length, line)]!;
      }
      if (seq.kind === "str") {
        if (seq.value.length === 0) {
          throw new PyRuntimeError(
            "random.choice(): Auswahl aus leerer Sequenz nicht möglich (IndexError).",
            line,
          );
        }
        const chars = Array.from(seq.value);
        return { kind: "str", value: chars[this.randBelow(chars.length, line)]! };
      }
      if (seq.kind === "native" && seq.len !== undefined && seq.getItem !== undefined) {
        const length = seq.len();
        if (length === 0) {
          throw new PyRuntimeError(
            "random.choice(): Auswahl aus leerer Sequenz nicht möglich (IndexError).",
            line,
          );
        }
        return seq.getItem(pyInt(this.randBelow(length, line)), vm, line);
      }
      throw new PyRuntimeError(
        `random.choice(): Objekt vom Typ '${pyTypeName(seq)}' ist keine Sequenz (TypeError).`,
        line,
      );
    });

    def("shuffle", takes(1, 1, { x: 0 }), (args, _k, _vm, line) => {
      const seq = args[0]!;
      if (seq.kind !== "list") {
        throw new PyRuntimeError(
          `random.shuffle(): Typ '${pyTypeName(seq)}' kann nicht an Ort und Stelle gemischt werden; eine Liste wird erwartet (TypeError).`,
          line,
        );
      }
      const items = seq.items;
      for (let i = items.length - 1; i > 0; i--) {
        const j = this.randBelow(i + 1, line);
        const tmp = items[i]!;
        items[i] = items[j]!;
        items[j] = tmp;
      }
      return PY_NONE;
    });

    return { kind: "module", name: "random", members };
  }

  private createWerkstattModule(moduleName: string): PyValue {
    const members = new Map<string, PyValue>();

    // Color constants (Okabe-Ito palette)
    const colorMap = new Map<string, PyValue>();
    for (const [k, hex] of Object.entries(OKABE_ITO_PALETTE)) {
      colorMap.set(k, { kind: "str", value: hex });
    }
    const colorObj: PyNativeVal = {
      kind: "native",
      typeName: "Color",
      getAttr: (attr) => colorMap.get(attr),
      repr: () => "<werkstatt.Color>",
    };
    members.set("Color", colorObj);

    // Conversions the blocks do silently; the code generated from blocks needs them (blocks/xray.ts).
    const defineConversion = (
      name: string,
      arity: number,
      convert: (args: readonly PyValue[], line: number) => PyValue,
    ): void => {
      members.set(name, {
        kind: "builtin",
        name,
        call: (args, _k, _vm, line) => {
          if (args.length !== arity) {
            throw new PyRuntimeError(
              `${name}() erwartet ${arity} ${arity === 1 ? "Argument" : "Argumente"}, aber ${args.length} erhalten.`,
              line,
            );
          }
          return convert(args, line);
        },
      });
    };
    const asText = (value: PyValue, line: number): PyValue => ({ kind: "str", value: formatPyValue(value, line) });
    defineConversion("add", 2, ([a, b], line) =>
      a!.kind === "str" || b!.kind === "str"
        ? this.applyBinaryOp("+", asText(a!, line), asText(b!, line), line)
        : this.applyBinaryOp("+", a!, b!, line),
    );
    defineConversion("to_number", 1, ([value], line) => {
      if (value!.kind === "str") {
        const parsed = Number(value!.value);
        return pyNum(Number.isFinite(parsed) ? parsed : 0);
      }
      if (!isNumeric(value!)) {
        throw new PyRuntimeError(
          `to_number() kann den Typ '${pyTypeName(value!)}' nicht in eine Zahl umwandeln.`,
          line,
        );
      }
      return value!.kind === "bool" ? pyInt(value!.value ? 1 : 0) : value!;
    });
    defineConversion("is_true", 1, ([value]) =>
      pyBool(
        value!.kind === "str" ? !["", "0", "false"].includes(value!.value) : isTruthy(value!),
      ),
    );

    // Turtle constructor
    const turtleCtor: PyValue = {
      kind: "builtin",
      name: "Turtle",
      call: (_args, kwargs, vm) => {
        const width = kwargs.has("width") ? toNumber(kwargs.get("width")!, vm.currentLine) : 800;
        const height = kwargs.has("height") ? toNumber(kwargs.get("height")!, vm.currentLine) : 600;
        return vm.createTurtle(width, height);
      },
    };
    members.set("Turtle", turtleCtor);

    // PixelCanvas constructor
    const pixelCtor: PyValue = {
      kind: "builtin",
      name: "PixelCanvas",
      call: (args, kwargs, vm, line) => {
        const w = toInt(args[0] ?? kwargs.get("width") ?? pyInt(32), line, "Breite");
        const h = toInt(args[1] ?? kwargs.get("height") ?? pyInt(32), line, "Höhe");
        let engine: PixelCanvasEngine;
        try {
          engine = new PixelCanvasEngine(w, h, {
            onBatch: (pkt) => vm.recordStagePacket(pkt),
          });
        } catch (err) {
          throw new PyRuntimeError(
            err instanceof Error ? err.message : "Ungültige PixelCanvas-Größe.",
            line,
          );
        }
        vm.reserveStageMemory(STAGE_OBJECT_BYTES + engine.data.byteLength, line);
        vm.registerFlushHook(() => vm.flushPixels(engine));
        return vm.wrapPixelCanvas(engine);
      },
    };
    members.set("PixelCanvas", pixelCtor);

    // Plot / Plotter constructor
    const plotCtor: PyValue = {
      kind: "builtin",
      name: "Plot",
      call: (args, kwargs, vm, line) => {
        const titleVal = kwargs.get("title") ?? args[0];
        const xLabelVal = kwargs.get("x_label") ?? args[1];
        const yLabelVal = kwargs.get("y_label") ?? args[2];
        const title = plotText(titleVal, line);
        const xLabel = plotText(xLabelVal, line);
        const yLabel = plotText(yLabelVal, line);
        vm.reserveStageMemory(STAGE_OBJECT_BYTES + textBytes(title, xLabel, yLabel), line);
        const engine = new PlotEngine({
          ...(title !== undefined ? { title } : {}),
          ...(xLabel !== undefined ? { xLabel } : {}),
          ...(yLabel !== undefined ? { yLabel } : {}),
          ...(kwargs.has("width") ? { width: toNumber(kwargs.get("width")!, line) } : {}),
          ...(kwargs.has("height") ? { height: toNumber(kwargs.get("height")!, line) } : {}),
          onBatch: (pkt) => vm.recordStagePacket(pkt),
        });
        return vm.wrapPlot(engine);
      },
    };
    members.set("Plot", plotCtor);
    members.set("Plotter", plotCtor);

    // GridWorld constructor
    const gridCtor: PyValue = {
      kind: "builtin",
      name: "GridWorld",
      call: (args, kwargs, vm, line) => {
        const cols = args[0] !== undefined ? toInt(args[0], line, "Spalten") : kwargs.has("cols") ? toInt(kwargs.get("cols")!, line, "Spalten") : 6;
        const rows = args[1] !== undefined ? toInt(args[1], line, "Zeilen") : kwargs.has("rows") ? toInt(kwargs.get("rows")!, line, "Zeilen") : 5;
        return vm.createGridWorld(createDefaultGridDoc(cols, rows));
      },
      attrs: new Map([
        [
          "load",
          {
            kind: "builtin",
            name: "GridWorld.load",
            call: (args, _k, vm, line) => vm.createGridWorld(vm.readGridLevel(args[0], line)),
          },
        ],
      ]),
    };
    members.set("GridWorld", gridCtor);

    return { kind: "module", name: moduleName, members };
  }

  private createGridWorld(doc: GridWorldDocument): PyNativeVal {
    const cellsAndItems = doc.cells.reduce((sum, cell) => sum + 1 + (cell.items ?? 0), 0);
    this.reserveStageMemory(
      STAGE_OBJECT_BYTES + cellsAndItems * GRID_CELL_BYTES + textBytes(JSON.stringify(doc)),
      this.currentLine,
    );
    const engine = new GridWorldEngine(doc, {
      onBatch: (pkt) => this.recordStagePacket(pkt),
    });
    this.registerFlushHook(() => {
      engine.flush();
    });
    return this.wrapGridWorld(engine);
  }

  private readGridLevel(pathVal: PyValue | undefined, line: number): GridWorldDocument {
    if (pathVal?.kind !== "str") {
      throw new PyRuntimeError(
        'GridWorld.load() erwartet einen Dateinamen in Anführungszeichen, z. B. "level.grid.json".',
        line,
      );
    }
    const path = pathVal.value;
    if (!Object.hasOwn(this.files, path)) {
      const available = Object.keys(this.files);
      throw new PyRuntimeError(
        `Die Datei „${path}“ wurde nicht gefunden. ${
          available.length > 0
            ? `Vorhanden: ${available.slice(0, 8).join(", ")}.`
            : "Zu diesem Programm gehören keine weiteren Dateien."
        }`,
        line,
      );
    }
    try {
      return parseGridWorldV1(this.files[path]);
    } catch {
      throw new PyRuntimeError(
        `Die Datei „${path}“ enthält keine gültige Gitterwelt. Prüfe Größe, Felder und Startposition des Roboters.`,
        line,
      );
    }
  }

  private wrapTurtle(engine: TurtleEngine): PyNativeVal {
    const anchor = (line: number) => {
      engine.setSourceAnchor({ file: this.fileName, line });
    };
    const selfObj: PyNativeVal = {
      kind: "native",
      typeName: "Turtle",
      repr: () => `<Turtle x=${engine.x.toFixed(1)} y=${engine.y.toFixed(1)} heading=${engine.heading.toFixed(1)}>`,
      getAttr: (attr) => {
        // Properties
        if (attr === "x") return pyFloat(engine.x);
        if (attr === "y") return pyFloat(engine.y);
        if (attr === "heading") return pyFloat(engine.heading);
        if (attr === "is_pen_down") return pyBool(engine.isPenDown);

        // Methods
        const m = (name: string, fn: PyBuiltinHandler): PyValue => ({
          kind: "builtin",
          name: `Turtle.${name}`,
          call: fn,
        });

        switch (attr) {
          case "forward":
          case "fd":
            return m("forward", (args, _k, _vm, line) => {
              anchor(line);
              engine.forward(toNumber(args[0] ?? PY_NONE, line, "Strecke"));
              return selfObj;
            });
          case "backward":
          case "bk":
            return m("backward", (args, _k, _vm, line) => {
              anchor(line);
              engine.backward(toNumber(args[0] ?? PY_NONE, line, "Strecke"));
              return selfObj;
            });
          case "left":
          case "lt":
            return m("left", (args, _k, _vm, line) => {
              anchor(line);
              engine.left(toNumber(args[0] ?? PY_NONE, line, "Winkel"));
              return selfObj;
            });
          case "right":
          case "rt":
            return m("right", (args, _k, _vm, line) => {
              anchor(line);
              engine.right(toNumber(args[0] ?? PY_NONE, line, "Winkel"));
              return selfObj;
            });
          case "turn_to":
            return m("turn_to", (args, _k, _vm, line) => {
              anchor(line);
              engine.turnTo(toNumber(args[0] ?? PY_NONE, line, "Winkel"));
              return selfObj;
            });
          case "move_to":
            return m("move_to", (args, _k, _vm, line) => {
              anchor(line);
              engine.moveTo(
                toNumber(args[0] ?? PY_NONE, line, "x"),
                toNumber(args[1] ?? PY_NONE, line, "y"),
              );
              return selfObj;
            });
          case "jump_to":
            return m("jump_to", (args, _k, _vm, line) => {
              anchor(line);
              engine.jumpTo(
                toNumber(args[0] ?? PY_NONE, line, "x"),
                toNumber(args[1] ?? PY_NONE, line, "y"),
              );
              return selfObj;
            });
          case "home":
            return m("home", (_a, _k, _vm, line) => {
              anchor(line);
              engine.home();
              return selfObj;
            });
          case "pen_up":
            return m("pen_up", (_a, _k, _vm, line) => {
              anchor(line);
              engine.penUp();
              return selfObj;
            });
          case "pen_down":
            return m("pen_down", (_a, _k, _vm, line) => {
              anchor(line);
              engine.penDown();
              return selfObj;
            });
          case "set_color":
            return m("set_color", (args, _k, _vm, line) => {
              anchor(line);
              const c = args[0];
              if (c?.kind === "str") engine.setColor(c.value);
              else if (c && isNumeric(c)) engine.setColor(toNumber(c, line));
              else throw new PyRuntimeError("set_color() erwartet einen Farbnamen oder Hex-Wert.", line);
              return selfObj;
            });
          case "set_width":
            return m("set_width", (args, _k, _vm, line) => {
              anchor(line);
              engine.setWidth(toNumber(args[0] ?? PY_NONE, line, "Linienstärke"));
              return selfObj;
            });
          case "begin_fill":
            return m("begin_fill", (_a, _k, _vm, line) => {
              anchor(line);
              engine.beginFill();
              return selfObj;
            });
          case "end_fill":
            return m("end_fill", (_a, _k, _vm, line) => {
              anchor(line);
              engine.endFill();
              return selfObj;
            });
          case "fill":
            // `with t.fill("blue"):` draws and fills in that colour, then restores the pen colour.
            return m("fill", (args, kwargs, _vm, line) => {
              const unknown = [...kwargs.keys()].find((name) => name !== "color");
              if (unknown !== undefined) {
                throw new PyRuntimeError(
                  `fill() kennt das Argument '${unknown}' nicht. Erlaubt ist nur 'color'.`,
                  line,
                );
              }
              if (args.length + kwargs.size > 1) {
                throw new PyRuntimeError("fill() erwartet höchstens eine Farbe.", line);
              }
              const color = args[0] ?? kwargs.get("color");
              if (color !== undefined && color.kind !== "str") {
                throw new PyRuntimeError("fill() erwartet einen Farbnamen oder Hex-Wert.", line);
              }
              let previousColor = engine.penColor;
              return {
                kind: "native",
                typeName: TURTLE_FILL_CONTEXT,
                getAttr: (a) => {
                  if (a === "__enter__") {
                    return m("__enter__", (_a2, _k2, _vm2, l2) => {
                      anchor(l2);
                      previousColor = engine.penColor;
                      if (color !== undefined) engine.setColor(color.value);
                      engine.beginFill();
                      return selfObj;
                    });
                  }
                  if (a === "__exit__") {
                    return m("__exit__", (_a2, _k2, _vm2, l2) => {
                      anchor(l2);
                      engine.endFill();
                      if (color !== undefined) engine.setColor(previousColor);
                      return PY_NONE;
                    });
                  }
                  return undefined;
                },
              };
            });
          case "dot":
            return m("dot", (args, _k, _vm, line) => {
              anchor(line);
              engine.dot(args[0] !== undefined ? toNumber(args[0], line, "Radius") : 4);
              return selfObj;
            });
          case "arc":
            return m("arc", (args, _k, _vm, line) => {
              anchor(line);
              engine.arc(
                toNumber(args[0] ?? PY_NONE, line, "Radius"),
                toNumber(args[1] ?? PY_NONE, line, "Winkel"),
              );
              return selfObj;
            });
          case "circle":
            return m("circle", (args, _k, _vm, line) => {
              anchor(line);
              engine.circle(toNumber(args[0] ?? PY_NONE, line, "Radius"));
              return selfObj;
            });
          case "write":
            return m("write", (args, _k, _vm, line) => {
              anchor(line);
              const text = formatPyValue(args[0] ?? PY_NONE, line);
              pyStr(text, line);
              const sz = args[1] !== undefined ? toNumber(args[1], line, "Schriftgröße") : 16;
              this.reserveStageMemory(textBytes(text), line);
              engine.write(text, sz);
              return selfObj;
            });
          case "speed":
            return m("speed", (args, _k, _vm, line) => {
              engine.setSpeed(toNumber(args[0] ?? pyInt(5), line, "Tempo"));
              return selfObj;
            });
          case "instant":
            return m("instant", (args) => {
              engine.instant(args[0] !== undefined ? isTruthy(args[0]) : true);
              return selfObj;
            });
          case "get_x":
            return m("get_x", () => pyFloat(engine.x));
          case "get_y":
            return m("get_y", () => pyFloat(engine.y));
          case "get_heading":
            return m("get_heading", () => pyFloat(engine.heading));
          case "flush":
            return m("flush", () => {
              this.flushTurtles();
              return PY_NONE;
            });
          default:
            return undefined;
        }
      },
    };
    return selfObj;
  }

  private wrapPixelCanvas(engine: PixelCanvasEngine): PyNativeVal {
    const parseCoords = (index: PyValue, line: number): readonly [number, number] => {
      if ((index.kind === "tuple" || index.kind === "list") && index.items.length === 2) {
        return [toInt(index.items[0]!, line, "x"), toInt(index.items[1]!, line, "y")];
      }
      throw new PyRuntimeError("PixelCanvas-Index muss ein Koordinatenpaar (x, y) sein.", line);
    };

    const parseRgba = (val: PyValue, line: number): readonly [number, number, number, number] => {
      if ((val.kind === "tuple" || val.kind === "list") && (val.items.length === 3 || val.items.length === 4)) {
        const r = toNumber(val.items[0]!, line, "r");
        const g = toNumber(val.items[1]!, line, "g");
        const b = toNumber(val.items[2]!, line, "b");
        const a = val.items.length === 4 ? toNumber(val.items[3]!, line, "a") : 255;
        return [r, g, b, a];
      }
      throw new PyRuntimeError("Farbwert muss ein Tupel (r, g, b) oder (r, g, b, a) sein.", line);
    };

    const m = (name: string, fn: PyBuiltinHandler): PyValue => ({
      kind: "builtin",
      name: `PixelCanvas.${name}`,
      call: fn,
    });

    return {
      kind: "native",
      typeName: "PixelCanvas",
      repr: () => `<PixelCanvas ${engine.width}x${engine.height}>`,
      getItem: (index, _vm, line) => {
        const [x, y] = parseCoords(index, line);
        const px = engine.getPixel(x, y);
        return { kind: "tuple", items: [pyInt(px.r), pyInt(px.g), pyInt(px.b), pyInt(px.a)] };
      },
      setItem: (index, val, _vm, line) => {
        const [x, y] = parseCoords(index, line);
        const [r, g, b, a] = parseRgba(val, line);
        engine.setPixel(x, y, r, g, b, a);
      },
      getAttr: (attr) => {
        if (attr === "width") return pyInt(engine.width);
        if (attr === "height") return pyInt(engine.height);
        switch (attr) {
          case "fill":
            return m("fill", (args, _k, _vm, line) => {
              engine.fill(
                toNumber(args[0] ?? pyInt(0), line, "r"),
                toNumber(args[1] ?? pyInt(0), line, "g"),
                toNumber(args[2] ?? pyInt(0), line, "b"),
                args[3] !== undefined ? toNumber(args[3], line, "a") : 255,
              );
              return PY_NONE;
            });
          case "fill_rect":
            return m("fill_rect", (args, _k, _vm, line) => {
              engine.fillRect(
                toNumber(args[0] ?? PY_NONE, line, "x"),
                toNumber(args[1] ?? PY_NONE, line, "y"),
                toNumber(args[2] ?? PY_NONE, line, "w"),
                toNumber(args[3] ?? PY_NONE, line, "h"),
                toNumber(args[4] ?? PY_NONE, line, "r"),
                toNumber(args[5] ?? PY_NONE, line, "g"),
                toNumber(args[6] ?? PY_NONE, line, "b"),
                args[7] !== undefined ? toNumber(args[7], line, "a") : 255,
              );
              return PY_NONE;
            });
          case "draw_line":
            return m("draw_line", (args, _k, _vm, line) => {
              engine.drawLine(
                toNumber(args[0] ?? PY_NONE, line, "x0"),
                toNumber(args[1] ?? PY_NONE, line, "y0"),
                toNumber(args[2] ?? PY_NONE, line, "x1"),
                toNumber(args[3] ?? PY_NONE, line, "y1"),
                toNumber(args[4] ?? PY_NONE, line, "r"),
                toNumber(args[5] ?? PY_NONE, line, "g"),
                toNumber(args[6] ?? PY_NONE, line, "b"),
                args[7] !== undefined ? toNumber(args[7], line, "a") : 255,
              );
              return PY_NONE;
            });
          case "get_pixel":
            return m("get_pixel", (args, _k, _vm, line) => {
              const px = engine.getPixel(
                toInt(args[0] ?? PY_NONE, line, "x"),
                toInt(args[1] ?? PY_NONE, line, "y"),
              );
              return { kind: "tuple", items: [pyInt(px.r), pyInt(px.g), pyInt(px.b), pyInt(px.a)] };
            });
          case "set_pixel":
            return m("set_pixel", (args, _k, _vm, line) => {
              engine.setPixel(
                toInt(args[0] ?? PY_NONE, line, "x"),
                toInt(args[1] ?? PY_NONE, line, "y"),
                toNumber(args[2] ?? PY_NONE, line, "r"),
                toNumber(args[3] ?? PY_NONE, line, "g"),
                toNumber(args[4] ?? PY_NONE, line, "b"),
                args[5] !== undefined ? toNumber(args[5], line, "a") : 255,
              );
              return PY_NONE;
            });
          case "flush":
            return m("flush", () => {
              this.flushPixels(engine);
              return PY_NONE;
            });
          default:
            return undefined;
        }
      },
    };
  }

  private wrapPlot(engine: PlotEngine): PyNativeVal {
    let seriesCount = 0;
    /** The stage shows only so many series; this also limits the size of a picture. */
    const reserveSeries = (points: number, label: PyValue | undefined, line: number): void => {
      if (++seriesCount > MAX_PLOT_SERIES) {
        throw new PyRuntimeLimitError(
          "stage_limit",
          `Ein Diagramm kann höchstens ${MAX_PLOT_SERIES} Datenreihen zeigen. Vielleicht enthält das Programm eine Endlosschleife.`,
          line,
        );
      }
      const text = plotText(label, line);
      this.reserveStageMemory(RECORD_BYTES + points * PLOT_POINT_BYTES + textBytes(text), line);
    };
    const drawSvg = (line: number): string => {
      const svg = engine.toSvg();
      this.reserveStageMemory(textBytes(svg), line);
      return svg;
    };
    const toNumberArray = (val: PyValue, line: number): number[] =>
      materializeIterable(val, line).map((item) => toNumber(item, line, "Datenwert"));

    const m = (name: string, fn: PyBuiltinHandler): PyValue => ({
      kind: "builtin",
      name: `Plot.${name}`,
      call: fn,
    });

    const selfObj: PyNativeVal = {
      kind: "native",
      typeName: "Plot",
      repr: () => `<Plot '${engine.title}'>`,
      getAttr: (attr) => {
        switch (attr) {
          case "line":
            return m("line", (args, kwargs, _vm, line) => {
              const xs = toNumberArray(args[0] ?? PY_NONE, line);
              const ys = toNumberArray(args[1] ?? PY_NONE, line);
              const labelVal = kwargs.get("label") ?? args[2];
              const colorVal = kwargs.get("color") ?? args[3];
              reserveSeries(Math.max(xs.length, ys.length), labelVal, line);
              engine.line(xs, ys, {
                ...(labelVal !== undefined && labelVal.kind === "str" ? { label: labelVal.value } : {}),
                ...(colorVal !== undefined && colorVal.kind === "str" ? { color: colorVal.value } : {}),
              });
              return selfObj;
            });
          case "scatter":
            return m("scatter", (args, kwargs, _vm, line) => {
              const xs = toNumberArray(args[0] ?? PY_NONE, line);
              const ys = toNumberArray(args[1] ?? PY_NONE, line);
              const labelVal = kwargs.get("label") ?? args[2];
              const colorVal = kwargs.get("color") ?? args[3];
              reserveSeries(Math.max(xs.length, ys.length), labelVal, line);
              engine.scatter(xs, ys, {
                ...(labelVal !== undefined && labelVal.kind === "str" ? { label: labelVal.value } : {}),
                ...(colorVal !== undefined && colorVal.kind === "str" ? { color: colorVal.value } : {}),
              });
              return selfObj;
            });
          case "bar":
            return m("bar", (args, kwargs, _vm, line) => {
              const xs = toNumberArray(args[0] ?? PY_NONE, line);
              const ys = toNumberArray(args[1] ?? PY_NONE, line);
              const labelVal = kwargs.get("label") ?? args[2];
              const colorVal = kwargs.get("color") ?? args[3];
              reserveSeries(Math.max(xs.length, ys.length), labelVal, line);
              engine.bar(xs, ys, {
                ...(labelVal !== undefined && labelVal.kind === "str" ? { label: labelVal.value } : {}),
                ...(colorVal !== undefined && colorVal.kind === "str" ? { color: colorVal.value } : {}),
              });
              return selfObj;
            });
          case "function":
            return m("function", (args, kwargs, vm, line) => {
              const fnVal = args[0] ?? PY_NONE;
              const xMin = toNumber(args[1] ?? PY_NONE, line, "x_min");
              const xMax = toNumber(args[2] ?? PY_NONE, line, "x_max");
              const samplesVal = kwargs.get("samples") ?? (args[3] !== undefined && isNumeric(args[3]) ? args[3] : undefined);
              const labelVal =
                kwargs.get("label") ??
                (args[3]?.kind === "str" ? args[3] : args[4]?.kind === "str" ? args[4] : undefined);
              const colorVal =
                kwargs.get("color") ??
                (args[4]?.kind === "str" && args[3]?.kind === "str" ? args[4] : args[5]?.kind === "str" ? args[5] : undefined);
              const samples =
                samplesVal !== undefined ? Math.max(2, Math.min(512, toInt(samplesVal, line, "samples"))) : 120;

              reserveSeries(samples, labelVal, line);
              // An ordinary error leaves a gap in the curve; everything else ends the program.
              const fatal: unknown[] = [];
              engine.plotFunction(
                (x) => {
                  if (fatal.length > 0) return Number.NaN;
                  try {
                    const res = vm.callValue(fnVal, [pyFloat(x)], new Map(), line);
                    return toNumber(res, line);
                  } catch (err) {
                    if (err instanceof PyRuntimeLimitError || !(err instanceof PyRuntimeError)) {
                      fatal.push(err);
                    }
                    return Number.NaN;
                  }
                },
                xMin,
                xMax,
                {
                  samples,
                  ...(labelVal !== undefined && labelVal.kind === "str" ? { label: labelVal.value } : {}),
                  ...(colorVal !== undefined && colorVal.kind === "str" ? { color: colorVal.value } : {}),
                },
              );
              if (fatal.length > 0) throw fatal[0];
              return selfObj;
            });
          case "show":
            return m("show", (_a, _k, vm, line) => {
              engine.commit();
              const svg = drawSvg(line);
              vm.plotSvg = svg;
              return { kind: "str", value: svg };
            });
          case "to_svg":
            return m("to_svg", (_a, _k, _vm, line) => ({ kind: "str", value: drawSvg(line) }));
          default:
            return undefined;
        }
      },
    };
    return selfObj;
  }

  private wrapGridWorld(engine: GridWorldEngine): PyNativeVal {
    const m = (name: string, fn: PyBuiltinHandler): PyValue => ({
      kind: "builtin",
      name: `GridWorld.${name}`,
      call: fn,
    });

    return {
      kind: "native",
      typeName: "GridWorld",
      repr: () => `<GridWorld ${engine.cols}x${engine.rows}>`,
      getAttr: (attr) => {
        if (attr === "cols") return pyInt(engine.cols);
        if (attr === "rows") return pyInt(engine.rows);
        switch (attr) {
          case "robot":
            return m("robot", (args, _k, _vm, line) => {
              const id = args[0]?.kind === "str" ? args[0].value : undefined;
              let bot: GridRobot;
              try {
                bot = engine.robot(id);
              } catch {
                throw new PyRuntimeError(
                  id === undefined
                    ? "In dieser Gitterwelt steht kein Roboter."
                    : `In dieser Gitterwelt gibt es keinen Roboter „${id}“.`,
                  line,
                );
              }
              return this.wrapGridRobot(bot, engine);
            });
          case "set_tile":
            return m("set_tile", (args, _k, _vm, line) => {
              const x = toInt(args[0] ?? PY_NONE, line, "x");
              const y = toInt(args[1] ?? PY_NONE, line, "y");
              const tile = (args[2]?.kind === "str" ? args[2].value : "floor") as GridTileName;
              this.reserveStageMemory(textBytes(tile), line);
              engine.setTile(x, y, tile);
              return PY_NONE;
            });
          case "set_heat":
            return m("set_heat", (args, _k, _vm, line) => {
              engine.setHeat(
                toInt(args[0] ?? PY_NONE, line, "x"),
                toInt(args[1] ?? PY_NONE, line, "y"),
                args[2]?.kind === "none" ? null : toNumber(args[2] ?? pyFloat(0), line, "heat"),
              );
              return PY_NONE;
            });
          case "set_label":
            return m("set_label", (args, _k, _vm, line) => {
              const x = toInt(args[0] ?? PY_NONE, line, "x");
              const y = toInt(args[1] ?? PY_NONE, line, "y");
              const label = args[2]?.kind === "none" ? null : formatPyValue(args[2] ?? PY_NONE, line);
              if (label !== null) pyStr(label, line);
              this.reserveStageMemory(textBytes(label ?? undefined), line);
              engine.setLabel(x, y, label);
              return PY_NONE;
            });
          case "flush":
            return m("flush", () => {
              engine.flush();
              return PY_NONE;
            });
          default:
            return undefined;
        }
      },
    };
  }

  private wrapGridRobot(bot: GridRobot, engine: GridWorldEngine): PyNativeVal {
    const m = (name: string, fn: PyBuiltinHandler): PyValue => ({
      kind: "builtin",
      name: `GridRobot.${name}`,
      call: (args, kwargs, vm, line) => {
        engine.setSourceAnchor({ file: this.fileName, line });
        return fn(args, kwargs, vm, line);
      },
    });
    return {
      kind: "native",
      typeName: "GridRobot",
      repr: () => `<GridRobot (${bot.x}, ${bot.y}) ${bot.dir}>`,
      getAttr: (attr) => {
        if (attr === "x") return pyInt(bot.x);
        if (attr === "y") return pyInt(bot.y);
        if (attr === "dir") return { kind: "str", value: bot.dir };
        switch (attr) {
          case "move":
            return m("move", () => pyBool(bot.move()));
          case "turn_left":
            return m("turn_left", () => {
              bot.turnLeft();
              return PY_NONE;
            });
          case "turn_right":
            return m("turn_right", () => {
              bot.turnRight();
              return PY_NONE;
            });
          case "pick_up":
            return m("pick_up", () => pyBool(bot.pickUp()));
          case "put_down":
            return m("put_down", () => pyBool(bot.putDown()));
          case "mark":
            return m("mark", () => {
              bot.mark();
              return PY_NONE;
            });
          case "unmark":
            return m("unmark", () => {
              bot.unmark();
              return PY_NONE;
            });
          case "is_front_clear":
            return m("is_front_clear", () => pyBool(bot.isFrontClear()));
          case "is_left_clear":
            return m("is_left_clear", () => pyBool(bot.isLeftClear()));
          case "is_right_clear":
            return m("is_right_clear", () => pyBool(bot.isRightClear()));
          case "is_on_item":
            return m("is_on_item", () => pyBool(bot.isOnItem()));
          case "is_on_goal":
            return m("is_on_goal", () => pyBool(bot.isOnGoal()));
          case "is_marked":
            return m("is_marked", () => pyBool(bot.isMarked()));
          default:
            return undefined;
        }
      },
    };
  }
}

function describeFailure(
  err: unknown,
  currentLine: number,
): { readonly exitStatus: PythonExitStatus; readonly line: number; readonly messageDe: string } {
  if (err instanceof PyRuntimeError) {
    return {
      exitStatus: err instanceof PyRuntimeLimitError ? err.limitKind : "runtime_error",
      line: err.line,
      messageDe: err.messageDe,
    };
  }
  if (err instanceof StageCommandLimitError) {
    return { exitStatus: "stage_limit", line: currentLine, messageDe: err.message };
  }
  if (isStackOverflow(err)) {
    return { exitStatus: "call_depth_exceeded", line: currentLine, messageDe: TOO_DEEP_MESSAGE };
  }
  return {
    exitStatus: "runtime_error",
    line: currentLine,
    messageDe: err instanceof Error ? err.message : "Unbekannter Laufzeitfehler.",
  };
}

export function runPython(source: string, options: PythonRunOptions = {}): PythonRunResult {
  const vm = new PythonVm(options);

  let program;
  try {
    program = parsePython(source);
  } catch (err) {
    if (err instanceof PythonSyntaxError) {
      return {
        exitStatus: "syntax_error",
        stdout: "",
        diagnostics: [{ severity: "error", line: err.line, col: err.col, messageDe: err.messageDe }],
        stepsExecuted: 0,
        trace: [],
        stagePackets: [],
        plotSvg: null,
        finalLocals: {},
      };
    }
    return {
      exitStatus: "syntax_error",
      stdout: "",
      diagnostics: [
        {
          severity: "error",
          line: 1,
          col: 1,
          messageDe: err instanceof Error ? err.message : "Unbekannter Syntaxfehler.",
        },
      ],
      stepsExecuted: 0,
      trace: [],
      stagePackets: [],
      plotSvg: null,
      finalLocals: {},
    };
  }

  let failure: unknown;
  try {
    vm.executeProgram(program.body);
  } catch (err) {
    failure = err;
  }
  try {
    vm.flushAllStages();
  } catch (err) {
    failure ??= err;
  }

  const outcome = {
    stdout: vm.stdout,
    stepsExecuted: vm.stepsExecuted,
    trace: vm.trace,
    stagePackets: vm.stagePackets,
    plotSvg: vm.plotSvg,
    finalLocals: vm.snapshotEnv(vm.globalEnv),
  };
  if (failure === undefined) {
    return { ...outcome, exitStatus: "ok", diagnostics: [] };
  }
  if (failure instanceof PyAwaitingInputSignal) {
    return {
      ...outcome,
      exitStatus: "ok",
      terminatedReason: "awaiting_input",
      inputPrompt: failure.prompt,
      diagnostics: [],
    };
  }
  const { exitStatus, line, messageDe } = describeFailure(failure, vm.currentLine);
  return {
    ...outcome,
    exitStatus,
    diagnostics: [{ severity: "error", line, col: 1, messageDe }],
  };
}

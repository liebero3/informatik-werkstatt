/**
 * Leaf host functions behind the text methods of `String`, `Character` and `Math.random`
 * (`@oide/java-engine/compiler`). Like all host functions they never re-enter bytecode.
 */

import {
  ArrayElementCode,
  HeapRecordKind,
  NULL_OBJ_ID,
  VmTrapKind,
  type HostCallContext,
  type HostCallReturn,
  type HostFunction,
  type ObjId,
} from "../vm/index.js";
import {
  compareJavaStringsIgnoreCase,
  getJavaNumericValue,
  isJavaBlank,
  isJavaDigit,
  isJavaLetter,
  isJavaLowerCase,
  isJavaUpperCase,
  isJavaWhitespace,
  toJavaLowerCase,
  toJavaUpperCase,
} from "./java-chars.js";
import { withQualifiedNames } from "../semantics/java-throwables.js";
import { formatJavaString, JavaFormatError, type JavaFormatArg } from "./java-format.js";
import { readWrapped } from "./host-wrappers.js";
import {
  compileJavaRegex,
  JavaRegexError,
  splitJavaString,
  type JavaRegex,
} from "./java-regex.js";
import { runtimeClassNameOf, type RuntimeClassNames } from "./qualified-names.js";

/** Longest text a single call may build; the heap quota does not count characters. */
export const MAX_TEXT_LENGTH = 1 << 24;

/** Same default as `StagePrng` in `@oide/stage`, so all languages draw the same numbers. */
export const DEFAULT_RANDOM_SEED = 0x5eed1234;

/**
 * Static types of the values passed to `String.format`, one letter per value.
 * `ref` values occupy two argument slots: the reference and its `toString()` text.
 */
export const FormatArgTag = {
  byte: "b",
  short: "s",
  int: "i",
  long: "j",
  double: "d",
  char: "c",
  boolean: "z",
  ref: "r",
  /** The only value is an array whose elements are the actual values. */
  array: "a",
} as const;

const INTEGER_BY_TAG = { b: "byte", s: "short", i: "int" } as const;

/** Marks that `String.join` receives one array instead of single texts. */
export const JOIN_ARRAY_COUNT = -1;

export interface TextHostDependencies {
  readonly classNamesById: readonly string[];
  readonly runtimeNames: RuntimeClassNames;
  readonly randomSeed: number;
  allocString(ctx: HostCallContext, text: string): HostCallReturn;
  readString(objId: ObjId, heap: HostCallContext["heap"]): string | null;
  toDisplayString(objId: ObjId, heap: HostCallContext["heap"]): string;
  formatDouble(value: number): string;
}

export type TextHostFunctionName =
  | "indexOfChar"
  | "lastIndexOf"
  | "lastIndexOfChar"
  | "replaceChar"
  | "equalsIgnoreCase"
  | "compareToIgnoreCase"
  | "repeat"
  | "isBlank"
  | "toCharArray"
  | "fromCharArray"
  | "split"
  | "join"
  | "format"
  | "charIsDigit"
  | "charIsLetter"
  | "charIsLetterOrDigit"
  | "charIsUpperCase"
  | "charIsLowerCase"
  | "charIsWhitespace"
  | "charToString"
  | "charToUpperCase"
  | "charToLowerCase"
  | "charGetNumericValue"
  | "mathRandom";

/** Text functions of Java never fail like this: the workshop cannot or does not want to do it. */
function isWorkshopLimit(trapKind: string): boolean {
  return trapKind === VmTrapKind.UnsupportedOperationException;
}

/** Signals a Java exception from inside a host function. */
class HostTrap extends Error {
  readonly result: HostCallReturn;

  /** `java`: what `getMessage()` gives in Java, if that is not `message`. */
  constructor(trapKind: (typeof VmTrapKind)[keyof typeof VmTrapKind], message: string, java?: string) {
    super(message);
    this.result = {
      kind: "trap",
      trapKind,
      message,
      ...(java !== undefined ? { javaMessage: java } : {}),
      isFinal: isWorkshopLimit(trapKind),
    };
  }
}

/** What `getMessage()` gives if `null` is passed to one of these methods. */
const NULL_ARGUMENT_MESSAGES: Readonly<Record<string, string>> = {
  "Double.parseDouble": 'Cannot invoke "String.length()" because "in" is null',
  "String.compareTo": 'Cannot read field "value" because "anotherString" is null',
  "String.compareToIgnoreCase": 'Cannot read field "value" because "s2" is null',
  "String.concat": 'Cannot invoke "String.isEmpty()" because "str" is null',
  "String.contains": 'Cannot invoke "java.lang.CharSequence.toString()" because "s" is null',
  "String.endsWith": 'Cannot invoke "String.length()" because "suffix" is null',
  "String.format": 'Cannot invoke "String.length()" because "s" is null',
  "String.indexOf": 'Cannot invoke "String.coder()" because "str" is null',
  "String.lastIndexOf": 'Cannot read field "value" because "tgtStr" is null',
  "String.split": 'Cannot invoke "String.length()" because "regex" is null',
  "String.startsWith": 'Cannot invoke "String.length()" because "prefix" is null',
};

function nullTrap(method: string, javaMessage = NULL_ARGUMENT_MESSAGES[method]): HostTrap {
  return new HostTrap(VmTrapKind.NullPointerException, `NullPointerException in ${method}`, javaMessage);
}

/** Result of a method that got `null` where it needs an object. */
export function nullArgument(method: string, javaMessage?: string): HostCallReturn {
  return nullTrap(method, javaMessage).result;
}

function outOfMemory(what: string): HostTrap {
  return new HostTrap(VmTrapKind.OutOfMemoryError, `${what} ist zu groß für den Speicher.`);
}

/** Text of one character for a search, or `null` when no such character exists. */
function charToText(cp: number): string | null {
  return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : null;
}

/** Draw number `index` of the Mulberry32 sequence, identical to `StagePrng.nextFloat()`. */
function mulberry32(seed: number, index: number): number {
  const state = ((seed >>> 0 || 1) + Math.imul(index + 1, 0x6d2b79f5)) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
}

export function createTextHostFunctions(
  deps: TextHostDependencies,
): Readonly<Record<TextHostFunctionName, HostFunction>> {
  let lastPattern: { readonly source: string; readonly regex: JavaRegex } | null = null;

  function readText(ctx: HostCallContext, index: number, method: string): string {
    const text = deps.readString(ctx.readRefArg(index), ctx.heap);
    if (text === null) {
      throw nullTrap(method);
    }
    return text;
  }

  /** Turns thrown Java exceptions into a trap of the running program. */
  function guarded(fn: (ctx: HostCallContext) => HostCallReturn): HostFunction {
    return (ctx) => {
      try {
        return fn(ctx);
      } catch (err: unknown) {
        if (err instanceof HostTrap) return err.result;
        if (err instanceof JavaRegexError || err instanceof JavaFormatError) {
          return new HostTrap(VmTrapKind[err.kind], err.message, "javaMessage" in err ? err.javaMessage : undefined).result;
        }
        throw err;
      }
    };
  }

  const bool = (value: boolean): HostCallReturn => ({ kind: "int", value: value ? 1 : 0 });

  const charTest = (test: (cp: number) => boolean): HostFunction => {
    return (ctx) => bool(test(ctx.readIntArg(0)));
  };
  const charMap = (map: (cp: number) => number): HostFunction => {
    return (ctx) => ({ kind: "int", value: map(ctx.readIntArg(0)) });
  };

  function readRefArray(ctx: HostCallContext, objId: ObjId, method: string): Int32Array {
    const rec = objId === NULL_OBJ_ID ? null : ctx.heap.get(objId);
    if (rec === null || rec.kind !== HeapRecordKind.REF_ARRAY) {
      throw nullTrap(method);
    }
    return rec.data;
  }

  function split(ctx: HostCallContext): HostCallReturn {
    const text = readText(ctx, 0, "String.split");
    const pattern = readText(ctx, 1, "String.split");
    const limit = ctx.argc > 2 ? ctx.readIntArg(2) : 0;
    if (lastPattern?.source !== pattern) {
      lastPattern = { source: pattern, regex: compileJavaRegex(pattern) };
    }
    // A single search can take long: let the caller look at the clock afterwards.
    ctx.vm.requestYield();
    const parts = splitJavaString(text, pattern, lastPattern.regex, limit);
    const array = ctx.heap.allocRefArray(parts.length, ArrayElementCode.STRING);
    if (array === null) throw outOfMemory("Das Ergebnis von split");
    for (let i = 0; i < parts.length; i++) {
      const part = deps.allocString(ctx, parts[i]!);
      if (part.kind !== "ref") return part;
      array.data[i] = part.value;
    }
    return { kind: "ref", value: array.objId };
  }

  function join(ctx: HostCallContext): HostCallReturn {
    const delimiter = readText(ctx, 0, "String.join");
    const count = ctx.readIntArg(1);
    const refs =
      count === JOIN_ARRAY_COUNT
        ? readRefArray(ctx, ctx.readRefArg(2), "String.join")
        : Array.from({ length: count }, (_, i) => ctx.readRefArg(2 + i));
    let length = 0;
    const parts = Array.from(refs, (ref) => {
      const part = deps.readString(ref, ctx.heap) ?? "null";
      length += part.length + delimiter.length;
      if (length > MAX_TEXT_LENGTH) throw outOfMemory("Der verbundene Text");
      return part;
    });
    return deps.allocString(ctx, parts.join(delimiter));
  }

  function describeRef(ctx: HostCallContext, objId: ObjId, text: string): JavaFormatArg {
    const rec = objId === NULL_OBJ_ID ? null : ctx.heap.get(objId);
    if (rec === null) return { type: "null" };
    const javaClassName = runtimeClassNameOf(rec, deps.runtimeNames);
    if (rec.kind !== HeapRecordKind.OBJECT) return { type: "object", className: "Array", javaClassName, text };
    const wrapped = readWrapped(rec);
    if (wrapped !== null) return wrapped.type === "double" ? { ...wrapped, text } : wrapped;
    const className = withQualifiedNames(deps.classNamesById[rec.classId] ?? "Object");
    return { type: "object", className, javaClassName, text };
  }

  /** `null` when the program passes `null` instead of an array with the values. */
  function readFormatArgs(ctx: HostCallContext, tags: string): JavaFormatArg[] | null {
    const args: JavaFormatArg[] = [];
    let slot = 2;
    for (const tag of tags) {
      switch (tag) {
        case FormatArgTag.byte:
        case FormatArgTag.short:
        case FormatArgTag.int:
          args.push({ type: INTEGER_BY_TAG[tag], value: ctx.readIntArg(slot) });
          break;
        case FormatArgTag.long:
          args.push({ type: "long", value: ctx.readLongArg(slot) });
          break;
        case FormatArgTag.double: {
          const value = ctx.readDoubleArg(slot);
          args.push({ type: "double", value, text: deps.formatDouble(value) });
          break;
        }
        case FormatArgTag.char:
          args.push({ type: "char", value: ctx.readIntArg(slot) & 0xffff });
          break;
        case FormatArgTag.boolean:
          args.push({ type: "boolean", value: ctx.readIntArg(slot) !== 0 });
          break;
        case FormatArgTag.array: {
          if (ctx.readRefArg(slot) === NULL_OBJ_ID) return null;
          for (const ref of readRefArray(ctx, ctx.readRefArg(slot), "String.format")) {
            const arg = describeRef(ctx, ref, deps.toDisplayString(ref, ctx.heap));
            // Only bytecode can call a `toString()` written in Java.
            if (arg.type === "object" && arg.className !== "String") {
              throw new HostTrap(
                VmTrapKind.UnsupportedOperationException,
                `Die Werkstatt unterstützt beim Formatieren kein Array mit Objekten der Klasse ${arg.className}. Übergib die Werte einzeln.`,
              );
            }
            args.push(arg);
          }
          break;
        }
        default: {
          const text = deps.readString(ctx.readRefArg(slot + 1), ctx.heap) ?? "null";
          args.push(describeRef(ctx, ctx.readRefArg(slot), text));
          slot += 1;
        }
      }
      slot += 1;
    }
    return args;
  }

  return {
    indexOfChar: guarded((ctx) => {
      const text = readText(ctx, 0, "String.indexOf");
      const char = charToText(ctx.readIntArg(1));
      const from = ctx.argc > 2 ? Math.max(0, ctx.readIntArg(2)) : 0;
      return { kind: "int", value: char === null ? -1 : text.indexOf(char, from) };
    }),
    lastIndexOf: guarded((ctx) => {
      const text = readText(ctx, 0, "String.lastIndexOf");
      const part = readText(ctx, 1, "String.lastIndexOf");
      const from = ctx.argc > 2 ? ctx.readIntArg(2) : text.length;
      return { kind: "int", value: from < 0 ? -1 : text.lastIndexOf(part, from) };
    }),
    lastIndexOfChar: guarded((ctx) => {
      const text = readText(ctx, 0, "String.lastIndexOf");
      const char = charToText(ctx.readIntArg(1));
      const from = ctx.argc > 2 ? ctx.readIntArg(2) : text.length;
      return {
        kind: "int",
        value: char === null || from < 0 ? -1 : text.lastIndexOf(char, from),
      };
    }),
    replaceChar: guarded((ctx) => {
      const text = readText(ctx, 0, "String.replace");
      const from = String.fromCharCode(ctx.readIntArg(1));
      const to = String.fromCharCode(ctx.readIntArg(2));
      return deps.allocString(ctx, text.split(from).join(to));
    }),
    equalsIgnoreCase: guarded((ctx) => {
      const text = readText(ctx, 0, "String.equalsIgnoreCase");
      const other = deps.readString(ctx.readRefArg(1), ctx.heap);
      return bool(
        other !== null &&
          other.length === text.length &&
          compareJavaStringsIgnoreCase(text, other) === 0,
      );
    }),
    compareToIgnoreCase: guarded((ctx) => {
      const text = readText(ctx, 0, "String.compareToIgnoreCase");
      const other = readText(ctx, 1, "String.compareToIgnoreCase");
      return { kind: "int", value: compareJavaStringsIgnoreCase(text, other) };
    }),
    repeat: guarded((ctx) => {
      const text = readText(ctx, 0, "String.repeat");
      const count = ctx.readIntArg(1);
      if (count < 0) {
        throw new HostTrap(
          VmTrapKind.IllegalArgumentException,
          `Die Anzahl bei repeat darf nicht negativ sein: ${count}`,
          `count is negative: ${count}`,
        );
      }
      if (text.length * count > MAX_TEXT_LENGTH) throw outOfMemory("Der wiederholte Text");
      return deps.allocString(ctx, text.repeat(count));
    }),
    isBlank: guarded((ctx) => bool(isJavaBlank(readText(ctx, 0, "String.isBlank")))),
    toCharArray: guarded((ctx) => {
      const text = readText(ctx, 0, "String.toCharArray");
      const array = ctx.heap.allocIntArray(text.length, ArrayElementCode.CHAR);
      if (array === null) throw outOfMemory("Das Zeichen-Array");
      for (let i = 0; i < text.length; i++) array.data[i] = text.charCodeAt(i);
      return { kind: "ref", value: array.objId };
    }),
    fromCharArray: guarded((ctx) => {
      const objId = ctx.readRefArg(0);
      const rec = objId === NULL_OBJ_ID ? null : ctx.heap.get(objId);
      if (rec === null || rec.kind !== HeapRecordKind.INT_ARRAY) {
        throw new HostTrap(
          VmTrapKind.NullPointerException,
          "NullPointerException: Das Zeichen-Array ist null",
          'Cannot read the array length because "value" is null',
        );
      }
      let text = "";
      for (let i = 0; i < rec.data.length; i += 4096) {
        text += String.fromCharCode(...rec.data.subarray(i, i + 4096));
      }
      return deps.allocString(ctx, text);
    }),
    split: guarded(split),
    join: guarded(join),
    format: guarded((ctx) => {
      const format = readText(ctx, 0, "String.format");
      const args = readFormatArgs(ctx, readText(ctx, 1, "String.format"));
      return deps.allocString(ctx, formatJavaString(format, args, MAX_TEXT_LENGTH));
    }),
    charIsDigit: charTest(isJavaDigit),
    charIsLetter: charTest(isJavaLetter),
    charIsLetterOrDigit: charTest((cp) => isJavaLetter(cp) || isJavaDigit(cp)),
    charIsUpperCase: charTest(isJavaUpperCase),
    charIsLowerCase: charTest(isJavaLowerCase),
    charIsWhitespace: charTest(isJavaWhitespace),
    charToString: guarded((ctx) => {
      const codePoint = ctx.readIntArg(0);
      if (codePoint < 0 || codePoint > 0x10ffff) {
        throw new HostTrap(
          VmTrapKind.IllegalArgumentException,
          `Zu der Zahl ${codePoint} gibt es kein Unicode-Zeichen.`,
          `Not a valid Unicode code point: 0x${(codePoint >>> 0).toString(16).toUpperCase()}`,
        );
      }
      return deps.allocString(ctx, String.fromCodePoint(codePoint));
    }),
    charToUpperCase: charMap(toJavaUpperCase),
    charToLowerCase: charMap(toJavaLowerCase),
    charGetNumericValue: charMap(getJavaNumericValue),
    // The number of draws lives in the Java heap, so stepping back also rewinds the numbers.
    mathRandom: (ctx) => ({ kind: "double", value: mulberry32(deps.randomSeed, ctx.readIntArg(0)) }),
  };
}

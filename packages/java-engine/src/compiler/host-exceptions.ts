/**
 * Host side of the exception classes in `../semantics/java-throwables.ts`: creates exception
 * objects for runtime errors and remembers where each exception was created.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types, zero `node:*` imports.
 */

import type { CompiledProgram } from "../bytecode/isa.js";
import { lookupSourceLocation, type ProgramLineTable } from "../bytecode/line-table.js";
import { displayThrowableName } from "../semantics/java-throwables.js";
import {
  ArrayElementCode,
  buildClassLayouts,
  HeapRecordKind,
  NULL_OBJ_ID,
  VmTrapKind,
  type HeapObjectRecord,
  type HostCallContext,
  type HostCallReturn,
  type HostFunction,
  type ObjId,
  type RegisterVm,
  type VmCodePosition,
  type VmExceptionSupport,
  type VmTrap,
} from "../vm/index.js";
import { INT_ARRAY_CODES } from "./host-wrappers.js";
import type { NullCheck } from "./null-messages.js";
import { ARRAY_LETTERS } from "./qualified-names.js";

/** Letters in the class names of the arrays that the VM stores like an `int[]`, by their element code. */
const INT_ARRAY_LETTERS: readonly string[] = Object.entries(INT_ARRAY_CODES).reduce<string[]>((letters, [name, code]) => {
  letters[code] = ARRAY_LETTERS[name as keyof typeof INT_ARRAY_CODES];
  return letters;
}, []);

/** What the compiler knows about the exceptions of a program. */
export interface ExceptionTable {
  /** Class ids of the Java library classes by their simple name. */
  readonly libraryClassIds: ReadonlyMap<string, number>;
  /** Names of all classes as `toString()` shows them, e.g. `java.io.IOException` or `Main$MyError`. */
  readonly qualifiedNames: readonly string[];
  /** Class names of the arrays of objects by their element code, from `ArrayElementCode.FIRST_OTHER` on. */
  readonly arrayClassNames: readonly string[];
  /** Messages for `null` by function id. */
  readonly nullChecks: Readonly<Record<number, readonly NullCheck[]>>;
  /** Names of the functions as in a stack trace, e.g. `Main.<init>`; missing for generated code. */
  readonly traceNames: Readonly<Record<number, string>>;
  readonly messageFunctionId: number;
  /** Places of the fields of `Throwable`, the same in all subclasses. */
  readonly fields: { readonly message: number; readonly cause: number; readonly trace: number };
}

export interface ExceptionHostOptions {
  readonly table: ExceptionTable;
  readonly program: CompiledProgram;
  readonly lineTable: ProgramLineTable;
  readonly classNamesById: readonly string[];
  allocString(ctx: Pick<HostCallContext, "heap" | "vm">, text: string): HostCallReturn;
  readString(objId: ObjId, heap: HostCallContext["heap"]): string | null;
  writeError(ctx: HostCallContext, text: string): HostCallReturn;
}

export interface ExceptionHost {
  readonly support: VmExceptionSupport;
  readonly captureTrace: HostFunction;
  readonly className: HostFunction;
  readonly printTrace: HostFunction;
  /** Message of a failed cast to the class `target`. */
  describeCast(objId: ObjId, target: string, heap: HostCallContext["heap"]): string;
}

/** Where an exception was created. */
interface Trace {
  /** Innermost first; every `pc` is that of the instruction that was running. */
  readonly calls: readonly VmCodePosition[];
  /** Explanation shown if nobody catches the runtime error, if `getMessage()` gives another text. */
  readonly explanation?: string;
}

/** Calls kept per exception. Java keeps 1024, but a recursion without end looks the same after a few. */
const MAX_TRACE_CALLS = 64;
/** Different traces kept; later exceptions have none. Equal ones, as in a loop, share their number. */
const MAX_TRACES = 20_000;
const NO_TRACE: Trace = { calls: [] };

export function createExceptionHost(options: ExceptionHostOptions): ExceptionHost {
  const { table, program, lineTable, classNamesById } = options;
  const layouts = buildClassLayouts(program.classes);
  /** Entry 0 stands for "not known". */
  const traces: Trace[] = [NO_TRACE];
  const traceNumbers = new Map<string, number>();

  function rememberTrace(trace: Trace): number {
    const key = `${trace.calls.map(({ functionId, pc }) => `${functionId}:${pc}`).join()} ${trace.explanation ?? ""}`;
    const known = traceNumbers.get(key);
    if (known !== undefined) return known;
    if (traces.length > MAX_TRACES) return 0;
    traceNumbers.set(key, traces.length);
    return traces.push(trace) - 1;
  }

  /** `skipped`: number of innermost calls to leave out. */
  function currentCalls(vm: RegisterVm, skipped: number): VmCodePosition[] {
    return vm
      .captureCallStack(MAX_TRACE_CALLS + skipped)
      .map(({ functionId, pc }, i) => ({ functionId, pc: i === 0 ? pc : pc - 1 }))
      .slice(skipped);
  }

  function objectAt(objId: ObjId, heap: HostCallContext["heap"]): HeapObjectRecord | null {
    const rec = heap.get(objId);
    return rec?.kind === HeapRecordKind.OBJECT ? rec : null;
  }

  function traceOf(rec: HeapObjectRecord | null): Trace {
    return traces[rec?.fieldsNum[table.fields.trace] ?? 0] ?? NO_TRACE;
  }

  /** Message of Java for a runtime error; `null` for none. */
  function javaMessageOf(trap: VmTrap, vm: RegisterVm): string | null {
    const known = trap.javaMessage !== undefined ? trap.javaMessage : trap.message;
    if (trap.kind !== VmTrapKind.NullPointerException) return known;
    // A call on `null` fails in the function that looks for the method of the object.
    const isInDispatch = program.functions[trap.functionId]!.name.startsWith("$vdisp_");
    const { functionId, pc } = currentCalls(vm, isInDispatch ? 1 : 0)[0]!;
    const registers = vm.getLocalRegisterValues(isInDispatch ? vm.getCallStackSnapshot().length - 2 : undefined);
    // The object of a call comes first: `known` is about an argument.
    const check = table.nullChecks[functionId]?.find((c) => c.pc === pc && registers[c.reg]?.num === NULL_OBJ_ID);
    return check === undefined ? known : check.message;
  }

  function runtimeClassOf(objId: ObjId, heap: HostCallContext["heap"]): string {
    const rec = heap.get(objId);
    switch (rec?.kind) {
      case HeapRecordKind.OBJECT:
        return table.qualifiedNames[rec.classId]!;
      case HeapRecordKind.DOUBLE_ARRAY:
        return "[D";
      case HeapRecordKind.LONG_ARRAY:
        return "[J";
      case HeapRecordKind.INT_ARRAY:
        return `[${INT_ARRAY_LETTERS[rec.elementCode]}`;
      case HeapRecordKind.REF_ARRAY:
        return table.arrayClassNames[rec.elementCode - ArrayElementCode.FIRST_OTHER] ?? "[Ljava.lang.String;";
      default:
        return "null";
    }
  }

  /** Lines as in Java, without the calls inside the library. */
  function traceLines(trace: Trace): string[] {
    const lines: string[] = [];
    let innerName = "";
    for (const { functionId, pc } of trace.calls) {
      const location = lookupSourceLocation(lineTable, functionId, pc);
      const name = table.traceNames[functionId];
      if (location === null || name === undefined) continue;
      // A `static` block has a function of its own, which the initializer of the class calls.
      const isSameInitializer = name.endsWith(".<clinit>") && name === innerName;
      innerName = name;
      if (isSameInitializer) continue;
      lines.push(`\tat ${name}(${location.uri.slice(location.uri.lastIndexOf("/") + 1)}:${location.line})`);
    }
    return lines;
  }

  const support: VmExceptionSupport = {
    messageFunctionId: table.messageFunctionId,

    classIdOf: (kind) => table.libraryClassIds.get(kind) ?? null,

    create(trap: VmTrap, vm: RegisterVm): ObjId | null {
      const message = javaMessageOf(trap, vm);
      const text = message === null ? null : options.allocString({ heap: vm.heap, vm }, message);
      if (text !== null && text.kind !== "ref") return null;
      const rec = vm.heap.allocObject(layouts[table.libraryClassIds.get(trap.kind)!]!);
      if (rec === null) return null;
      rec.fieldsNum[table.fields.message] = text?.value ?? NULL_OBJ_ID;
      rec.fieldsNum[table.fields.trace] = rememberTrace({
        calls: currentCalls(vm, 0),
        ...(message !== trap.message ? { explanation: trap.message } : {}),
      });
      return rec.objId;
    },

    describeUncaught(objId: ObjId, message: ObjId | null, vm: RegisterVm) {
      let rec = objectAt(objId, vm.heap)!;
      let text = message === null ? null : options.readString(message, vm.heap);
      // What failed while a class got its start values says more than the exception around it.
      const seen = new Set([rec]);
      while (rec.classId === table.libraryClassIds.get("ExceptionInInitializerError")) {
        const cause = objectAt(rec.fieldsNum[table.fields.cause]!, vm.heap);
        if (cause === null || seen.has(cause)) break;
        seen.add(cause);
        rec = cause;
        text = options.readString(rec.fieldsNum[table.fields.message]!, vm.heap);
      }
      const { calls, explanation } = traceOf(rec);
      const isUnchanged = text === options.readString(rec.fieldsNum[table.fields.message]!, vm.heap);
      return {
        kind: displayThrowableName(classNamesById[rec.classId]!),
        message: (isUnchanged ? explanation : undefined) ?? text ?? "",
        ...(calls.length > 0
          ? { origin: calls.map(({ functionId, pc }, i) => ({ functionId, pc: i === 0 ? pc : pc + 1 })).reverse() }
          : {}),
      };
    },
  };

  return {
    support,

    describeCast: (objId, target, heap) => {
      const source = runtimeClassOf(objId, heap);
      const place = (name: string): string =>
        /^(?:\[*L?java\.|\[+.$)/.test(name) ? "module java.base of loader 'bootstrap'" : "unnamed module of loader 'app'";
      const places =
        place(source) === place(target)
          ? `${source} and ${target} are in ${place(source)}`
          : `${source} is in ${place(source)}; ${target} is in ${place(target)}`;
      return `class ${source} cannot be cast to class ${target} (${places})`;
    },

    captureTrace: (ctx) => {
      const self = ctx.readRefArg(0);
      let constructors = 0;
      while (
        ctx.vm.getReceiverOfCall(constructors) === self &&
        program.functions[ctx.vm.captureCallStack(constructors + 1).at(-1)!.functionId]!.name.includes(".<init>(")
      ) {
        constructors += 1;
      }
      return { kind: "int", value: rememberTrace({ calls: currentCalls(ctx.vm, constructors) }) };
    },

    className: (ctx) => {
      const rec = objectAt(ctx.readRefArg(0), ctx.heap);
      return options.allocString(ctx, rec === null ? "null" : table.qualifiedNames[rec.classId]!);
    },

    printTrace: (ctx) => {
      const text = options.readString(ctx.readRefArg(0), ctx.heap) ?? "null";
      const lines = traceLines(traceOf(objectAt(ctx.readRefArg(1), ctx.heap)));
      const outer = objectAt(ctx.readRefArg(2), ctx.heap);
      const outerLines = outer === null ? [] : traceLines(traceOf(outer));
      let shared = 0;
      while (shared < Math.min(lines.length, outerLines.length) && lines.at(-1 - shared) === outerLines.at(-1 - shared)) {
        shared += 1;
      }
      const ownLines = lines.slice(0, lines.length - shared);
      if (shared > 0) ownLines.push(`\t... ${shared} more`);
      return options.writeError(ctx, [text, ...ownLines, ""].join("\n"));
    },
  };
}

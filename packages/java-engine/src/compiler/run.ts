/**
 * End-to-End Java-to-Bytecode Execution Facade (`@oide/java-engine/compiler`).
 *
 * Pipeline: `parseJava` -> `analyzeProgram` -> `compileToBytecode` -> `verifyProgram` -> `RegisterVm`.
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types, zero `node:*` imports.
 */

import type { CompilationUnitMode, Diagnostic } from "../contracts/index.js";
import { analyzeProgram, type SourceFileInput } from "../semantics/index.js";
import {
  RegisterVm,
  VmTrapKind,
  VmYield,
  type HeapArenaOptions,
  type VmRunResult,
  type VmTrap,
} from "../vm/index.js";
import { compileToBytecode, UntranslatableProgramError, type CompiledJavaArtifact } from "./compiler.js";
import {
  createJavaHostRuntime,
  type JavaDatabasePort,
  type JavaHostRuntime,
  type StageGridPort,
  type StagePixelPort,
  type StagePlotPort,
  type StageTurtlePort,
} from "./host-runtime.js";

export interface CompileAndRunOptions {
  readonly compilationMode?: CompilationUnitMode;
  /** Run in time-travel debug mode (`runDebug`), enabling `vm.stepBack()` afterwards. */
  readonly debug?: boolean;
  /** Maximum bytecode instructions to execute (default: 5_000_000). */
  readonly stepBudget?: number;
  /**
   * Stop after this many milliseconds of running (`exitStatus: "time_limit"`); not in debug mode.
   * For long runs in the browser: such a run also frees unused text on the way and stops when it
   * keeps or prints too much. These limits count objects and characters, not real memory: a run
   * that exhausts them took up to about 900 MB in Chromium. Without it only `stepBudget` applies.
   */
  readonly timeLimitMs?: number;
  /** Maximum call stack depth (default: 1024). */
  readonly maxCallDepth?: number;
  /** Optional HeapArena options. */
  readonly heap?: HeapArenaOptions;
  /** Optional delta ringbuffer capacity for debug mode. */
  readonly deltaRingCapacity?: number;
  /** Optional StageTurtlePort for Java `Turtle` graphics output. */
  readonly turtlePort?: StageTurtlePort;
  /** Optional JavaDatabasePort for NRW Q2 `DatabaseConnector` / `QueryResult`. */
  readonly databasePort?: JavaDatabasePort;
  /** Optional StageGridPort for Java `GridWorld` / `GridRobot`. */
  readonly gridPort?: StageGridPort;
  /** Optional StagePixelPort for Java `PixelCanvas`. */
  readonly pixelPort?: StagePixelPort;
  /** Optional StagePlotPort for Java `Plot`. */
  readonly plotPort?: StagePlotPort;
  /** Pre-buffered raw stdin text for `System.in` / `Scanner`. */
  readonly stdin?: string;
  /** Pre-buffered stdin lines for `System.in` / `Scanner`. */
  readonly stdinLines?: readonly string[];
  /** When `true`, exhausting stdin suspends with `exitStatus: "awaiting_input"`. */
  readonly interactiveInput?: boolean;
  /** Optional synchronous callback invoked when stdin is exhausted; return `null` for EOF. */
  readonly onReadLine?: (prompt: string) => string | null;
  /** Start value of `Math.random()`; equal seeds give equal sequences. */
  readonly randomSeed?: number;
}

export type JavaExecutionExitStatus =
  | "ok"
  | "compile_error"
  | "trap"
  | "step_limit"
  | "time_limit"
  | "output_limit"
  | "awaiting_input";

export interface JavaExecutionResult {
  readonly compiled: boolean;
  readonly diagnostics: readonly Diagnostic[];
  readonly stdout: string;
  readonly stderr: string;
  readonly exitStatus: JavaExecutionExitStatus;
  readonly trap?: VmTrap;
  readonly inputPrompt?: string;
  readonly stepsExecuted: number;
  readonly vm?: RegisterVm;
  readonly runtime?: JavaHostRuntime;
  readonly artifact?: CompiledJavaArtifact;
  readonly readString?: (objId: number) => string | null;
}

/** Bytecode instructions between two looks at the clock (about a millisecond). */
const STEPS_PER_SLICE = 100_000;
/** Longest console output of a run with `timeLimitMs`. */
const MAX_TIMED_OUTPUT_LENGTH = 2_000_000;
/** New objects after which a run with `timeLimitMs` frees the unused ones. */
const TIMED_RUN_GC_INTERVAL = 100_000;

function runWithTimeLimit(
  vm: RegisterVm,
  runtime: JavaHostRuntime,
  stepBudget: number,
  timeLimitMs: number,
): { readonly result: VmRunResult; readonly limit?: "time_limit" | "output_limit" } {
  const deadline = Date.now() + timeLimitMs;
  for (;;) {
    const result = vm.runSlice(Math.min(STEPS_PER_SLICE, stepBudget - vm.executedSteps));
    if (runtime.isOutputFull()) return { result, limit: "output_limit" };
    if (result.yield !== VmYield.StepLimit) return { result };
    if (!runtime.releaseUnusedText(vm)) {
      const trap: VmTrap = {
        kind: VmTrapKind.OutOfMemoryError,
        message: "Das Programm speichert zu viel Text gleichzeitig. Vielleicht enthält es eine Endlosschleife.",
        functionId: vm.currentFunctionId,
        pc: vm.currentPc,
      };
      return { result: { ...result, yield: VmYield.Trapped, trap } };
    }
    if (vm.executedSteps >= stepBudget) return { result };
    if (Date.now() >= deadline) return { result, limit: "time_limit" };
  }
}

interface Translation {
  /** `null` if the program cannot run. */
  readonly artifact: CompiledJavaArtifact | null;
  readonly diagnostics: readonly Diagnostic[];
  readonly stderr: string;
}

/** A function of its own, so that the large analysis of the program is gone while the program runs. */
function translate(inputs: readonly SourceFileInput[], compilationMode: CompilationUnitMode | undefined): Translation {
  const model = analyzeProgram(inputs, compilationMode !== undefined ? { compilationMode } : {});
  const { diagnostics } = model;
  if (model.hasErrors) return { artifact: null, diagnostics, stderr: "" };
  try {
    return { artifact: compileToBytecode(model), diagnostics, stderr: "" };
  } catch (err: unknown) {
    return {
      artifact: null,
      diagnostics: err instanceof UntranslatableProgramError ? [...diagnostics, err.diagnostic] : diagnostics,
      stderr: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Parse, semantically analyze, compile to verified 32-bit register bytecode,
 * and execute one or more Java source files on `RegisterVm`.
 */
export function compileAndRunJava(
  files: string | readonly SourceFileInput[],
  options: CompileAndRunOptions = {},
): JavaExecutionResult {
  const { stepBudget = 5_000_000 } = options;
  const timeLimitMs = options.debug ? undefined : options.timeLimitMs;
  if (!(stepBudget >= 0)) {
    throw new RangeError(`stepBudget must not be negative or NaN: ${stepBudget}`);
  }
  if (timeLimitMs !== undefined && !(timeLimitMs >= 0 && Number.isFinite(timeLimitMs))) {
    throw new RangeError(`timeLimitMs must be a finite number of at least 0: ${timeLimitMs}`);
  }

  const inputs: readonly SourceFileInput[] =
    typeof files === "string" ? [{ uri: "ws:///Main.java", source: files }] : files;

  const { artifact, diagnostics, stderr: failure } = translate(inputs, options.compilationMode);
  if (artifact === null) {
    return {
      compiled: false,
      diagnostics,
      stdout: "",
      stderr: failure,
      exitStatus: "compile_error",
      stepsExecuted: 0,
    };
  }

  const runtime = createJavaHostRuntime(
    artifact.stringLiterals,
    artifact,
    {
      ...(options.turtlePort !== undefined ? { turtlePort: options.turtlePort } : {}),
      ...(options.databasePort !== undefined ? { databasePort: options.databasePort } : {}),
      ...(options.gridPort !== undefined ? { gridPort: options.gridPort } : {}),
      ...(options.pixelPort !== undefined ? { pixelPort: options.pixelPort } : {}),
      ...(options.plotPort !== undefined ? { plotPort: options.plotPort } : {}),
      ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
      ...(options.stdinLines !== undefined ? { stdinLines: options.stdinLines } : {}),
      ...(options.interactiveInput !== undefined ? { interactiveInput: options.interactiveInput } : {}),
      ...(options.onReadLine !== undefined ? { onReadLine: options.onReadLine } : {}),
      ...(options.randomSeed !== undefined ? { randomSeed: options.randomSeed } : {}),
      ...(timeLimitMs !== undefined ? { maxOutputLength: MAX_TIMED_OUTPUT_LENGTH } : {}),
      ...(artifact.exceptions !== undefined
        ? { exceptions: { table: artifact.exceptions, program: artifact.program, lineTable: artifact.lineTable } }
        : {}),
    },
  );
  const vm = new RegisterVm(artifact.program, {
    hostFunctions: runtime.hostFunctions,
    ...(runtime.exceptionSupport !== undefined ? { exceptions: runtime.exceptionSupport } : {}),
    ...(options.maxCallDepth !== undefined ? { maxCallDepth: options.maxCallDepth } : {}),
    heap: {
      ...(timeLimitMs !== undefined ? { gcEveryNAllocs: TIMED_RUN_GC_INTERVAL } : {}),
      ...options.heap,
    },
    ...(options.deltaRingCapacity !== undefined
      ? { deltaRingCapacity: options.deltaRingCapacity }
      : {}),
  });

  const { result: runResult, limit } =
    timeLimitMs !== undefined
      ? runWithTimeLimit(vm, runtime, stepBudget, timeLimitMs)
      : { result: options.debug ? vm.runDebug(stepBudget) : vm.runFast(stepBudget) };

  const readString = (objId: number): string | null => runtime.readString(objId, vm.heap);

  if (limit === undefined && runResult.yield === VmYield.WaitingForInput) {
    return {
      compiled: true,
      diagnostics,
      stdout: runtime.getStdout(),
      stderr: runtime.getStderr(),
      exitStatus: "awaiting_input",
      inputPrompt: runResult.inputPrompt ?? "",
      stepsExecuted: vm.executedSteps,
      vm,
      runtime,
      artifact,
      readString,
    };
  }

  if (limit === undefined && runResult.yield === VmYield.Trapped) {
    return {
      compiled: true,
      diagnostics,
      stdout: runtime.getStdout(),
      stderr: runtime.getStderr(),
      exitStatus: "trap",
      ...(runResult.trap !== undefined ? { trap: runResult.trap } : {}),
      stepsExecuted: vm.executedSteps,
      vm,
      runtime,
      artifact,
      readString,
    };
  }

  if (limit !== undefined || runResult.yield === VmYield.StepLimit) {
    return {
      compiled: true,
      diagnostics,
      stdout: runtime.getStdout(),
      stderr: runtime.getStderr(),
      exitStatus: limit ?? "step_limit",
      stepsExecuted: vm.executedSteps,
      vm,
      runtime,
      artifact,
      readString,
    };
  }

  return {
    compiled: true,
    diagnostics,
    stdout: runtime.getStdout(),
    stderr: runtime.getStderr(),
    exitStatus: "ok",
    stepsExecuted: vm.executedSteps,
    vm,
    runtime,
    artifact,
    readString,
  };
}

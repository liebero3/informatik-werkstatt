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
  VmYield,
  type HeapArenaOptions,
  type VmTrap,
} from "../vm/index.js";
import { compileToBytecode, type CompiledJavaArtifact } from "./compiler.js";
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

/**
 * Parse, semantically analyze, compile to verified 32-bit register bytecode,
 * and execute one or more Java source files on `RegisterVm`.
 */
export function compileAndRunJava(
  files: string | readonly SourceFileInput[],
  options: CompileAndRunOptions = {},
): JavaExecutionResult {
  const inputs: readonly SourceFileInput[] =
    typeof files === "string" ? [{ uri: "ws:///Main.java", source: files }] : files;

  const model = analyzeProgram(
    inputs,
    options.compilationMode !== undefined ? { compilationMode: options.compilationMode } : {},
  );

  if (model.hasErrors) {
    return {
      compiled: false,
      diagnostics: model.diagnostics,
      stdout: "",
      stderr: "",
      exitStatus: "compile_error",
      stepsExecuted: 0,
    };
  }

  let artifact: CompiledJavaArtifact;
  try {
    artifact = compileToBytecode(model);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      compiled: false,
      diagnostics: model.diagnostics,
      stdout: "",
      stderr: msg,
      exitStatus: "compile_error",
      stepsExecuted: 0,
    };
  }

  const runtime = createJavaHostRuntime(
    artifact.stringLiterals,
    artifact.classNamesById,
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
    },
  );
  const vm = new RegisterVm(artifact.program, {
    hostFunctions: runtime.hostFunctions,
    ...(options.maxCallDepth !== undefined ? { maxCallDepth: options.maxCallDepth } : {}),
    ...(options.heap !== undefined ? { heap: options.heap } : {}),
    ...(options.deltaRingCapacity !== undefined
      ? { deltaRingCapacity: options.deltaRingCapacity }
      : {}),
  });

  const stepBudget = options.stepBudget ?? 5_000_000;
  const runResult = options.debug ? vm.runDebug(stepBudget) : vm.runFast(stepBudget);

  const readString = (objId: number): string | null => runtime.readString(objId, vm.heap);

  if (runResult.yield === VmYield.WaitingForInput) {
    return {
      compiled: true,
      diagnostics: model.diagnostics,
      stdout: runtime.getStdout(),
      stderr: runtime.getStderr(),
      exitStatus: "awaiting_input",
      inputPrompt: runResult.inputPrompt ?? "",
      stepsExecuted: runResult.stepsExecuted,
      vm,
      runtime,
      artifact,
      readString,
    };
  }

  if (runResult.yield === VmYield.Trapped) {
    return {
      compiled: true,
      diagnostics: model.diagnostics,
      stdout: runtime.getStdout(),
      stderr: runtime.getStderr(),
      exitStatus: "trap",
      ...(runResult.trap !== undefined ? { trap: runResult.trap } : {}),
      stepsExecuted: runResult.stepsExecuted,
      vm,
      runtime,
      artifact,
      readString,
    };
  }

  if (runResult.yield === VmYield.StepLimit) {
    return {
      compiled: true,
      diagnostics: model.diagnostics,
      stdout: runtime.getStdout(),
      stderr: runtime.getStderr(),
      exitStatus: "step_limit",
      stepsExecuted: runResult.stepsExecuted,
      vm,
      runtime,
      artifact,
      readString,
    };
  }

  return {
    compiled: true,
    diagnostics: model.diagnostics,
    stdout: runtime.getStdout(),
    stderr: runtime.getStderr(),
    exitStatus: "ok",
    stepsExecuted: runResult.stepsExecuted,
    vm,
    runtime,
    artifact,
    readString,
  };
}

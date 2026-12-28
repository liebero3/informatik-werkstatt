/**
 * `@oide/java-engine/compiler` — End-to-End Java 21 CST-to-Register-Bytecode Compiler
 * and Execution Facade.
 */

export {
  HostId,
  STATICS_CLASS_ID,
  STRING_CLASS_ID,
  createJavaHostRuntime,
  type HostIdValue,
  type JavaDatabasePort,
  type JavaHostRuntime,
  type JavaHostRuntimeOptions,
  type JavaQueryExecutionResult,
  type StageGridPort,
  type StagePixelPort,
  type StagePlotPort,
  type StageTurtlePort,
} from "./host-runtime.js";

export { readWrapped, WRAPPER_CLASSES, type WrappedValue } from "./host-wrappers.js";

export { formatJavaDouble } from "../syntax/index.js";

export {
  compileToBytecode,
  type CompiledJavaArtifact,
  UntranslatableProgramError,
  JUNIT_RUNNER_CLASS_NAME,
} from "./compiler.js";

export {
  compileAndRunJava,
  type CompileAndRunOptions,
  type JavaExecutionExitStatus,
  type JavaExecutionResult,
} from "./run.js";

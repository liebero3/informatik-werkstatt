/**
 * `@oide/java-engine/compiler` — End-to-End Java 21 CST-to-Register-Bytecode Compiler
 * and Execution Facade.
 */

export {
  HostId,
  INTEGER_CLASS_ID,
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

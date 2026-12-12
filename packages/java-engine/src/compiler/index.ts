/**
 * `@oide/java-engine/compiler` — End-to-End Java 21 CST-to-Register-Bytecode Compiler
 * and Execution Facade.
 */

export {
  HostId,
  STATICS_CLASS_ID,
  STRING_CLASS_ID,
  createJavaHostRuntime,
  formatJavaDouble,
  type HostIdValue,
  type JavaHostRuntime,
} from "./host-runtime.js";

export {
  compileToBytecode,
  type CompiledJavaArtifact,
} from "./compiler.js";

export {
  compileAndRunJava,
  type CompileAndRunOptions,
  type JavaExecutionExitStatus,
  type JavaExecutionResult,
} from "./run.js";

/**
 * `@oide/java-engine/stdlib` — Clean-Room MIT NRW Abitur Data Structures (9 classes),
 * Q2 Collections & `StringBuilder` (`ArrayList`, `HashMap`, `StringBuilder`),
 * NRW Q2 `DatabaseConnector` / `QueryResult` Bridge, Deterministic In-Memory `Client` / `Server`,
 * Silent-Pass-Immune JUnit 5 Runner, and Java-to-`@oide/stage` `Turtle` Bridge.
 */

import {
  compileAndRunJava,
  type CompileAndRunOptions,
  type JavaExecutionResult,
} from "../compiler/index.js";
import type { SourceFileInput } from "../semantics/index.js";
import { getStdlibSources, type StdlibInclusionOptions } from "./stdlib-sources.js";

export * from "./nrw-sources.js";
export * from "./q2-sources.js";
export * from "./db-bridge.js";
export * from "./net-bridge.js";
export * from "./junit5.js";
export * from "./turtle-bridge.js";
export * from "./grid-bridge.js";
export * from "./pixel-bridge.js";
export * from "./plot-bridge.js";
export * from "./scanner-bridge.js";
export * from "./source-scan.js";
export * from "./stdlib-sources.js";

export interface CompileAndRunStdlibOptions extends CompileAndRunOptions, StdlibInclusionOptions {}

/**
 * Convenience facade that compiles & runs Java files with all NRW Abitur classes,
 * Q2 collections (`ArrayList`, `HashMap`, `StringBuilder`), `DatabaseConnector`/`QueryResult`,
 * `Client`/`Server`, `Turtle`, and `Assertions` automatically available.
 */
export function compileAndRunJavaWithStdlib(
  files: string | readonly SourceFileInput[],
  options: CompileAndRunStdlibOptions = {},
): JavaExecutionResult {
  const userFiles: readonly SourceFileInput[] =
    typeof files === "string" ? [{ uri: "ws:///Main.java", source: files }] : files;

  const stdlibFiles = getStdlibSources(userFiles, options);
  return compileAndRunJava([...stdlibFiles, ...userFiles], options);
}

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
import { getDatabaseStdlibSources } from "./db-bridge.js";
import { getGridStdlibSources } from "./grid-bridge.js";
import { JUNIT_ASSERTIONS_SOURCE } from "./junit5.js";
import { getNetStdlibSources } from "./net-bridge.js";
import { getNrwStdlibSources } from "./nrw-sources.js";
import { getPixelStdlibSource } from "./pixel-bridge.js";
import { getPlotStdlibSource } from "./plot-bridge.js";
import { getQ2StdlibSources } from "./q2-sources.js";
import { getScannerStdlibSources } from "./scanner-bridge.js";
import { extractDeclaredTypeNames } from "./source-scan.js";
import { getTurtleStdlibSource } from "./turtle-bridge.js";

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

export interface StdlibInclusionOptions {
  /** Include all 9 NRW Abitur data structures automatically (default: `true`). */
  readonly includeNrwStdlib?: boolean;
  /** Include Q2 collections & `StringBuilder` (`ArrayList`, `HashMap`, `StringBuilder`) automatically (default: `true`). */
  readonly includeQ2Stdlib?: boolean;
  /** Include NRW Q2 `DatabaseConnector` & `QueryResult` automatically (default: `true`). */
  readonly includeDatabase?: boolean;
  /** Include NRW Q2 `Client` & `Server` deterministic network classes automatically (default: `true`). */
  readonly includeNetwork?: boolean;
  /** Include `Turtle` bridge class automatically (default: `true`). */
  readonly includeTurtle?: boolean;
  /** Include `GridWorld` & `GridRobot` bridge classes automatically (default: `true`). */
  readonly includeGrid?: boolean;
  /** Include `PixelCanvas` bridge class automatically (default: `true`). */
  readonly includePixel?: boolean;
  /** Include `Plot` bridge class automatically (default: `true`). */
  readonly includePlot?: boolean;
  /** Include `Scanner` & `InputStream` classes automatically (default: `true`). */
  readonly includeScanner?: boolean;
  /** Include JUnit `Assertions` class automatically (default: `true`). */
  readonly includeAssertions?: boolean;
}

export interface CompileAndRunStdlibOptions extends CompileAndRunOptions, StdlibInclusionOptions {}

/**
 * Returns all enabled stdlib `SourceFileInput[]` entries, automatically omitting any class
 * explicitly declared in `userFiles` (lexer-backed scan; comments & string literals ignored).
 */
export function getStdlibSources(
  userFiles: readonly SourceFileInput[] = [],
  options: StdlibInclusionOptions = {},
): readonly SourceFileInput[] {
  const declaredTypes = extractDeclaredTypeNames(userFiles);
  const stdlibFiles: SourceFileInput[] = [];
  if (options.includeNrwStdlib !== false) {
    stdlibFiles.push(...getNrwStdlibSources(userFiles));
  }
  if (options.includeQ2Stdlib !== false) {
    stdlibFiles.push(...getQ2StdlibSources(userFiles));
  }
  if (options.includeDatabase !== false) {
    stdlibFiles.push(...getDatabaseStdlibSources(userFiles));
  }
  if (options.includeNetwork !== false) {
    stdlibFiles.push(...getNetStdlibSources(userFiles));
  }
  if (options.includeTurtle !== false && !declaredTypes.has("Turtle")) {
    stdlibFiles.push(getTurtleStdlibSource());
  }
  if (options.includeGrid !== false) {
    stdlibFiles.push(...getGridStdlibSources(userFiles));
  }
  if (options.includePixel !== false && !declaredTypes.has("PixelCanvas")) {
    stdlibFiles.push(getPixelStdlibSource());
  }
  if (options.includePlot !== false && !declaredTypes.has("Plot")) {
    stdlibFiles.push(getPlotStdlibSource());
  }
  if (options.includeScanner !== false) {
    stdlibFiles.push(...getScannerStdlibSources(userFiles));
  }
  if (options.includeAssertions !== false && !declaredTypes.has("Assertions")) {
    stdlibFiles.push({ uri: "stdlib:///junit/Assertions.java", source: JUNIT_ASSERTIONS_SOURCE });
  }
  return stdlibFiles;
}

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

/**
 * Single list of the stdlib classes that are compiled alongside user files, shared by normal
 * runs, the language service and the JUnit runner (`@oide/java-engine/stdlib`).
 *
 * Clean-room MIT implementation. Zero external dependencies.
 */

import type { CompilationUnitMode } from "../contracts/index.js";
import { throwableClassName, usesAssertThrows, type SourceFileInput } from "../semantics/index.js";
import { getDatabaseStdlibSources } from "./db-bridge.js";
import { getGridStdlibSources } from "./grid-bridge.js";
import { getAssertionsSource, getExecutableSource } from "./junit5-assertions.js";
import { getNetStdlibSources } from "./net-bridge.js";
import { getNrwStdlibSources } from "./nrw-sources.js";
import { fitLibraryToOwnClasses } from "./own-classes.js";
import { getPixelStdlibSource } from "./pixel-bridge.js";
import { getPlotStdlibSource } from "./plot-bridge.js";
import { getQ2StdlibSources } from "./q2-sources.js";
import { getScannerStdlibSources } from "./scanner-bridge.js";
import { extractDeclaredTypeNames } from "./source-scan.js";
import { getTurtleStdlibSource } from "./turtle-bridge.js";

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
  /** How the files of the user are parsed (default: `"standard"`). */
  readonly compilationMode?: CompilationUnitMode;
}

/**
 * Returns all enabled stdlib `SourceFileInput[]` entries. Classes declared in `userFiles` take the
 * place of library classes.
 */
export function getStdlibSources(
  userFiles: readonly SourceFileInput[] = [],
  options: StdlibInclusionOptions = {},
): readonly SourceFileInput[] {
  const declaredTypes = extractDeclaredTypeNames(userFiles, options.compilationMode);
  const stdlibFiles: SourceFileInput[] = [];
  if (options.includeNrwStdlib !== false) {
    stdlibFiles.push(...getNrwStdlibSources());
  }
  if (options.includeQ2Stdlib !== false) {
    stdlibFiles.push(...getQ2StdlibSources(userFiles));
  }
  if (options.includeDatabase !== false) {
    stdlibFiles.push(...getDatabaseStdlibSources());
  }
  if (options.includeNetwork !== false) {
    stdlibFiles.push(...getNetStdlibSources(userFiles));
  }
  if (options.includeTurtle !== false) {
    stdlibFiles.push(getTurtleStdlibSource());
  }
  if (options.includeGrid !== false) {
    stdlibFiles.push(...getGridStdlibSources());
  }
  if (options.includePixel !== false) {
    stdlibFiles.push(getPixelStdlibSource());
  }
  if (options.includePlot !== false) {
    stdlibFiles.push(getPlotStdlibSource());
  }
  if (options.includeScanner !== false) {
    stdlibFiles.push(...getScannerStdlibSources());
  }
  if (options.includeAssertions !== false) {
    const hasAssertThrows = userFiles.some((f) => usesAssertThrows(f.source));
    const throwable = hasAssertThrows ? throwableClassName("Throwable", declaredTypes) : null;
    const comparesValues = userFiles.some((f) => /\bassert(?:Not)?Equals\b/.test(f.source));
    stdlibFiles.push({ uri: "stdlib:///junit/Assertions.java", source: getAssertionsSource({ throwable, comparesValues }) });
    if (throwable !== null) {
      stdlibFiles.push({ uri: "stdlib:///junit/Executable.java", source: getExecutableSource(throwable) });
    }
  }
  return fitLibraryToOwnClasses(stdlibFiles, userFiles, declaredTypes, options.compilationMode);
}

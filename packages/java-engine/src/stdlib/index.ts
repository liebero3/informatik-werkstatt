/**
 * `@oide/java-engine/stdlib` — Clean-Room MIT NRW Abitur Data Structures (9 classes),
 * Silent-Pass-Immune JUnit 5 Runner, and Java-to-`@oide/stage` `Turtle` Bridge.
 */

import {
  compileAndRunJava,
  type CompileAndRunOptions,
  type JavaExecutionResult,
} from "../compiler/index.js";
import type { SourceFileInput } from "../semantics/index.js";
import { JUNIT_ASSERTIONS_SOURCE } from "./junit5.js";
import { getNrwStdlibSources } from "./nrw-sources.js";
import { getTurtleStdlibSource } from "./turtle-bridge.js";

export * from "./nrw-sources.js";
export * from "./junit5.js";
export * from "./turtle-bridge.js";

export interface CompileAndRunStdlibOptions extends CompileAndRunOptions {
  /** Include all 9 NRW Abitur data structures automatically (default: `true`). */
  readonly includeNrwStdlib?: boolean;
  /** Include `Turtle` bridge class automatically (default: `true`). */
  readonly includeTurtle?: boolean;
  /** Include JUnit `Assertions` class automatically (default: `true`). */
  readonly includeAssertions?: boolean;
}

function hasDeclaredType(files: readonly SourceFileInput[], name: string): boolean {
  const re = new RegExp(`\\b(?:class|interface)\\s+${name}\\b`);
  return files.some((f) => re.test(f.source));
}

/**
 * Convenience facade that compiles & runs Java files with all 9 NRW Abitur classes,
 * `Turtle`, and `Assertions` automatically available.
 */
export function compileAndRunJavaWithStdlib(
  files: string | readonly SourceFileInput[],
  options: CompileAndRunStdlibOptions = {},
): JavaExecutionResult {
  const userFiles: readonly SourceFileInput[] =
    typeof files === "string" ? [{ uri: "ws:///Main.java", source: files }] : files;

  const stdlibFiles: SourceFileInput[] = [];
  if (options.includeNrwStdlib !== false) {
    stdlibFiles.push(...getNrwStdlibSources(userFiles));
  }
  if (options.includeTurtle !== false && !hasDeclaredType(userFiles, "Turtle")) {
    stdlibFiles.push(getTurtleStdlibSource());
  }
  if (options.includeAssertions !== false && !hasDeclaredType(userFiles, "Assertions")) {
    stdlibFiles.push({ uri: "stdlib:///junit/Assertions.java", source: JUNIT_ASSERTIONS_SOURCE });
  }

  return compileAndRunJava([...stdlibFiles, ...userFiles], options);
}

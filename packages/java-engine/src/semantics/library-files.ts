/**
 * The files of the library are the same for nearly all programs, and one check needs them many
 * times: hidden tests run after the visible ones, and every key in the editor starts a new analysis.
 * So each of them is read only once. Nothing changes a parsed file: what an analysis finds out about
 * a node stands in its own tables, by node key.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types, zero `node:*` imports.
 */

import type { CompilationUnitMode, FileUri } from "../contracts/index.js";
import { parseJava, type ParseResult } from "../syntax/index.js";

/** The generated class that starts the tests. It names the classes of the program, so it is not part of the library. */
export const JUNIT_RUNNER_URI: FileUri = "stdlib:///junit/$OideJUnitRunner.java";

/**
 * By mode and URI. With own classes like `List`, the text of a library file differs from program to
 * program. Only the last one stays, so there are never more entries than files in the library.
 */
const parsedLibrary = new Map<string, ParseResult>();

/** Like `parseJava`, but reads a file of the library that is still the same only once. */
export function parseFile(uri: FileUri, source: string, compilationMode: CompilationUnitMode): ParseResult {
  if (!uri.startsWith("stdlib:") || uri === JUNIT_RUNNER_URI) return parseJava(source, { uri, compilationMode });
  const key = `${compilationMode} ${uri}`;
  const known = parsedLibrary.get(key);
  if (known?.source === source) return known;
  const parsed = parseJava(source, { uri, compilationMode });
  parsedLibrary.set(key, parsed);
  return parsed;
}

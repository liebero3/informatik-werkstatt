import { readFileSync } from "node:fs";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";

/** The command line is wrong; nothing has been done yet. */
export class UsageError extends Error {
  override readonly name = "UsageError";
}

/** Unknown options are an error: `--dryrun` must never start the real thing. */
export function parseOptions<const T extends ParseArgsOptionsConfig>(
  args: readonly string[],
  options: T,
  maxPositionals = 0,
) {
  try {
    const parsed = parseArgs({
      args: [...args],
      options,
      strict: true,
      allowPositionals: maxPositionals > 0,
    });
    if (parsed.positionals.length > maxPositionals) {
      throw new UsageError(`Unexpected argument '${parsed.positionals[maxPositionals]}'`);
    }
    // `--dir "$DIR"` with an unset variable would otherwise mean the current directory.
    const empty = Object.entries(parsed.values).find(([, value]) => value === "");
    if (empty !== undefined) {
      throw new UsageError(`Option '--${empty[0]}' needs a value`);
    }
    return parsed;
  } catch (err: unknown) {
    throw err instanceof UsageError
      ? err
      : new UsageError(err instanceof Error ? err.message : String(err));
  }
}

/** Reads a key from a file, so that it shows up neither in the process list nor in the history. */
export function readKeyFile(option: string, filePath: string): string {
  let key: string;
  try {
    key = readFileSync(filePath, "utf8").trim();
  } catch (err: unknown) {
    throw new UsageError(`${option}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!/^[\x21-\x7e]+$/.test(key)) {
    throw new UsageError(`${option}: '${filePath}' must contain the key and nothing else`);
  }
  return key;
}

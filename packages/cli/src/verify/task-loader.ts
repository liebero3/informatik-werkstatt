import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import {
  describeMissingEditableFile,
  mapTaskFilesToAssignment,
  MAX_COURSE_SYNC_FILE_BYTES,
  MAX_COURSE_SYNC_TASK_FILES,
  MAX_INSTRUCTIONS_LENGTH,
  Value,
  type AssignmentFileMode,
  type TaskFileConflict,
  type WithheldTaskFile,
} from "@oide/contracts";
import {
  OideTaskYamlV1Schema,
  validateOideTaskInvariants,
  type OideCourseYamlV1Schema,
  type OideTaskYamlV1,
} from "@oide/contracts/oide-yaml";
import { parseYamlSubset } from "./yaml-parser.js";

/**
 * Reads a task directory for `oide verify` and `oide sync`. Both use the same result, so they agree
 * on which directories are valid and on which files learners get.
 */

/** Files below one task directory, including those that are never sent. */
export const MAX_TASK_DIR_FILES = 500;

export interface VerifyDiagnostic {
  readonly severity: "error" | "warning";
  readonly code: string;
  /** German, for teachers. */
  readonly message: string;
  readonly filePath?: string;
}

export interface TaskFile {
  /** Relative to the task directory, with forward slashes. */
  readonly path: string;
  readonly content: string;
  readonly sizeBytes: number;
  /** False for anything but UTF-8 text, e.g. an image; `content` is unusable then. */
  readonly isText: boolean;
}

/** A file learners or hidden tests need on the server. */
export interface TransferredFile {
  /** Path in the task directory. */
  readonly source: string;
  /** Path in a workspace. */
  readonly path: string;
  readonly mode: AssignmentFileMode;
  readonly content: string;
  readonly sizeBytes: number;
}

export interface TaskTransfer {
  readonly files: readonly TransferredFile[];
  readonly withheld: readonly WithheldTaskFile[];
  readonly conflicts: readonly TaskFileConflict[];
  readonly instructionsMarkdown?: string;
}

export interface LoadedTask {
  readonly manifestName: string;
  readonly manifest?: OideTaskYamlV1;
  /** Every file of the directory; missing if the directory cannot be judged as a whole. */
  readonly files?: readonly TaskFile[];
  /** Missing if a declared path is unusable. */
  readonly transfer?: TaskTransfer;
}

export function error(code: string, message: string, filePath?: string): VerifyDiagnostic {
  return { severity: "error", code, message, ...(filePath !== undefined ? { filePath } : {}) };
}

export function warning(code: string, message: string, filePath?: string): VerifyDiagnostic {
  return { severity: "warning", code, message, ...(filePath !== undefined ? { filePath } : {}) };
}

export function toPosixRelative(from: string, to: string): string {
  return path.relative(from, to).split(path.sep).join("/");
}

function isWithin(baseDir: string, target: string): boolean {
  const rel = path.relative(baseDir, target);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

type ManifestLookupResult =
  | { readonly status: "found"; readonly absPath: string }
  | { readonly status: "not_found" }
  | { readonly status: "forbidden"; readonly diagnostic: VerifyDiagnostic };

/**
 * Finds a manifest in `dirPath`. A linked manifest has to lead to a file inside the directory.
 */
export function findManifest(
  dirPath: string,
  candidates: readonly string[],
): ManifestLookupResult {
  const forbidden = (name: string, message: string): ManifestLookupResult => ({
    status: "forbidden",
    diagnostic: error("PATH_TRAVERSAL_FORBIDDEN", message, name),
  });
  for (const name of candidates) {
    const full = path.join(dirPath, name);
    let isLink: boolean;
    try {
      isLink = lstatSync(full).isSymbolicLink();
    } catch (err: unknown) {
      const { code } = err as NodeJS.ErrnoException;
      if (code === "ENOENT" || code === "ENOTDIR") {
        continue;
      }
      return forbidden(name, `„${name}“ lässt sich nicht lesen.`);
    }
    let realTarget = full;
    if (isLink) {
      try {
        realTarget = realpathSync(full);
      } catch {
        return forbidden(name, `Die Verknüpfung „${name}“ führt ins Leere.`);
      }
      if (!isWithin(realpathSync(dirPath), realTarget)) {
        return forbidden(name, `Die Verknüpfung „${name}“ führt aus dem Verzeichnis hinaus.`);
      }
    }
    if (statSync(realTarget).isFile()) {
      return { status: "found", absPath: full };
    }
  }
  return { status: "not_found" };
}

/** Reads a manifest and checks it against its schema; `undefined` if there was a problem. */
export function readManifest(
  absPath: string,
  schema: typeof OideTaskYamlV1Schema | typeof OideCourseYamlV1Schema,
  diagnostics: VerifyDiagnostic[],
): unknown {
  const name = path.basename(absPath);
  let parsed: unknown;
  try {
    parsed = parseYamlSubset(readFileSync(absPath, "utf8"));
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    diagnostics.push(error("YAML_PARSE_ERROR", detail, name));
    return undefined;
  }
  if (Value.Check(schema, parsed)) {
    return parsed;
  }
  for (const { instancePath, message } of Value.Errors(schema, parsed)) {
    diagnostics.push(error("SCHEMA_VALIDATION_ERROR", `${instancePath || "/"}: ${message}`, name));
  }
  return undefined;
}

type ContainedPathResult =
  | { readonly ok: true; readonly absPath: string }
  | { readonly ok: false };

/**
 * Strictly resolves a manifest-referenced path inside `baseAbsDir`, rejecting absolute paths,
 * `..` traversal, and symlinks that lead out of `baseAbsDir`.
 */
export function resolveContainedPath(baseAbsDir: string, rawRelPath: string): ContainedPathResult {
  if (
    rawRelPath.length === 0 ||
    rawRelPath.includes("\0") ||
    path.isAbsolute(rawRelPath) ||
    /^[A-Za-z]:/.test(rawRelPath) ||
    rawRelPath.startsWith("\\")
  ) {
    return { ok: false };
  }
  const candidate = path.resolve(baseAbsDir, rawRelPath);
  if (!isWithin(baseAbsDir, candidate)) {
    return { ok: false };
  }
  // Walk up until an existing path is found so symlinked parents cannot escape either.
  let probe = candidate;
  while (!existsSync(probe) && probe !== path.dirname(probe)) {
    probe = path.dirname(probe);
  }
  return isWithin(baseAbsDir, probe) && !isWithin(realpathSync(baseAbsDir), realpathSync(probe))
    ? { ok: false }
    : { ok: true, absPath: candidate };
}

/**
 * Checks containment, existence and type of a path declared in a manifest. Returns the absolute
 * path only when it is usable.
 */
export function checkDeclaredPath(
  baseAbsDir: string,
  relPath: string,
  expected: "file" | "directory" | "any",
  diagnostics: VerifyDiagnostic[],
  missingCode = "DECLARED_PATH_MISSING",
): string | undefined {
  const check = resolveContainedPath(baseAbsDir, relPath);
  // `a/../b` stays inside, but nothing is handed out from such a path (`mapTaskFilesToAssignment`).
  if (!check.ok || relPath.split(/[\\/]/).includes("..")) {
    diagnostics.push(
      error(
        "PATH_TRAVERSAL_FORBIDDEN",
        `„${relPath}“ führt aus dem Verzeichnis hinaus oder enthält „..“.`,
        relPath,
      ),
    );
    return undefined;
  }
  // Unlike `statSync`, `existsSync` does not throw for circular symlinks.
  const stats = existsSync(check.absPath) ? statSync(check.absPath) : undefined;
  if (stats !== undefined && (expected === "any" || stats.isFile() === (expected === "file"))) {
    return check.absPath;
  }
  diagnostics.push(
    error(
      missingCode,
      stats === undefined
        ? `„${relPath}“ ist angegeben, aber nicht vorhanden.`
        : `„${relPath}“ ist ${expected === "file" ? "keine Datei" : "kein Ordner"}.`,
      relPath,
    ),
  );
  return undefined;
}

/** Left behind by operating systems; nobody means to hand them out. */
const IGNORED_NAMES: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  ".gitkeep",
  ".DS_Store",
  "Thumbs.db",
  "desktop.ini",
]);

/**
 * Lists the files of a task directory. Symlinks are refused: a solution that is linked into another
 * directory could otherwise reach learners under a name `oide.yaml` does not protect.
 */
function listFiles(realTaskDir: string, diagnostics: VerifyDiagnostic[]): readonly string[] {
  const found: string[] = [];
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (IGNORED_NAMES.has(entry.name) || found.length > MAX_TASK_DIR_FILES) {
        continue;
      }
      const full = path.join(dir, entry.name);
      const relative = toPosixRelative(realTaskDir, full);
      if (entry.isSymbolicLink()) {
        diagnostics.push(describeSymlink(realTaskDir, full, relative));
      } else if (entry.isDirectory()) {
        try {
          visit(full);
        } catch {
          diagnostics.push(error("FILE_UNREADABLE", "Der Ordner lässt sich nicht lesen.", relative));
        }
      } else if (entry.isFile()) {
        found.push(full);
      }
    }
  };
  visit(realTaskDir);
  if (found.length > MAX_TASK_DIR_FILES) {
    diagnostics.push(
      error(
        "FILE_COUNT_LIMIT_EXCEEDED",
        `Im Aufgabenverzeichnis liegen mehr als ${MAX_TASK_DIR_FILES} Dateien.`,
      ),
    );
  }
  return found;
}

function describeSymlink(realTaskDir: string, full: string, relative: string): VerifyDiagnostic {
  let realTarget: string;
  try {
    realTarget = realpathSync(full);
  } catch {
    return error("BROKEN_SYMLINK", `Die Verknüpfung „${relative}“ führt ins Leere.`, relative);
  }
  if (!isWithin(realTaskDir, realTarget)) {
    return error(
      "PATH_TRAVERSAL_FORBIDDEN",
      `Die Verknüpfung „${relative}“ führt aus dem Aufgabenverzeichnis hinaus.`,
      relative,
    );
  }
  return isWithin(realTarget, full)
    ? error("SYMLINK_CYCLE_DETECTED", `Die Verknüpfung „${relative}“ führt im Kreis.`, relative)
    : error(
        "SYMLINK_NOT_SUPPORTED",
        `„${relative}“ ist eine Verknüpfung. Lege dort die Datei selbst ab.`,
        relative,
      );
}

function readTaskFiles(realTaskDir: string, diagnostics: VerifyDiagnostic[]): readonly TaskFile[] {
  const absPaths = listFiles(realTaskDir, diagnostics);
  const files = new Map<string, TaskFile>();
  if (diagnostics.length > 0) {
    return [];
  }
  for (const absPath of absPaths) {
    // macOS spells umlauts in names differently (NFD); without this every sync would differ.
    const relative = toPosixRelative(realTaskDir, absPath).normalize("NFC");
    if (files.has(relative)) {
      diagnostics.push(
        error("DUPLICATE_FILE_NAME", `Den Namen „${relative}“ gibt es zweimal.`, relative),
      );
    }
    try {
      files.set(relative, { path: relative, ...decode(readFileSync(absPath)) });
    } catch {
      diagnostics.push(error("FILE_UNREADABLE", "Die Datei lässt sich nicht lesen.", relative));
    }
  }
  return [...files.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
}

function decode(bytes: Buffer): Omit<TaskFile, "path"> {
  const sizeBytes = bytes.length;
  try {
    // Drops a byte order mark, too.
    const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { content, sizeBytes, isText: !content.includes("\0") };
  } catch {
    return { content: bytes.toString("utf8"), sizeBytes, isText: false };
  }
}

/** Checks that every path of the manifest exists. */
function checkDeclaredPaths(
  { files, testing, exam }: OideTaskYamlV1,
  realTaskDir: string,
  diagnostics: VerifyDiagnostic[],
): boolean {
  const before = diagnostics.length;
  const check = (declared: string, expected: "file" | "directory" | "any", code?: string) =>
    checkDeclaredPath(realTaskDir, declared, expected, diagnostics, code);
  check(files.starterDir, "directory", "STARTER_DIR_MISSING");
  if (files.solutionDir !== undefined) {
    check(files.solutionDir, "directory", "SOLUTION_DIR_MISSING");
  }
  if (files.statement !== undefined) {
    check(files.statement, "file");
  }
  if (exam?.variantBDir !== undefined) {
    check(exam.variantBDir, "directory");
  }
  // A tier may name a single file.
  for (const dir of new Set(testing?.tiers.map((tier) => tier.dir))) {
    check(dir, "any");
  }
  for (const dir of new Set(testing?.misconceptionChecks?.map((entry) => entry.dir))) {
    check(dir, "directory");
  }
  return diagnostics.length === before;
}

/** Decides which files of a task the server gets, and whether it can take them. */
function planTransfer(
  task: OideTaskYamlV1,
  files: readonly TaskFile[],
  diagnostics: VerifyDiagnostic[],
): TaskTransfer {
  const byPath = new Map(files.map((file) => [file.path, file]));
  // The content only passes through, so each file can carry its own path here.
  const mapping = mapTaskFilesToAssignment(
    task,
    files.map((file) => ({ path: file.path, content: file.path })),
  );
  const checked = (source: string): TaskFile => {
    const file = byPath.get(source)!;
    if (file.sizeBytes > MAX_COURSE_SYNC_FILE_BYTES) {
      diagnostics.push(
        error(
          "FILE_SIZE_LIMIT_EXCEEDED",
          `Die Datei ist größer als ${MAX_COURSE_SYNC_FILE_BYTES / 1024 / 1024} MB.`,
          source,
        ),
      );
    } else if (!file.isText) {
      diagnostics.push(
        error(
          "NOT_A_TEXT_FILE",
          "Aufgaben können nur Textdateien (UTF-8) enthalten, keine Bilder oder Programme.",
          source,
        ),
      );
    }
    return file;
  };

  if (mapping.starterFiles.length > MAX_COURSE_SYNC_TASK_FILES) {
    diagnostics.push(
      error(
        "FILE_COUNT_LIMIT_EXCEEDED",
        `Eine Aufgabe kann höchstens ${MAX_COURSE_SYNC_TASK_FILES} Dateien haben, hier sind es ${mapping.starterFiles.length}.`,
      ),
    );
  }
  const nothingToEdit = describeMissingEditableFile(task.module, mapping.starterFiles);
  if (nothingToEdit !== undefined) {
    diagnostics.push(error("NO_EDITABLE_FILE", nothingToEdit, task.files.starterDir));
  }
  for (const { keptSource, droppedSource } of mapping.conflicts) {
    diagnostics.push(
      warning(
        "FILE_NOT_TRANSFERRED",
        `${droppedSource} hätte bei Lernenden denselben Platz wie ${keptSource}. Nur ${keptSource} wird übertragen.`,
        droppedSource,
      ),
    );
  }

  const transferred = mapping.starterFiles.map(({ path: target, content: source, mode }) => {
    const { content, sizeBytes } = checked(source);
    return { source, path: target, mode: mode ?? ("editable" as const), content, sizeBytes };
  });
  const statement = mapping.withheld.find(({ reason }) => reason === "statement")?.path;
  const statementFile = statement !== undefined ? byPath.get(statement) : undefined;
  const instructionsMarkdown =
    statementFile !== undefined ? checked(statementFile.path).content : undefined;
  if (task.files.statement !== undefined && instructionsMarkdown === undefined) {
    // E.g. `oide.yaml` itself.
    diagnostics.push(
      error(
        "STATEMENT_NOT_USABLE",
        `„${task.files.statement}“ kann nicht der Auftrag sein.`,
        task.files.statement,
      ),
    );
  }
  if ((instructionsMarkdown?.length ?? 0) > MAX_INSTRUCTIONS_LENGTH) {
    diagnostics.push(
      error(
        "STATEMENT_TOO_LONG",
        `Der Auftrag ist länger als ${MAX_INSTRUCTIONS_LENGTH} Zeichen.`,
        statement,
      ),
    );
  }
  return {
    files: transferred,
    withheld: mapping.withheld,
    conflicts: mapping.conflicts,
    ...(instructionsMarkdown !== undefined ? { instructionsMarkdown } : {}),
  };
}

/** Loads a task directory; whatever is wrong with it is added to `diagnostics`. */
export function loadTask(taskDir: string, diagnostics: VerifyDiagnostic[]): LoadedTask {
  const lookup = findManifest(taskDir, ["oide.yaml", "oide.yml", "oide.json"]);
  if (lookup.status !== "found") {
    diagnostics.push(
      lookup.status === "forbidden"
        ? lookup.diagnostic
        : error("MANIFEST_NOT_FOUND", `In „${taskDir}“ fehlt die Datei oide.yaml.`),
    );
    return { manifestName: "oide.yaml" };
  }
  const manifestName = path.basename(lookup.absPath);
  const realTaskDir = realpathSync(taskDir);

  const files = readTaskFiles(realTaskDir, diagnostics);
  if (diagnostics.length > 0) {
    // Nothing below may follow a symlink or judge a task that is only partly known.
    return { manifestName };
  }
  const parsed = readManifest(lookup.absPath, OideTaskYamlV1Schema, diagnostics);
  if (parsed === undefined) {
    return { manifestName, files };
  }
  const manifest = parsed as OideTaskYamlV1;
  // Cross-field safety & licensing invariants (exam_vault, layer: exam, OER license, etc.).
  for (const violation of validateOideTaskInvariants(manifest)) {
    diagnostics.push(error(violation.code, violation.message, manifestName));
  }
  return {
    manifestName,
    manifest,
    files,
    ...(checkDeclaredPaths(manifest, realTaskDir, diagnostics)
      ? { transfer: planTransfer(manifest, files, diagnostics) }
      : {}),
  };
}

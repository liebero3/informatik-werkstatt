import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { Value } from "@oide/contracts";
import {
  OideCourseYamlV1Schema,
  OideTaskYamlV1Schema,
  validateOideCourseInvariants,
  validateOideTaskInvariants,
  type OideCourseYamlV1,
  type OideTaskYamlV1,
} from "@oide/contracts/oide-yaml";
import type { SqlDatasetSpec } from "@oide/sql-engine";
import {
  checkSqlSeed,
  checkTaskContents,
  type TaskMisconception,
  type TaskSourceFile,
  type TaskTestTier,
} from "./solution-checks.js";
import { parseYamlSubset } from "./yaml-parser.js";

const SECRET_LEAK_RE = /\b(?:oidea2|oides|oideb)_[A-Za-z0-9_-]{8,}\b/;
const LOCK_START_TOKEN = "@oide:locked-start";
const LOCK_END_TOKEN = "@oide:locked-end";

export interface VerifyDiagnostic {
  readonly severity: "error" | "warning";
  readonly code: string;
  readonly message: string;
  readonly filePath?: string;
}

export interface TaskVerifyResult {
  readonly ok: boolean;
  readonly kind: "Task";
  readonly dirPath: string;
  readonly manifest?: OideTaskYamlV1;
  readonly diagnostics: readonly VerifyDiagnostic[];
}

export interface CourseVerifyResult {
  readonly ok: boolean;
  readonly kind: "Course";
  readonly dirPath: string;
  readonly manifest?: OideCourseYamlV1;
  readonly taskResults: readonly TaskVerifyResult[];
  readonly diagnostics: readonly VerifyDiagnostic[];
}

/** Existing seed files of the databases declared in `oide-course.yaml`, keyed by database slug. */
type CourseDatabases = ReadonlyMap<string, readonly string[]>;

export type PathVerifyResult = TaskVerifyResult | CourseVerifyResult;

type ContainedPathResult =
  | { readonly ok: true; readonly absPath: string }
  | { readonly ok: false; readonly reason: string };

function isWithinBase(baseDir: string, targetPath: string): boolean {
  const rel = path.relative(baseDir, targetPath);
  return (
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

/**
 * Strictly resolves a manifest-referenced path inside `baseAbsDir`, rejecting
 * absolute paths, `..` traversal, and symlinks escaping `baseAbsDir`.
 */
export function resolveContainedPath(
  baseAbsDir: string,
  rawRelPath: string,
): ContainedPathResult {
  if (
    rawRelPath.length === 0 ||
    rawRelPath.includes("\0") ||
    path.isAbsolute(rawRelPath) ||
    /^[A-Za-z]:/.test(rawRelPath) ||
    rawRelPath.startsWith("\\")
  ) {
    return {
      ok: false,
      reason: `Path '${rawRelPath}' must be a relative path within '${baseAbsDir}'.`,
    };
  }

  const candidate = path.resolve(baseAbsDir, rawRelPath);
  if (!isWithinBase(baseAbsDir, candidate)) {
    return {
      ok: false,
      reason: `Path '${rawRelPath}' escapes base directory '${baseAbsDir}'.`,
    };
  }

  if (existsSync(baseAbsDir)) {
    const realBase = realpathSync(baseAbsDir);
    // Walk up until an existing path is found so symlinked parents cannot escape either.
    let probe = candidate;
    while (!existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) {
        break;
      }
      probe = parent;
    }
    if (existsSync(probe)) {
      const realProbe = realpathSync(probe);
      if (!isWithinBase(realBase, realProbe)) {
        return {
          ok: false,
          reason: `Path '${rawRelPath}' resolves outside base directory via symlink.`,
        };
      }
    }
  }

  return { ok: true, absPath: candidate };
}

function findManifestFile(
  dirPath: string,
  candidates: readonly string[],
): string | null {
  for (const name of candidates) {
    const full = path.join(dirPath, name);
    if (existsSync(full) && statSync(full).isFile()) {
      return full;
    }
  }
  return null;
}

interface TaskFile {
  readonly absPath: string;
  /** Path relative to the task directory, with forward slashes. */
  readonly path: string;
  readonly content: string;
}

function toPosixRelative(from: string, to: string): string {
  return path.relative(from, to).split(path.sep).join("/");
}

/** Reads every file of a task once; all later checks work on this list. */
function readTaskFiles(taskDir: string, diagnostics: VerifyDiagnostic[]): TaskFile[] {
  const files: TaskFile[] = [];
  const visit = (absPath: string): void => {
    for (const entry of readdirSync(absPath, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") {
        continue;
      }
      const full = path.join(absPath, entry.name);
      const relPath = toPosixRelative(taskDir, full);
      if (entry.isSymbolicLink()) {
        diagnostics.push(describeSymlink(taskDir, full, relPath));
        continue;
      }
      try {
        if (entry.isDirectory()) {
          visit(full);
        } else if (entry.isFile()) {
          files.push({ absPath: full, path: relPath, content: readFileSync(full, "utf8") });
        }
      } catch (err: unknown) {
        diagnostics.push({
          severity: "error",
          code: "FILE_UNREADABLE",
          message: `Cannot be read: ${err instanceof Error ? err.message : String(err)}`,
          filePath: relPath,
        });
      }
    }
  };
  visit(taskDir);
  return files.sort((a, b) => (a.path < b.path ? -1 : 1));
}

/**
 * Tasks must not contain symlinks: `oide sync` transfers a link's target, but not the link itself,
 * so the task would lack a file on the server.
 */
function describeSymlink(taskDir: string, full: string, relPath: string): VerifyDiagnostic {
  let escapes = false;
  try {
    escapes = !isWithinBase(realpathSync(taskDir), realpathSync(full));
  } catch {
    // Broken or circular link.
  }
  return {
    severity: "error",
    code: escapes ? "PATH_TRAVERSAL_FORBIDDEN" : "SYMLINK_NOT_SUPPORTED",
    message: escapes
      ? `Symlink '${relPath}' escapes task directory.`
      : `'${relPath}' is a symlink, which 'oide sync' cannot transfer. Use a copy instead.`,
    filePath: relPath,
  };
}

function checkLockMarkers(filePath: string, content: string): VerifyDiagnostic[] {
  const diagnostics: VerifyDiagnostic[] = [];
  const lines = content.split(/\r?\n/);
  let depth = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const hasStart = line.includes(LOCK_START_TOKEN);
    const hasEnd = line.includes(LOCK_END_TOKEN);

    if (hasStart && hasEnd) {
      diagnostics.push({
        severity: "error",
        code: "UNBALANCED_LOCK_MARKERS",
        message: `Line ${i + 1} contains both '${LOCK_START_TOKEN}' and '${LOCK_END_TOKEN}'.`,
        filePath,
      });
      continue;
    }

    if (hasStart) {
      if (depth > 0) {
        diagnostics.push({
          severity: "error",
          code: "UNBALANCED_LOCK_MARKERS",
          message: `Nested '${LOCK_START_TOKEN}' at line ${i + 1} without closing '${LOCK_END_TOKEN}'.`,
          filePath,
        });
      }
      depth += 1;
    } else if (hasEnd) {
      if (depth === 0) {
        diagnostics.push({
          severity: "error",
          code: "UNBALANCED_LOCK_MARKERS",
          message: `Unexpected '${LOCK_END_TOKEN}' at line ${i + 1} without matching '${LOCK_START_TOKEN}'.`,
          filePath,
        });
      } else {
        depth -= 1;
      }
    }
  }

  if (depth > 0) {
    diagnostics.push({
      severity: "error",
      code: "UNBALANCED_LOCK_MARKERS",
      message: `Unclosed '${LOCK_START_TOKEN}' marker (missing '${LOCK_END_TOKEN}').`,
      filePath,
    });
  }

  return diagnostics;
}

function checkFileHygiene(files: readonly TaskFile[]): VerifyDiagnostic[] {
  const diagnostics: VerifyDiagnostic[] = [];
  for (const { path: filePath, content } of files) {
    if (content.includes("\0")) {
      continue; // Binary file.
    }
    const secretMatch = SECRET_LEAK_RE.exec(content);
    if (secretMatch !== null) {
      diagnostics.push({
        severity: "error",
        code: "SECRET_LEAK_DETECTED",
        message: `Hardcoded OIDE credential token detected (prefix '${secretMatch[0].slice(0, 7)}...').`,
        filePath,
      });
    }
    diagnostics.push(...checkLockMarkers(filePath, content));
  }
  return diagnostics;
}

/**
 * Checks containment, existence and type of a path declared in a manifest. Returns the absolute
 * path only when it is usable.
 */
function checkDeclaredPath(
  baseAbsDir: string,
  relPath: string,
  field: string,
  expected: "file" | "directory",
  diagnostics: VerifyDiagnostic[],
  missingCode = "DECLARED_PATH_MISSING",
): string | undefined {
  const check = resolveContainedPath(baseAbsDir, relPath);
  if (!check.ok) {
    diagnostics.push({
      severity: "error",
      code: "PATH_TRAVERSAL_FORBIDDEN",
      message: check.reason,
      filePath: relPath,
    });
    return undefined;
  }
  // Unlike `statSync`, `existsSync` does not throw for circular symlinks.
  const stats = existsSync(check.absPath) ? statSync(check.absPath) : undefined;
  if (expected === "file" ? stats?.isFile() : stats?.isDirectory()) {
    return check.absPath;
  }
  diagnostics.push({
    severity: "error",
    code: missingCode,
    message:
      stats === undefined
        ? `Declared ${field} '${relPath}' does not exist.`
        : `Declared ${field} '${relPath}' is not a ${expected}.`,
    filePath: relPath,
  });
  return undefined;
}

/** Seeds a task is graded against: the course database (or the task's own seed) plus tier seeds. */
function collectSqlDatasets(
  taskDir: string,
  taskFiles: readonly TaskFile[],
  manifest: OideTaskYamlV1,
  tierDirs: readonly string[],
  courseDatabases: CourseDatabases | undefined,
): readonly SqlDatasetSpec[] | undefined {
  const databaseSlug = manifest.runtime?.sql?.databaseSlug;
  const courseSeeds =
    databaseSlug !== undefined ? (courseDatabases?.get(databaseSlug) ?? []) : [];
  const seeds = new Map(courseSeeds.map((seed) => [seed, readFileSync(seed, "utf8")]));
  const addTaskSeed = (absPath: string): boolean => {
    const file = taskFiles.find((f) => f.absPath === absPath);
    if (file !== undefined) seeds.set(absPath, file.content);
    return file !== undefined;
  };
  if (seeds.size === 0) {
    ["seed.sql", "db/seed.sql"].some((name) => addTaskSeed(path.join(taskDir, name)));
  }
  for (const dir of tierDirs) {
    addTaskSeed(path.join(dir, "seed.sql"));
  }
  if (seeds.size === 0) {
    // Without a declared database the solution has to bring its own tables.
    return databaseSlug === undefined ? [{ name: "default", seedSql: "" }] : undefined;
  }
  return [...seeds].map(([absPath, seedSql]) => ({
    name: toPosixRelative(taskDir, absPath),
    seedSql,
  }));
}

/**
 * Verifies a single atomic task directory (`oide.yaml`), checking schema,
 * safety invariants, existence and containment of all declared paths, secret hygiene,
 * balanced lock markers, and by opening and running the solution.
 */
export function verifyTaskDir(
  dirPath: string,
  courseDatabases?: CourseDatabases,
): TaskVerifyResult {
  const absDir = path.resolve(dirPath);
  const diagnostics: VerifyDiagnostic[] = [];

  const manifestPath = findManifestFile(absDir, [
    "oide.yaml",
    "oide.yml",
    "oide.json",
  ]);
  if (manifestPath === null) {
    diagnostics.push({
      severity: "error",
      code: "MANIFEST_NOT_FOUND",
      message: `No oide.yaml manifest found in '${absDir}'.`,
    });
    return { ok: false, kind: "Task", dirPath: absDir, diagnostics };
  }

  const taskFiles = readTaskFiles(absDir, diagnostics);
  if (diagnostics.length > 0) {
    // Nothing below may follow a symlink or judge a task that is only partly known.
    return { ok: false, kind: "Task", dirPath: absDir, diagnostics };
  }

  let parsed: unknown;
  try {
    const raw = readFileSync(manifestPath, "utf8");
    parsed = parseYamlSubset(raw);
  } catch (err: unknown) {
    diagnostics.push({
      severity: "error",
      code: "YAML_PARSE_ERROR",
      message: err instanceof Error ? err.message : String(err),
      filePath: path.basename(manifestPath),
    });
    return { ok: false, kind: "Task", dirPath: absDir, diagnostics };
  }

  if (!Value.Check(OideTaskYamlV1Schema, parsed)) {
    for (const err of Value.Errors(OideTaskYamlV1Schema, parsed)) {
      diagnostics.push({
        severity: "error",
        code: "SCHEMA_VALIDATION_ERROR",
        message: `${err.instancePath || "/"}: ${err.message}`,
        filePath: path.basename(manifestPath),
      });
    }
    return { ok: false, kind: "Task", dirPath: absDir, diagnostics };
  }

  const manifest = parsed;

  // Cross-field safety & licensing invariants (exam_vault, layer: exam, OER license, etc.).
  for (const violation of validateOideTaskInvariants(manifest)) {
    diagnostics.push({
      severity: "error",
      code: violation.code,
      message: violation.message,
      filePath: path.basename(manifestPath),
    });
  }

  // Wrong solutions may live in a subdirectory of the correct one, and a tier may contain another
  // tier or be the task directory itself. The files of an inner directory never belong to the outer.
  const filesBelow = (dir: string, innerDirs: readonly (string | undefined)[] = []): TaskSourceFile[] => {
    const nested = innerDirs
      .filter((inner) => inner !== undefined)
      .filter((inner) => inner !== dir && isWithinBase(dir, inner));
    return taskFiles
      .filter(
        (f) =>
          isWithinBase(dir, f.absPath) && !nested.some((inner) => isWithinBase(inner, f.absPath)),
      )
      .map((f) => ({ path: f.path, name: toPosixRelative(dir, f.absPath), content: f.content }));
  };

  // Every path the manifest declares must exist inside the task directory.
  const { files, testing, exam } = manifest;
  const starterAbs = checkDeclaredPath(
    absDir,
    files.starterDir,
    "starterDir",
    "directory",
    diagnostics,
    "STARTER_DIR_MISSING",
  );
  const solutionAbs =
    files.solutionDir !== undefined
      ? checkDeclaredPath(
          absDir,
          files.solutionDir,
          "solutionDir",
          "directory",
          diagnostics,
          "SOLUTION_DIR_MISSING",
        )
      : undefined;
  if (files.statement !== undefined) {
    checkDeclaredPath(absDir, files.statement, "statement", "file", diagnostics);
  }
  const variantBAbs =
    exam?.variantBDir !== undefined
      ? checkDeclaredPath(absDir, exam.variantBDir, "variantBDir", "directory", diagnostics)
      : undefined;
  const tiers: (Omit<TaskTestTier, "files"> & { readonly absDir: string })[] = [];
  for (const tier of testing?.tiers ?? []) {
    const field = `directory of test tier '${tier.name}'`;
    const tierAbs = checkDeclaredPath(absDir, tier.dir, field, "directory", diagnostics);
    if (tierAbs !== undefined) {
      const { name, dir, visibleToStudents } = tier;
      tiers.push({ name, dir, visibleToStudents, absDir: tierAbs });
    }
  }
  const misconceptions: (TaskMisconception & { readonly absDir: string })[] = [];
  for (const check of testing?.misconceptionChecks ?? []) {
    const checkAbs = checkDeclaredPath(
      absDir,
      check.dir,
      "misconceptionChecks dir",
      "directory",
      diagnostics,
    );
    if (checkAbs !== undefined) {
      misconceptions.push({ ...check, absDir: checkAbs, files: filesBelow(checkAbs) });
    }
    if (!testing?.tiers.some((t) => t.name === check.mustFailTier)) {
      diagnostics.push({
        severity: "error",
        code: "UNKNOWN_TEST_TIER",
        message: `mustFailTier '${check.mustFailTier}' is not a declared test tier.`,
        filePath: path.basename(manifestPath),
      });
    }
  }
  const databaseSlug = manifest.runtime?.sql?.databaseSlug;
  // Slugs with a namespace point to databases outside the course.
  if (
    courseDatabases !== undefined &&
    databaseSlug !== undefined &&
    !databaseSlug.includes("/") &&
    !courseDatabases.has(databaseSlug)
  ) {
    diagnostics.push({
      severity: "error",
      code: "UNKNOWN_DATABASE",
      message: `databaseSlug '${databaseSlug}' is not declared in the course databases.`,
      filePath: path.basename(manifestPath),
    });
  }

  // Hygiene checks: hardcoded secrets & balanced lock markers.
  diagnostics.push(...checkFileHygiene(taskFiles));

  // Open the starter and solution documents and run the solution.
  const wrongDirs = misconceptions.map((m) => m.absDir);
  const tierInnerDirs = [
    starterAbs,
    solutionAbs,
    variantBAbs,
    ...wrongDirs,
    ...tiers.map((tier) => tier.absDir),
  ];
  try {
    diagnostics.push(
      ...checkTaskContents({
        manifest,
        starter: starterAbs !== undefined ? filesBelow(starterAbs, wrongDirs) : undefined,
        solution: solutionAbs !== undefined ? filesBelow(solutionAbs, wrongDirs) : undefined,
        tiers: tiers.map((tier) => ({ ...tier, files: filesBelow(tier.absDir, tierInnerDirs) })),
        misconceptions,
        sqlDatasets: collectSqlDatasets(
          absDir,
          taskFiles,
          manifest,
          tiers.map((tier) => tier.absDir),
          courseDatabases,
        ),
      }),
    );
  } catch (err: unknown) {
    diagnostics.push({
      severity: "error",
      code: "SOLUTION_CHECK_CRASHED",
      message: `Solution check aborted: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  const hasError = diagnostics.some((d) => d.severity === "error");
  return {
    ok: !hasError,
    kind: "Task",
    dirPath: absDir,
    manifest,
    diagnostics,
  };
}

/**
 * Verifies a course composition directory (`oide-course.yaml`), including strict
 * path containment, all referenced task directories, and `continueFromSlug` DAG cycles.
 */
export function verifyCourseDir(dirPath: string): CourseVerifyResult {
  const absDir = path.resolve(dirPath);
  const diagnostics: VerifyDiagnostic[] = [];
  const taskResults: TaskVerifyResult[] = [];

  const manifestPath = findManifestFile(absDir, [
    "oide-course.yaml",
    "oide-course.yml",
    "oide-course.json",
  ]);
  if (manifestPath === null) {
    diagnostics.push({
      severity: "error",
      code: "MANIFEST_NOT_FOUND",
      message: `No oide-course.yaml manifest found in '${absDir}'.`,
    });
    return {
      ok: false,
      kind: "Course",
      dirPath: absDir,
      taskResults,
      diagnostics,
    };
  }

  let parsed: unknown;
  try {
    parsed = parseYamlSubset(readFileSync(manifestPath, "utf8"));
  } catch (err: unknown) {
    diagnostics.push({
      severity: "error",
      code: "YAML_PARSE_ERROR",
      message: err instanceof Error ? err.message : String(err),
      filePath: path.basename(manifestPath),
    });
    return {
      ok: false,
      kind: "Course",
      dirPath: absDir,
      taskResults,
      diagnostics,
    };
  }

  if (!Value.Check(OideCourseYamlV1Schema, parsed)) {
    for (const err of Value.Errors(OideCourseYamlV1Schema, parsed)) {
      diagnostics.push({
        severity: "error",
        code: "SCHEMA_VALIDATION_ERROR",
        message: `${err.instancePath || "/"}: ${err.message}`,
        filePath: path.basename(manifestPath),
      });
    }
    return {
      ok: false,
      kind: "Course",
      dirPath: absDir,
      taskResults,
      diagnostics,
    };
  }

  const course = parsed;

  const courseDatabases = new Map<string, readonly string[]>();
  for (const dbSpec of course.databases ?? []) {
    const seeds: string[] = [];
    for (const field of ["sqlSeed", "checkSqlSeed"] as const) {
      const seedRel = dbSpec[field];
      if (seedRel === undefined) continue;
      const seedAbs = checkDeclaredPath(
        absDir,
        seedRel,
        `${field} of database '${dbSpec.slug}'`,
        "file",
        diagnostics,
      );
      if (seedAbs === undefined) continue;
      const problem = checkSqlSeed(readFileSync(seedAbs, "utf8"));
      if (problem !== undefined) {
        diagnostics.push({
          severity: "error",
          code: "SQL_SEED_INVALID",
          message: problem,
          filePath: seedRel,
        });
        continue;
      }
      seeds.push(seedAbs);
    }
    courseDatabases.set(dbSpec.slug, seeds);
  }

  const taskSlugByPath = new Map<string, string>();

  for (const block of course.blocks) {
    for (const entry of block.tasks) {
      const taskCheck = resolveContainedPath(absDir, entry.path);
      if (!taskCheck.ok) {
        diagnostics.push({
          severity: "error",
          code: "PATH_TRAVERSAL_FORBIDDEN",
          message: taskCheck.reason,
          filePath: entry.path,
        });
        continue;
      }

      const res = verifyTaskDir(taskCheck.absPath, courseDatabases);
      taskResults.push(res);
      if (res.manifest !== undefined) {
        taskSlugByPath.set(entry.path, res.manifest.slug);
      }
      for (const diag of res.diagnostics) {
        diagnostics.push({
          ...diag,
          filePath:
            diag.filePath !== undefined
              ? path.join(entry.path, diag.filePath)
              : entry.path,
        });
      }
    }
  }

  // Slugs of unreadable tasks are unknown, so references can only be judged once all tasks loaded.
  const courseSlugs = new Set(taskSlugByPath.values());
  const allTasksLoaded = taskResults.every((r) => r.manifest !== undefined);
  for (const { continueFromSlug } of course.blocks.flatMap((b) => b.tasks)) {
    if (continueFromSlug !== undefined && allTasksLoaded && !courseSlugs.has(continueFromSlug)) {
      diagnostics.push({
        severity: "error",
        code: "CONTINUE_FROM_UNKNOWN",
        message: `continueFromSlug '${continueFromSlug}' does not match any task of this course.`,
        filePath: path.basename(manifestPath),
      });
    }
  }

  for (const violation of validateOideCourseInvariants(course, taskSlugByPath)) {
    diagnostics.push({
      severity: "error",
      code: violation.code,
      message: violation.message,
      filePath: path.basename(manifestPath),
    });
  }

  const manifestContent = readFileSync(manifestPath, "utf8");
  const secretMatch = SECRET_LEAK_RE.exec(manifestContent);
  if (secretMatch !== null) {
    diagnostics.push({
      severity: "error",
      code: "SECRET_LEAK_DETECTED",
      message: `Hardcoded OIDE credential token detected (prefix '${secretMatch[0].slice(0, 7)}...').`,
      filePath: path.basename(manifestPath),
    });
  }

  const hasError = diagnostics.some((d) => d.severity === "error");
  return {
    ok: !hasError,
    kind: "Course",
    dirPath: absDir,
    manifest: course,
    taskResults,
    diagnostics,
  };
}

/**
 * Auto-detects whether `targetPath` is a Course directory (`oide-course.yaml`)
 * or a Task directory (`oide.yaml`) and runs the corresponding verifier.
 */
export function verifyPath(targetPath: string): PathVerifyResult {
  const absDir = path.resolve(targetPath);
  const courseManifest = findManifestFile(absDir, [
    "oide-course.yaml",
    "oide-course.yml",
    "oide-course.json",
  ]);
  if (courseManifest !== null) {
    return verifyCourseDir(absDir);
  }
  return verifyTaskDir(absDir);
}

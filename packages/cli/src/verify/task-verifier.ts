import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import {
  OideCourseYamlV1Schema,
  validateOideCourseInvariants,
  type OideCourseYamlV1,
  type OideTaskYamlV1,
} from "@oide/contracts/oide-yaml";
import { validateBlocksPolicyConfig } from "@oide/edu-modules/blocks/core";
import type { SqlDatasetSpec } from "@oide/sql-engine";
import { checkSqlSeed, checkTaskContents, type TaskSourceFile } from "./solution-checks.js";
import {
  checkDeclaredPath,
  error,
  findManifest,
  loadTask,
  readManifest,
  resolveContainedPath,
  type TaskFile,
  type TaskTransfer,
  type VerifyDiagnostic,
} from "./task-loader.js";

export type { VerifyDiagnostic } from "./task-loader.js";

const SECRET_LEAK_RE = /\b(?:oidea2|oides|oideb)_[A-Za-z0-9_-]{8,}\b/;
const LOCK_START_TOKEN = "@oide:locked-start";
const LOCK_END_TOKEN = "@oide:locked-end";
const COURSE_MANIFEST_NAMES = ["oide-course.yaml", "oide-course.yml", "oide-course.json"];

export interface TaskVerifyResult {
  readonly ok: boolean;
  readonly kind: "Task";
  readonly dirPath: string;
  readonly manifest?: OideTaskYamlV1;
  /** What `oide sync` sends; contains hidden tests, so it must not end up in any output. */
  readonly transfer?: TaskTransfer;
  readonly diagnostics: readonly VerifyDiagnostic[];
}

export interface CourseVerifyResult {
  readonly ok: boolean;
  readonly kind: "Course";
  readonly dirPath: string;
  readonly manifest?: OideCourseYamlV1;
  /** In the order of `oide-course.yaml`; complete if `ok`. */
  readonly taskResults: readonly TaskVerifyResult[];
  readonly diagnostics: readonly VerifyDiagnostic[];
}

/** Seeds of the databases declared in `oide-course.yaml`, keyed by database slug. */
type CourseDatabases = ReadonlyMap<string, readonly SqlDatasetSpec[]>;

export type PathVerifyResult = TaskVerifyResult | CourseVerifyResult;

function hasError(diagnostics: readonly VerifyDiagnostic[]): boolean {
  return diagnostics.some((d) => d.severity === "error");
}

function checkLockMarkers(filePath: string, content: string): VerifyDiagnostic[] {
  const diagnostics: VerifyDiagnostic[] = [];
  const report = (message: string): void => {
    diagnostics.push(error("UNBALANCED_LOCK_MARKERS", message, filePath));
  };
  let depth = 0;
  content.split(/\r?\n/).forEach((line, index) => {
    const hasStart = line.includes(LOCK_START_TOKEN);
    const hasEnd = line.includes(LOCK_END_TOKEN);
    if (hasStart && hasEnd) {
      report(`Zeile ${index + 1} enthält „${LOCK_START_TOKEN}“ und „${LOCK_END_TOKEN}“ zugleich.`);
    } else if (hasStart) {
      if (depth > 0) {
        report(`Zeile ${index + 1}: „${LOCK_START_TOKEN}“ steht in einem Bereich, der schon gesperrt ist.`);
      }
      depth += 1;
    } else if (hasEnd) {
      if (depth === 0) {
        report(`Zeile ${index + 1}: Zu „${LOCK_END_TOKEN}“ fehlt „${LOCK_START_TOKEN}“.`);
      } else {
        depth -= 1;
      }
    }
  });
  if (depth > 0) {
    report(`Zu „${LOCK_START_TOKEN}“ fehlt „${LOCK_END_TOKEN}“.`);
  }
  return diagnostics;
}

function checkSecrets(filePath: string, content: string): VerifyDiagnostic[] {
  const match = SECRET_LEAK_RE.exec(content);
  return match === null
    ? []
    : [
        error(
          "SECRET_LEAK_DETECTED",
          `Die Datei enthält einen Zugangsschlüssel (beginnt mit „${match[0].slice(0, 7)}“).`,
          filePath,
        ),
      ];
}

/** Like `mapTaskFilesToAssignment`, ignores upper and lower case. */
function isBelow(filePath: string, dir: string): boolean {
  const [inner, outer] = [filePath.toLowerCase(), dir.toLowerCase()];
  return outer === "." || inner === outer || inner.startsWith(`${outer}/`);
}

/** `./tests/` -> `tests`; the task directory itself is `.`. */
function normalizeDir(declared: string): string {
  return path.posix.normalize(declared.replaceAll("\\", "/")).replace(/(?<=.)\/$/, "").normalize("NFC");
}

/** Files of a directory without those that belong to an inner one. */
function filesBelow(
  files: readonly TaskFile[],
  dir: string,
  innerDirs: readonly string[] = [],
): TaskSourceFile[] {
  const nested = innerDirs.filter((inner) => inner !== dir && isBelow(inner, dir));
  return files
    .filter((f) => isBelow(f.path, dir) && !nested.some((inner) => isBelow(f.path, inner)))
    .map((f) => ({
      path: f.path,
      name: dir === "." ? f.path : f.path.slice(dir.length + 1),
      content: f.content,
    }));
}

/** Seeds a task is graded against: the course database (or the task's own seed) plus tier seeds. */
function collectSqlDatasets(
  files: readonly TaskFile[],
  manifest: OideTaskYamlV1,
  tierDirs: readonly string[],
  courseDatabases: CourseDatabases | undefined,
): readonly SqlDatasetSpec[] | undefined {
  const databaseSlug = manifest.runtime?.sql?.databaseSlug;
  const seedAt = (seedPath: string): readonly SqlDatasetSpec[] =>
    files
      .filter((f) => f.path === seedPath)
      .map((f) => ({ name: f.path, seedSql: f.content }));
  const courseSeeds =
    databaseSlug !== undefined ? (courseDatabases?.get(databaseSlug) ?? []) : [];
  const ownSeeds = [...seedAt("seed.sql"), ...seedAt("db/seed.sql")].slice(0, 1);
  const seeds = [
    ...(courseSeeds.length > 0 ? courseSeeds : ownSeeds),
    ...tierDirs.flatMap((dir) => seedAt(path.posix.join(dir, "seed.sql"))),
  ].filter(
    // The course database may be the seed of this very task.
    (seed, index, all) => all.findIndex((other) => other.seedSql === seed.seedSql) === index,
  );
  if (seeds.length === 0) {
    // Without a declared database the solution has to bring its own tables.
    return databaseSlug === undefined ? [{ name: "default", seedSql: "" }] : undefined;
  }
  return seeds;
}

/** Opens the documents of a task whose files are all in place, and runs its solution. */
function checkContents(
  manifest: OideTaskYamlV1,
  files: readonly TaskFile[],
  transfer: TaskTransfer,
  courseDatabases: CourseDatabases | undefined,
): VerifyDiagnostic[] {
  const tiers = (manifest.testing?.tiers ?? []).map((tier) => ({
    ...tier,
    root: normalizeDir(tier.dir),
  }));
  const wrong = (manifest.testing?.misconceptionChecks ?? []).map((check) => ({
    ...check,
    root: normalizeDir(check.dir),
  }));
  const toSource = ({ source, path: name, content }: TaskTransfer["files"][number]) => ({
    path: source,
    name,
    content,
  });
  const { solutionDir } = manifest.files;
  return checkTaskContents({
    manifest,
    starter: transfer.files.filter(({ mode }) => mode === "editable").map(toSource),
    readonlyFiles: transfer.files.filter(({ mode }) => mode === "readonly").map(toSource),
    hiddenFiles: transfer.files.filter(({ mode }) => mode === "hidden").map(toSource),
    solution:
      solutionDir !== undefined
        ? filesBelow(files, normalizeDir(solutionDir), wrong.map(({ root }) => root))
        : undefined,
    tiers: tiers.map(({ name, dir, root, visibleToStudents }) => {
      const mode = visibleToStudents ? "readonly" : "hidden";
      const inner = tiers.map((other) => other.root).filter((r) => r !== root && isBelow(r, root));
      return {
        name,
        dir,
        visibleToStudents,
        files: transfer.files
          .filter(
            (f) =>
              f.mode === mode &&
              isBelow(f.source, root) &&
              !inner.some((innerRoot) => isBelow(f.source, innerRoot)),
          )
          .map(toSource),
      };
    }),
    misconceptions: wrong.map(({ dir, mustFailTier, root }) => ({
      dir,
      mustFailTier,
      files: filesBelow(files, root),
    })),
    sqlDatasets: collectSqlDatasets(
      files,
      manifest,
      tiers.map(({ root }) => root),
      courseDatabases,
    ),
  });
}

/**
 * Verifies a single atomic task directory (`oide.yaml`): everything `loadTask` checks, references,
 * secret hygiene, balanced lock markers, and by opening and running the solution.
 */
export function verifyTaskDir(
  dirPath: string,
  courseDatabases?: CourseDatabases,
): TaskVerifyResult {
  const absDir = path.resolve(dirPath);
  const diagnostics: VerifyDiagnostic[] = [];
  const { manifest, manifestName, files = [], transfer } = loadTask(absDir, diagnostics);

  if (manifest !== undefined) {
    const { testing, runtime } = manifest;
    for (const { mustFailTier } of testing?.misconceptionChecks ?? []) {
      if (!testing?.tiers.some((tier) => tier.name === mustFailTier)) {
        diagnostics.push(
          error(
            "UNKNOWN_TEST_TIER",
            `Die Teststufe „${mustFailTier}“ aus mustFailTier gibt es nicht.`,
            manifestName,
          ),
        );
      }
    }
    const databaseSlug = runtime?.sql?.databaseSlug;
    // Slugs with a namespace point to databases outside the course.
    if (
      courseDatabases !== undefined &&
      databaseSlug !== undefined &&
      !databaseSlug.includes("/") &&
      !courseDatabases.has(databaseSlug)
    ) {
      diagnostics.push(
        error(
          "UNKNOWN_DATABASE",
          `Die Datenbank „${databaseSlug}“ aus databaseSlug steht nicht in oide-course.yaml.`,
          manifestName,
        ),
      );
    }
    if (runtime?.blocks !== undefined) {
      const validatedBlocks = validateBlocksPolicyConfig(runtime.blocks);
      if (!validatedBlocks.ok) {
        diagnostics.push(
          error("BLOCKS_POLICY_INVALID", validatedBlocks.reasonDe, manifestName),
        );
      }
    }
  }

  for (const file of files) {
    if (!file.content.includes("\0")) {
      diagnostics.push(
        ...checkSecrets(file.path, file.content),
        ...checkLockMarkers(file.path, file.content),
      );
    }
  }

  if (manifest !== undefined && transfer !== undefined) {
    try {
      diagnostics.push(...checkContents(manifest, files, transfer, courseDatabases));
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      diagnostics.push(
        error("SOLUTION_CHECK_CRASHED", `Die Prüfung der Lösung ist abgebrochen: ${detail}`),
      );
    }
  }

  return {
    ok: !hasError(diagnostics),
    kind: "Task",
    dirPath: absDir,
    ...(manifest !== undefined ? { manifest } : {}),
    ...(transfer !== undefined ? { transfer } : {}),
    diagnostics,
  };
}

/**
 * Verifies a course composition directory (`oide-course.yaml`), including strict path containment,
 * all referenced task directories, and `continueFromSlug` DAG cycles. `oide sync` accepts exactly
 * the courses that pass here.
 */
export function verifyCourseDir(dirPath: string): CourseVerifyResult {
  const absDir = path.resolve(dirPath);
  const diagnostics: VerifyDiagnostic[] = [];
  const taskResults: TaskVerifyResult[] = [];
  const result = (manifest?: OideCourseYamlV1): CourseVerifyResult => ({
    ok: !hasError(diagnostics),
    kind: "Course",
    dirPath: absDir,
    ...(manifest !== undefined ? { manifest } : {}),
    taskResults,
    diagnostics,
  });

  if (!existsSync(absDir) || !statSync(absDir).isDirectory()) {
    diagnostics.push(
      error("COURSE_DIR_NOT_FOUND", `Das Verzeichnis „${absDir}“ gibt es nicht.`),
    );
    return result();
  }
  const realCourseDir = realpathSync(absDir);
  const lookup = findManifest(realCourseDir, COURSE_MANIFEST_NAMES);
  if (lookup.status !== "found") {
    diagnostics.push(
      lookup.status === "forbidden"
        ? lookup.diagnostic
        : error("MANIFEST_NOT_FOUND", `In „${realCourseDir}“ fehlt die Datei oide-course.yaml.`),
    );
    return result();
  }
  const manifestName = path.basename(lookup.absPath);
  const parsed = readManifest(lookup.absPath, OideCourseYamlV1Schema, diagnostics);
  if (parsed === undefined) {
    return result();
  }
  const course = parsed as OideCourseYamlV1;

  const courseDatabases = new Map<string, readonly SqlDatasetSpec[]>();
  for (const { slug, sqlSeed, checkSqlSeed: checkSeed } of course.databases ?? []) {
    const seeds: SqlDatasetSpec[] = [];
    for (const seedPath of [sqlSeed, checkSeed]) {
      const seedAbs =
        seedPath !== undefined
          ? checkDeclaredPath(realCourseDir, seedPath, "file", diagnostics)
          : undefined;
      if (seedPath === undefined || seedAbs === undefined) continue;
      const seedSql = readFileSync(seedAbs, "utf8");
      const problem = checkSqlSeed(seedSql);
      if (problem !== undefined) {
        diagnostics.push(error("SQL_SEED_INVALID", problem, seedPath));
      } else {
        seeds.push({ name: seedPath, seedSql });
      }
    }
    courseDatabases.set(slug, seeds);
  }

  const taskSlugByPath = new Map<string, string>();
  const taskPathBySlug = new Map<string, string>();
  for (const { path: taskPath } of course.blocks.flatMap((block) => block.tasks)) {
    const taskName = path.posix.normalize(taskPath);
    const check = resolveContainedPath(realCourseDir, taskPath);
    if (!check.ok) {
      diagnostics.push(
        error(
          "PATH_TRAVERSAL_FORBIDDEN",
          `„${taskPath}“ führt aus dem Kursverzeichnis hinaus.`,
          taskName,
        ),
      );
      continue;
    }
    if (!existsSync(check.absPath) || !statSync(check.absPath).isDirectory()) {
      diagnostics.push(
        error("TASK_DIR_NOT_FOUND", "Dieses Aufgabenverzeichnis gibt es nicht.", taskName),
      );
      continue;
    }

    const task = verifyTaskDir(check.absPath, courseDatabases);
    taskResults.push(task);
    for (const diagnostic of task.diagnostics) {
      diagnostics.push({
        ...diagnostic,
        filePath: path.posix.join(taskPath, diagnostic.filePath ?? ""),
      });
    }
    if (task.manifest !== undefined) {
      const { slug } = task.manifest;
      const otherPath = taskPathBySlug.get(slug);
      if (otherPath !== undefined) {
        diagnostics.push(
          error(
            "DUPLICATE_TASK_SLUG",
            `Die Kennung „${slug}“ hat schon die Aufgabe in „${otherPath}“.`,
            taskName,
          ),
        );
      }
      taskPathBySlug.set(slug, taskPath);
      taskSlugByPath.set(taskPath, slug);
    }
  }

  // Slugs of unreadable tasks are unknown, so references can only be judged once all tasks loaded.
  const entries = course.blocks.flatMap((block) => block.tasks);
  if (entries.every((entry) => taskSlugByPath.has(entry.path))) {
    for (const { continueFromSlug } of entries) {
      if (continueFromSlug !== undefined && !taskPathBySlug.has(continueFromSlug)) {
        diagnostics.push(
          error(
            "CONTINUE_FROM_UNKNOWN",
            `Die Aufgabe „${continueFromSlug}“ aus continueFromSlug gibt es im Kurs nicht.`,
            manifestName,
          ),
        );
      }
    }
  }
  for (const violation of validateOideCourseInvariants(course, taskSlugByPath)) {
    diagnostics.push(error(violation.code, violation.message, manifestName));
  }
  diagnostics.push(...checkSecrets(manifestName, readFileSync(lookup.absPath, "utf8")));
  return result(course);
}

/**
 * Auto-detects whether `targetPath` is a Course directory (`oide-course.yaml`)
 * or a Task directory (`oide.yaml`) and runs the corresponding verifier.
 */
export function verifyPath(targetPath: string): PathVerifyResult {
  const absDir = path.resolve(targetPath);
  return findManifest(absDir, COURSE_MANIFEST_NAMES).status === "not_found"
    ? verifyTaskDir(absDir)
    : verifyCourseDir(absDir);
}

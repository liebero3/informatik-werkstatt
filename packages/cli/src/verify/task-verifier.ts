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
import { gradeSqlEquivalence } from "@oide/sql-engine";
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

function collectFilesRecursive(
  dirPath: string,
  realBase: string,
  diagnostics: VerifyDiagnostic[],
  out: string[] = [],
): string[] {
  if (!existsSync(dirPath)) {
    return out;
  }
  const entries = readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === "node_modules") {
      continue;
    }
    const full = path.join(dirPath, entry.name);
    if (entry.isSymbolicLink()) {
      let realTarget: string;
      try {
        realTarget = realpathSync(full);
      } catch {
        continue;
      }
      if (!isWithinBase(realBase, realTarget)) {
        diagnostics.push({
          severity: "error",
          code: "PATH_TRAVERSAL_FORBIDDEN",
          message: `Symlink '${path.relative(realBase, full)}' escapes task directory.`,
          filePath: path.relative(realBase, full),
        });
        continue;
      }
      const st = statSync(realTarget);
      if (st.isDirectory()) {
        collectFilesRecursive(realTarget, realBase, diagnostics, out);
      } else if (st.isFile()) {
        out.push(realTarget);
      }
      continue;
    }
    if (entry.isDirectory()) {
      collectFilesRecursive(full, realBase, diagnostics, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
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

function scanDirectoryHygiene(dirPath: string): VerifyDiagnostic[] {
  const diagnostics: VerifyDiagnostic[] = [];
  const realBase = existsSync(dirPath) ? realpathSync(dirPath) : dirPath;
  const files = collectFilesRecursive(dirPath, realBase, diagnostics);

  for (const fullPath of files) {
    const relPath = path.relative(realBase, fullPath);
    let content: string;
    try {
      const buf = readFileSync(fullPath);
      if (buf.includes(0)) {
        continue;
      }
      content = buf.toString("utf8");
    } catch {
      continue;
    }

    const secretMatch = SECRET_LEAK_RE.exec(content);
    if (secretMatch !== null) {
      diagnostics.push({
        severity: "error",
        code: "SECRET_LEAK_DETECTED",
        message: `Hardcoded OIDE credential token detected (prefix '${secretMatch[0].slice(0, 7)}...').`,
        filePath: relPath,
      });
    }

    diagnostics.push(...checkLockMarkers(relPath, content));
  }

  return diagnostics;
}

function findFirstSqlFile(dirPath: string, realBase: string): string | null {
  const dummyDiags: VerifyDiagnostic[] = [];
  const files = collectFilesRecursive(dirPath, realBase, dummyDiags).filter((f) =>
    f.toLowerCase().endsWith(".sql"),
  );
  files.sort();
  return files[0] ?? null;
}

function runInProcessSqlVerification(
  dirPath: string,
  manifest: OideTaskYamlV1,
): VerifyDiagnostic[] {
  if (manifest.module !== "sql" || manifest.files.solutionDir === undefined) {
    return [];
  }

  const solutionCheck = resolveContainedPath(dirPath, manifest.files.solutionDir);
  if (!solutionCheck.ok || !existsSync(solutionCheck.absPath)) {
    return [];
  }

  const realBase = realpathSync(dirPath);
  const solutionSqlPath = findFirstSqlFile(solutionCheck.absPath, realBase);
  if (solutionSqlPath === null) {
    return [];
  }

  const seedCandidates: string[] = [
    path.join(dirPath, "seed.sql"),
    path.join(dirPath, "db", "seed.sql"),
  ];
  for (const tier of manifest.testing?.tiers ?? []) {
    const tierCheck = resolveContainedPath(dirPath, tier.dir);
    if (tierCheck.ok) {
      seedCandidates.push(path.join(tierCheck.absPath, "seed.sql"));
    }
  }
  const seedPath = seedCandidates.find(
    (p) => existsSync(p) && statSync(p).isFile(),
  );
  const seedSql = seedPath !== undefined ? readFileSync(seedPath, "utf8") : "";
  const solutionSql = readFileSync(solutionSqlPath, "utf8");

  const report = gradeSqlEquivalence({
    referenceSql: solutionSql,
    studentSql: solutionSql,
    datasets: [{ name: "default", seedSql }],
    filePath: path.relative(realBase, solutionSqlPath),
  });

  if (!report.passed) {
    const detail =
      report.datasets[0]?.messageDe ??
      report.diagnostics[0]?.messageDe ??
      "SQL verification failed";
    return [
      {
        severity: "error",
        code: "SQL_SOLUTION_VERIFICATION_FAILED",
        message: `In-process SQL solution verification failed: ${detail}`,
        filePath: path.relative(realBase, solutionSqlPath),
      },
    ];
  }

  return [];
}

/**
 * Verifies a single atomic task directory (`oide.yaml`), checking schema,
 * safety invariants, strict path containment, secret hygiene, balanced lock
 * markers, and in-process SQL.
 */
export function verifyTaskDir(dirPath: string): TaskVerifyResult {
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

  // Strict path containment checks on ALL referenced task paths.
  const starterCheck = resolveContainedPath(absDir, manifest.files.starterDir);
  if (!starterCheck.ok) {
    diagnostics.push({
      severity: "error",
      code: "PATH_TRAVERSAL_FORBIDDEN",
      message: starterCheck.reason,
      filePath: manifest.files.starterDir,
    });
  } else if (!existsSync(starterCheck.absPath)) {
    diagnostics.push({
      severity: "error",
      code: "STARTER_DIR_MISSING",
      message: `Declared starterDir '${manifest.files.starterDir}' does not exist.`,
      filePath: manifest.files.starterDir,
    });
  }

  if (manifest.files.solutionDir !== undefined) {
    const solCheck = resolveContainedPath(absDir, manifest.files.solutionDir);
    if (!solCheck.ok) {
      diagnostics.push({
        severity: "error",
        code: "PATH_TRAVERSAL_FORBIDDEN",
        message: solCheck.reason,
        filePath: manifest.files.solutionDir,
      });
    } else if (!existsSync(solCheck.absPath)) {
      diagnostics.push({
        severity: "error",
        code: "SOLUTION_DIR_MISSING",
        message: `Declared solutionDir '${manifest.files.solutionDir}' does not exist.`,
        filePath: manifest.files.solutionDir,
      });
    }
  }

  const extraOptionalPaths: Array<string | undefined> = [
    manifest.files.statement,
    manifest.exam?.variantBDir,
    ...(manifest.testing?.tiers.map((t) => t.dir) ?? []),
    ...(manifest.testing?.misconceptionChecks?.map((m) => m.dir) ?? []),
  ];
  for (const relPath of extraOptionalPaths) {
    if (relPath === undefined) continue;
    const check = resolveContainedPath(absDir, relPath);
    if (!check.ok) {
      diagnostics.push({
        severity: "error",
        code: "PATH_TRAVERSAL_FORBIDDEN",
        message: check.reason,
        filePath: relPath,
      });
    }
  }

  // Hygiene checks: hardcoded secrets, symlink containment & balanced lock markers.
  diagnostics.push(...scanDirectoryHygiene(absDir));

  // In-process SQL verification when module === "sql".
  diagnostics.push(...runInProcessSqlVerification(absDir, manifest));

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

  // Strict path containment on course database seed paths.
  for (const dbSpec of course.databases ?? []) {
    for (const seedRel of [dbSpec.sqlSeed, dbSpec.checkSqlSeed]) {
      if (seedRel === undefined) continue;
      const check = resolveContainedPath(absDir, seedRel);
      if (!check.ok) {
        diagnostics.push({
          severity: "error",
          code: "PATH_TRAVERSAL_FORBIDDEN",
          message: check.reason,
          filePath: seedRel,
        });
      }
    }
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

      const res = verifyTaskDir(taskCheck.absPath);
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

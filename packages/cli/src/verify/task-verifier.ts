import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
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

function collectFilesRecursive(dirPath: string, out: string[] = []): string[] {
  if (!existsSync(dirPath)) {
    return out;
  }
  const entries = readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === "node_modules") {
      continue;
    }
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(full, out);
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
  const files = collectFilesRecursive(dirPath);

  for (const fullPath of files) {
    const relPath = path.relative(dirPath, fullPath);
    let content: string;
    try {
      const buf = readFileSync(fullPath);
      // Skip binary files containing NUL bytes.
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

function findFirstSqlFile(dirPath: string): string | null {
  const files = collectFilesRecursive(dirPath).filter((f) =>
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

  const solutionAbs = path.resolve(dirPath, manifest.files.solutionDir);
  if (!existsSync(solutionAbs)) {
    return [];
  }

  const solutionSqlPath = findFirstSqlFile(solutionAbs);
  if (solutionSqlPath === null) {
    return [];
  }

  // Locate optional seed.sql in task dir or testing tier dirs.
  const seedCandidates = [
    path.join(dirPath, "seed.sql"),
    path.join(dirPath, "db", "seed.sql"),
    ...(manifest.testing?.tiers.map((t) =>
      path.resolve(dirPath, t.dir, "seed.sql"),
    ) ?? []),
  ];
  const seedPath = seedCandidates.find(
    (p) => existsSync(p) && statSync(p).isFile(),
  );
  const seedSql = seedPath !== undefined ? readFileSync(seedPath, "utf8") : "";
  const solutionSql = readFileSync(solutionSqlPath, "utf8");

  const report = gradeSqlEquivalence({
    referenceSql: solutionSql,
    studentSql: solutionSql,
    datasets: [{ name: "default", seedSql }],
    filePath: path.relative(dirPath, solutionSqlPath),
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
        filePath: path.relative(dirPath, solutionSqlPath),
      },
    ];
  }

  return [];
}

/**
 * Verifies a single atomic task directory (`oide.yaml`), checking schema,
 * safety invariants, secret hygiene, balanced lock markers, and in-process SQL.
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

  // Verify declared starter/solution directories exist.
  const starterAbs = path.resolve(absDir, manifest.files.starterDir);
  if (!existsSync(starterAbs)) {
    diagnostics.push({
      severity: "error",
      code: "STARTER_DIR_MISSING",
      message: `Declared starterDir '${manifest.files.starterDir}' does not exist.`,
      filePath: manifest.files.starterDir,
    });
  }
  if (manifest.files.solutionDir !== undefined) {
    const solutionAbs = path.resolve(absDir, manifest.files.solutionDir);
    if (!existsSync(solutionAbs)) {
      diagnostics.push({
        severity: "error",
        code: "SOLUTION_DIR_MISSING",
        message: `Declared solutionDir '${manifest.files.solutionDir}' does not exist.`,
        filePath: manifest.files.solutionDir,
      });
    }
  }

  // Hygiene checks: hardcoded secrets & balanced @oide:locked-start / @oide:locked-end markers.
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
 * Verifies a course composition directory (`oide-course.yaml`), including all
 * referenced task directories and `continueFromSlug` DAG cycle checks.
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
  const taskSlugByPath = new Map<string, string>();

  for (const block of course.blocks) {
    for (const entry of block.tasks) {
      const taskAbs = path.resolve(absDir, entry.path);
      const res = verifyTaskDir(taskAbs);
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

  // Check course manifest itself for secret leaks.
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

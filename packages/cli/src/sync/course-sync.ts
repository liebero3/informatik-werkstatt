import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { CanonicalSlugSchema, Value } from "@oide/contracts";
import {
  OideCourseYamlV1Schema,
  OideTaskYamlV1Schema,
  validateOideCourseInvariants,
  validateOideTaskInvariants,
  type OideCourseYamlV1,
  type OideTaskYamlV1,
} from "@oide/contracts/oide-yaml";
import { parseYamlSubset } from "../verify/yaml-parser.js";
import {
  resolveContainedPath,
  verifyCourseDir,
  type VerifyDiagnostic,
} from "../verify/task-verifier.js";
import type { FetchLike } from "../mcp/stdio-server.js";

export const MAX_SYNC_FILES = 500;
export const MAX_SYNC_FILE_BYTES = 1 * 1024 * 1024; // 1 MiB
export const MAX_SYNC_TOTAL_BYTES = 16 * 1024 * 1024; // 16 MiB
const MAX_BASE64_CHARS_PER_FILE = Math.ceil((MAX_SYNC_FILE_BYTES * 4) / 3) + 4;

export interface CourseSyncFileEntry {
  readonly relativePath: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly contentBase64: string;
}

export interface CourseSyncTaskPlan {
  readonly blockSlug: string;
  readonly blockTitle: string;
  readonly taskSlug: string;
  readonly taskTitle: string;
  readonly module: OideTaskYamlV1["module"];
  readonly relativeDir: string;
  readonly continueFromSlug?: string;
  readonly taskSha256: string;
  readonly files: readonly CourseSyncFileEntry[];
}

export interface CourseSyncPlan {
  readonly courseSlug: string;
  readonly courseTitle: string;
  readonly schoolYear: string;
  readonly gradeBand: OideCourseYamlV1["gradeBand"];
  readonly courseDir: string;
  readonly planSha256: string;
  readonly tasks: readonly CourseSyncTaskPlan[];
}

export interface CourseSyncPlanResult {
  readonly ok: boolean;
  readonly plan?: CourseSyncPlan;
  readonly diagnostics: readonly VerifyDiagnostic[];
}

export interface ExecuteCourseSyncOptions {
  readonly courseDir: string;
  readonly apiUrl?: string;
  readonly agentToken?: string;
  readonly dryRun?: boolean;
}

export interface ExecuteCourseSyncResult {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly plan?: CourseSyncPlan;
  readonly remoteStatus?: number;
  readonly syncedTaskCount: number;
  readonly diagnostics: readonly VerifyDiagnostic[];
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

export interface ExecuteCoursePullOptions {
  readonly courseSlug: string;
  readonly outDir: string;
  readonly apiUrl: string;
  readonly agentToken: string;
}

export interface ExecuteCoursePullResult {
  readonly ok: boolean;
  readonly courseSlug: string;
  readonly outDir: string;
  readonly writtenFiles: readonly string[];
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

interface PullBundleFileWire {
  readonly path: string;
  readonly content?: string;
  readonly contentBase64?: string;
}

interface PullBundleWire {
  readonly courseSlug?: string;
  readonly files?: readonly PullBundleFileWire[];
}

type ManifestLookupResult =
  | { readonly status: "found"; readonly absPath: string }
  | { readonly status: "not_found" }
  | { readonly status: "forbidden"; readonly fileName: string; readonly reason: string };

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function toPosixRelative(baseDir: string, absPath: string): string {
  return path.relative(baseDir, absPath).split(path.sep).join("/");
}

function isWithinRealBase(realBase: string, realTarget: string): boolean {
  const rel = path.relative(realBase, realTarget);
  return (
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

/**
 * Finds a manifest file inside `dirPath` while strictly verifying that any symlinked
 * manifest resolves inside `realBase` (rejecting escaping or broken symlinks).
 */
function findContainedManifest(
  dirPath: string,
  realBase: string,
  candidates: readonly string[],
): ManifestLookupResult {
  for (const name of candidates) {
    const full = path.join(dirPath, name);
    let lst;
    try {
      lst = lstatSync(full);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        continue;
      }
      return {
        status: "forbidden",
        fileName: name,
        reason: `Unable to inspect manifest '${name}'.`,
      };
    }

    if (lst.isSymbolicLink()) {
      let realTarget: string;
      try {
        realTarget = realpathSync(full);
      } catch {
        return {
          status: "forbidden",
          fileName: name,
          reason: `Manifest '${name}' is a broken symlink.`,
        };
      }
      if (!isWithinRealBase(realBase, realTarget)) {
        return {
          status: "forbidden",
          fileName: name,
          reason: `Manifest '${name}' symlink escapes directory boundary.`,
        };
      }
      if (statSync(realTarget).isFile()) {
        return { status: "found", absPath: realTarget };
      }
      continue;
    }

    if (lst.isFile()) {
      return { status: "found", absPath: full };
    }
  }
  return { status: "not_found" };
}

function collectContainedFiles(
  startDir: string,
  realBase: string,
  diagnostics: VerifyDiagnostic[],
  visitedRealDirs: Set<string>,
  out: string[] = [],
): string[] {
  if (!existsSync(startDir)) {
    return out;
  }
  const entries = readdirSync(startDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === "node_modules") {
      continue;
    }
    if (out.length > MAX_SYNC_FILES) {
      return out;
    }

    const full = path.join(startDir, entry.name);
    if (entry.isSymbolicLink()) {
      let realTarget: string;
      try {
        realTarget = realpathSync(full);
      } catch {
        diagnostics.push({
          severity: "error",
          code: "BROKEN_SYMLINK",
          message: `Broken symlink '${toPosixRelative(realBase, full)}'.`,
          filePath: toPosixRelative(realBase, full),
        });
        continue;
      }
      if (!isWithinRealBase(realBase, realTarget)) {
        diagnostics.push({
          severity: "error",
          code: "PATH_TRAVERSAL_FORBIDDEN",
          message: `Symlink '${toPosixRelative(realBase, full)}' escapes directory boundary.`,
          filePath: toPosixRelative(realBase, full),
        });
        continue;
      }
      const st = statSync(realTarget);
      if (st.isDirectory()) {
        if (visitedRealDirs.has(realTarget)) {
          diagnostics.push({
            severity: "error",
            code: "SYMLINK_CYCLE_DETECTED",
            message: `Directory symlink cycle detected at '${toPosixRelative(realBase, full)}'.`,
            filePath: toPosixRelative(realBase, full),
          });
          continue;
        }
        visitedRealDirs.add(realTarget);
        collectContainedFiles(realTarget, realBase, diagnostics, visitedRealDirs, out);
      } else if (st.isFile()) {
        out.push(realTarget);
      }
      continue;
    }

    if (entry.isDirectory()) {
      const realSubDir = realpathSync(full);
      if (visitedRealDirs.has(realSubDir)) {
        diagnostics.push({
          severity: "error",
          code: "SYMLINK_CYCLE_DETECTED",
          message: `Directory cycle detected at '${toPosixRelative(realBase, full)}'.`,
          filePath: toPosixRelative(realBase, full),
        });
        continue;
      }
      visitedRealDirs.add(realSubDir);
      collectContainedFiles(full, realBase, diagnostics, visitedRealDirs, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Strictly validates an Agent-API base URL:
 * - Only `https:` and `http:` schemes are permitted
 * - Rejects embedded credentials (`username`/`password`), query strings, and fragments
 */
export function validateApiUrl(
  rawUrl: string,
): { readonly ok: true; readonly normalizedBaseUrl: string } | { readonly ok: false; readonly reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return {
      ok: false,
      reason: `Invalid --api URL '${rawUrl}'.`,
    };
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return {
      ok: false,
      reason: `Unsupported --api URL scheme '${parsed.protocol}' (only http: and https: are allowed).`,
    };
  }

  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return {
      ok: false,
      reason: "Embedded credentials in --api URL are forbidden.",
    };
  }

  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    return {
      ok: false,
      reason: "Query strings and fragments in --api URL are forbidden.",
    };
  }

  return {
    ok: true,
    normalizedBaseUrl: parsed.href.replace(/\/+$/, ""),
  };
}

function redactToken(text: string, token?: string): string {
  let out = text;
  if (token !== undefined && token.length >= 6) {
    out = out.split(token).join("[REDACTED]");
  }
  return out.replace(/\b(?:oidea2|oides|oideb)_[A-Za-z0-9_-]{6,}\b/g, "[REDACTED]");
}

function defaultFetch(
  input: string,
  init?: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
  },
) {
  return fetch(input, init);
}

/**
 * Validates that a relative path from an untrusted remote pull response cannot
 * escape `outAbsDir`:
 * - Rejects `..`, `.`, leading `/` or `\`, NUL bytes, Windows drive prefixes
 * - Walks EVERY path component below `outAbsDir` with `lstatSync` (catching `ENOENT` only)
 *   so pre-existing symlinks — including DANGLING symlinks — along the prefix or at the
 *   target file are unconditionally rejected!
 */
export function validatePullRelativePath(
  outAbsDir: string,
  rawRelPath: string,
): { readonly ok: true; readonly absPath: string; readonly normalizedRel: string } | { readonly ok: false; readonly reason: string } {
  if (
    typeof rawRelPath !== "string" ||
    rawRelPath.length === 0 ||
    rawRelPath.includes("\0") ||
    rawRelPath.startsWith("/") ||
    rawRelPath.startsWith("\\") ||
    /^[A-Za-z]:/.test(rawRelPath)
  ) {
    return {
      ok: false,
      reason: `Unsafe remote path '${String(rawRelPath)}' rejected.`,
    };
  }

  const segments = rawRelPath.split(/[\\/]+/);
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") {
      return {
        ok: false,
        reason: `Path traversal segment in remote path '${rawRelPath}' rejected.`,
      };
    }
  }

  const normalizedRel = segments.join("/");
  const contained = resolveContainedPath(outAbsDir, normalizedRel);
  if (!contained.ok) {
    return { ok: false, reason: contained.reason };
  }

  // Walk every component below outAbsDir with lstatSync so dangling symlinks are caught.
  let current = outAbsDir;
  for (let i = 0; i < segments.length; i += 1) {
    current = path.join(current, segments[i]!);
    try {
      const st = lstatSync(current);
      if (st.isSymbolicLink()) {
        return {
          ok: false,
          reason: `Symlink detected at '${segments.slice(0, i + 1).join("/")}' inside output directory.`,
        };
      }
      if (i < segments.length - 1 && !st.isDirectory()) {
        return {
          ok: false,
          reason: `Non-directory component '${segments.slice(0, i + 1).join("/")}' in output path.`,
        };
      }
      if (i === segments.length - 1 && st.isDirectory()) {
        return {
          ok: false,
          reason: `Destination path '${normalizedRel}' is an existing directory.`,
        };
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        // Remaining deeper components do not exist yet; safe to stop walking.
        break;
      }
      return {
        ok: false,
        reason: `Unable to inspect output path '${normalizedRel}'.`,
      };
    }
  }

  return {
    ok: true,
    absPath: contained.absPath,
    normalizedRel,
  };
}

/**
 * Plans a deterministic Course-as-Code sync from `courseDir`:
 * - Parses `oide-course.yaml` + every referenced `oide.yaml` with the prototype-safe YAML parser
 * - Enforces strict `realpathSync` containment (rejects `..`, escaping manifest/file symlinks & dir cycles)
 * - Enforces hard file-count (500), single-file-size (1 MiB), and total-size (16 MiB) limits
 * - Validates canonical slugs (`CanonicalSlugSchema`) & schema invariants
 * - Requires the course to pass `oide verify` (declared paths, references, solutions)
 * - Computes deterministic SHA-256 content hashes for every file, task, and the overall plan
 */
export function planCourseSync(courseDir: string): CourseSyncPlanResult {
  const absCourseDir = path.resolve(courseDir);
  const diagnostics: VerifyDiagnostic[] = [];

  if (!existsSync(absCourseDir) || !statSync(absCourseDir).isDirectory()) {
    diagnostics.push({
      severity: "error",
      code: "COURSE_DIR_NOT_FOUND",
      message: `Course directory '${absCourseDir}' does not exist.`,
    });
    return { ok: false, diagnostics };
  }

  const realCourseDir = realpathSync(absCourseDir);
  const courseManifestLookup = findContainedManifest(
    realCourseDir,
    realCourseDir,
    ["oide-course.yaml", "oide-course.yml", "oide-course.json"],
  );
  if (courseManifestLookup.status === "forbidden") {
    diagnostics.push({
      severity: "error",
      code: "PATH_TRAVERSAL_FORBIDDEN",
      message: courseManifestLookup.reason,
      filePath: courseManifestLookup.fileName,
    });
    return { ok: false, diagnostics };
  }
  if (courseManifestLookup.status === "not_found") {
    diagnostics.push({
      severity: "error",
      code: "MANIFEST_NOT_FOUND",
      message: `No oide-course.yaml manifest found in '${realCourseDir}'.`,
    });
    return { ok: false, diagnostics };
  }

  const courseManifestPath = courseManifestLookup.absPath;

  let parsedCourse: unknown;
  try {
    parsedCourse = parseYamlSubset(readFileSync(courseManifestPath, "utf8"));
  } catch (err: unknown) {
    diagnostics.push({
      severity: "error",
      code: "YAML_PARSE_ERROR",
      message: err instanceof Error ? err.message : String(err),
      filePath: path.basename(courseManifestPath),
    });
    return { ok: false, diagnostics };
  }

  if (!Value.Check(OideCourseYamlV1Schema, parsedCourse)) {
    for (const err of Value.Errors(OideCourseYamlV1Schema, parsedCourse)) {
      diagnostics.push({
        severity: "error",
        code: "SCHEMA_VALIDATION_ERROR",
        message: `${err.instancePath || "/"}: ${err.message}`,
        filePath: path.basename(courseManifestPath),
      });
    }
    return { ok: false, diagnostics };
  }

  const course = parsedCourse;
  if (!Value.Check(CanonicalSlugSchema, course.slug)) {
    diagnostics.push({
      severity: "error",
      code: "INVALID_CANONICAL_SLUG",
      message: `Course slug '${course.slug}' is not a valid canonical slug.`,
      filePath: path.basename(courseManifestPath),
    });
  }

  const taskSlugByPath = new Map<string, string>();
  const taskPlans: CourseSyncTaskPlan[] = [];
  let totalFiles = 0;
  let totalBytes = 0;

  for (const block of course.blocks) {
    for (const entry of block.tasks) {
      const taskCheck = resolveContainedPath(realCourseDir, entry.path);
      if (!taskCheck.ok) {
        diagnostics.push({
          severity: "error",
          code: "PATH_TRAVERSAL_FORBIDDEN",
          message: taskCheck.reason,
          filePath: entry.path,
        });
        continue;
      }

      if (!existsSync(taskCheck.absPath) || !statSync(taskCheck.absPath).isDirectory()) {
        diagnostics.push({
          severity: "error",
          code: "TASK_DIR_NOT_FOUND",
          message: `Task directory '${entry.path}' does not exist.`,
          filePath: entry.path,
        });
        continue;
      }

      const realTaskDir = realpathSync(taskCheck.absPath);
      if (!isWithinRealBase(realCourseDir, realTaskDir)) {
        diagnostics.push({
          severity: "error",
          code: "PATH_TRAVERSAL_FORBIDDEN",
          message: `Task directory '${entry.path}' resolves outside course directory via symlink.`,
          filePath: entry.path,
        });
        continue;
      }

      const taskManifestLookup = findContainedManifest(
        realTaskDir,
        realTaskDir,
        ["oide.yaml", "oide.yml", "oide.json"],
      );
      if (taskManifestLookup.status === "forbidden") {
        diagnostics.push({
          severity: "error",
          code: "PATH_TRAVERSAL_FORBIDDEN",
          message: taskManifestLookup.reason,
          filePath: path.posix.join(entry.path, taskManifestLookup.fileName),
        });
        continue;
      }
      if (taskManifestLookup.status === "not_found") {
        diagnostics.push({
          severity: "error",
          code: "MANIFEST_NOT_FOUND",
          message: `No oide.yaml manifest found in '${entry.path}'.`,
          filePath: entry.path,
        });
        continue;
      }
      const taskManifestPath = taskManifestLookup.absPath;

      let parsedTask: unknown;
      try {
        parsedTask = parseYamlSubset(readFileSync(taskManifestPath, "utf8"));
      } catch (err: unknown) {
        diagnostics.push({
          severity: "error",
          code: "YAML_PARSE_ERROR",
          message: err instanceof Error ? err.message : String(err),
          filePath: path.posix.join(entry.path, path.basename(taskManifestPath)),
        });
        continue;
      }

      if (!Value.Check(OideTaskYamlV1Schema, parsedTask)) {
        for (const err of Value.Errors(OideTaskYamlV1Schema, parsedTask)) {
          diagnostics.push({
            severity: "error",
            code: "SCHEMA_VALIDATION_ERROR",
            message: `${err.instancePath || "/"}: ${err.message}`,
            filePath: path.posix.join(entry.path, path.basename(taskManifestPath)),
          });
        }
        continue;
      }

      const task = parsedTask;
      if (!Value.Check(CanonicalSlugSchema, task.slug)) {
        diagnostics.push({
          severity: "error",
          code: "INVALID_CANONICAL_SLUG",
          message: `Task slug '${task.slug}' is not a valid canonical slug.`,
          filePath: path.posix.join(entry.path, path.basename(taskManifestPath)),
        });
      }

      for (const violation of validateOideTaskInvariants(task)) {
        diagnostics.push({
          severity: "error",
          code: violation.code,
          message: violation.message,
          filePath: path.posix.join(entry.path, path.basename(taskManifestPath)),
        });
      }

      taskSlugByPath.set(entry.path, task.slug);

      // Verify declared starter/statement/test paths stay inside taskDir
      const declaredRelPaths: Array<string | undefined> = [
        task.files.starterDir,
        task.files.solutionDir,
        task.files.statement,
        ...(task.testing?.tiers.map((t) => t.dir) ?? []),
      ];
      for (const rel of declaredRelPaths) {
        if (rel === undefined) continue;
        const check = resolveContainedPath(realTaskDir, rel);
        if (!check.ok) {
          diagnostics.push({
            severity: "error",
            code: "PATH_TRAVERSAL_FORBIDDEN",
            message: check.reason,
            filePath: path.posix.join(entry.path, rel),
          });
        }
      }

      // Collect all contained files in taskDir (rejects escaping symlinks & dir cycles)
      const taskDiags: VerifyDiagnostic[] = [];
      const visitedRealDirs = new Set<string>([realTaskDir]);
      const absFiles = collectContainedFiles(
        realTaskDir,
        realTaskDir,
        taskDiags,
        visitedRealDirs,
      );
      for (const d of taskDiags) {
        diagnostics.push({
          ...d,
          filePath:
            d.filePath !== undefined
              ? path.posix.join(entry.path, d.filePath)
              : entry.path,
        });
      }

      const fileEntries: CourseSyncFileEntry[] = [];
      for (const absFile of absFiles) {
        const relPosix = toPosixRelative(realTaskDir, absFile);
        totalFiles += 1;
        if (totalFiles > MAX_SYNC_FILES) {
          diagnostics.push({
            severity: "error",
            code: "FILE_COUNT_LIMIT_EXCEEDED",
            message: `Course exceeds maximum allowed file count (${MAX_SYNC_FILES}).`,
            filePath: path.posix.join(entry.path, relPosix),
          });
          break;
        }

        const sizeBytes = statSync(absFile).size;
        if (sizeBytes > MAX_SYNC_FILE_BYTES) {
          diagnostics.push({
            severity: "error",
            code: "FILE_SIZE_LIMIT_EXCEEDED",
            message: `File '${relPosix}' (${sizeBytes} bytes) exceeds max file size (${MAX_SYNC_FILE_BYTES} bytes).`,
            filePath: path.posix.join(entry.path, relPosix),
          });
          continue;
        }

        totalBytes += sizeBytes;
        if (totalBytes > MAX_SYNC_TOTAL_BYTES) {
          diagnostics.push({
            severity: "error",
            code: "TOTAL_SIZE_LIMIT_EXCEEDED",
            message: `Course bundle exceeds maximum total size (${MAX_SYNC_TOTAL_BYTES} bytes).`,
            filePath: path.posix.join(entry.path, relPosix),
          });
          break;
        }

        const buf = readFileSync(absFile);
        fileEntries.push({
          relativePath: relPosix,
          sha256: sha256Hex(buf),
          sizeBytes: buf.byteLength,
          contentBase64: buf.toString("base64"),
        });
      }

      fileEntries.sort((a, b) => a.relativePath.localeCompare(b.relativePath));

      const taskHashInput = JSON.stringify({
        slug: task.slug,
        title: task.title,
        module: task.module,
        files: fileEntries.map((f) => ({
          path: f.relativePath,
          sha256: f.sha256,
        })),
      });

      taskPlans.push({
        blockSlug: block.slug,
        blockTitle: block.title,
        taskSlug: task.slug,
        taskTitle: task.title,
        module: task.module,
        relativeDir: toPosixRelative(realCourseDir, realTaskDir),
        ...(entry.continueFromSlug !== undefined
          ? { continueFromSlug: entry.continueFromSlug }
          : {}),
        taskSha256: sha256Hex(taskHashInput),
        files: fileEntries,
      });
    }
  }

  for (const violation of validateOideCourseInvariants(course, taskSlugByPath)) {
    diagnostics.push({
      severity: "error",
      code: violation.code,
      message: violation.message,
      filePath: path.basename(courseManifestPath),
    });
  }

  // The full check reads and runs the course, so containment and size limits have to hold first.
  if (!diagnostics.some((d) => d.severity === "error")) {
    diagnostics.push(...verifyCourseDir(realCourseDir).diagnostics);
  }
  if (diagnostics.some((d) => d.severity === "error")) {
    return { ok: false, diagnostics };
  }

  const planHashInput = JSON.stringify({
    courseSlug: course.slug,
    courseTitle: course.title,
    schoolYear: course.schoolYear,
    gradeBand: course.gradeBand,
    tasks: taskPlans.map((t) => ({
      blockSlug: t.blockSlug,
      taskSlug: t.taskSlug,
      taskSha256: t.taskSha256,
    })),
  });

  return {
    ok: true,
    plan: {
      courseSlug: course.slug,
      courseTitle: course.title,
      schoolYear: course.schoolYear,
      gradeBand: course.gradeBand,
      courseDir: realCourseDir,
      planSha256: sha256Hex(planHashInput),
      tasks: taskPlans,
    },
    diagnostics,
  };
}

/**
 * Executes a Course-as-Code sync against the Agent-API 2.0 endpoint.
 * In `--dry-run` mode, computes the deterministic sync plan without any HTTP writes.
 * Strictly validates `--api` URL and redacts credentials before any error truncation.
 */
export async function executeCourseSync(
  options: ExecuteCourseSyncOptions,
  fetchImpl: FetchLike = defaultFetch,
): Promise<ExecuteCourseSyncResult> {
  const dryRun = options.dryRun === true;
  const planResult = planCourseSync(options.courseDir);

  if (!planResult.ok || planResult.plan === undefined) {
    return {
      ok: false,
      dryRun,
      syncedTaskCount: 0,
      diagnostics: planResult.diagnostics,
      errorCode: "SYNC_PLAN_FAILED",
      errorMessage:
        planResult.diagnostics.find((d) => d.severity === "error")?.message ??
        "Course sync planning failed.",
    };
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      plan: planResult.plan,
      syncedTaskCount: planResult.plan.tasks.length,
      diagnostics: planResult.diagnostics,
    };
  }

  const rawApiUrl = options.apiUrl?.trim();
  const agentToken = options.agentToken?.trim();
  if (!rawApiUrl || !agentToken) {
    return {
      ok: false,
      dryRun: false,
      plan: planResult.plan,
      syncedTaskCount: 0,
      diagnostics: planResult.diagnostics,
      errorCode: "MISSING_CREDENTIALS",
      errorMessage:
        "Missing required --api <url> and --token <oidea2_...> for live sync.",
    };
  }

  const urlCheck = validateApiUrl(rawApiUrl);
  if (!urlCheck.ok) {
    return {
      ok: false,
      dryRun: false,
      plan: planResult.plan,
      syncedTaskCount: 0,
      diagnostics: planResult.diagnostics,
      errorCode: "INVALID_API_URL",
      errorMessage: urlCheck.reason,
    };
  }

  const endpoint = `${urlCheck.normalizedBaseUrl}/api/v2/agent/courses/sync`;

  try {
    const res = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${agentToken}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        courseSlug: planResult.plan.courseSlug,
        courseTitle: planResult.plan.courseTitle,
        schoolYear: planResult.plan.schoolYear,
        gradeBand: planResult.plan.gradeBand,
        planSha256: planResult.plan.planSha256,
        tasks: planResult.plan.tasks,
      }),
    });

    if (!res.ok) {
      const rawErr = await res.text().catch(() => "");
      const safeErr = redactToken(rawErr, agentToken).slice(0, 200);
      return {
        ok: false,
        dryRun: false,
        plan: planResult.plan,
        remoteStatus: res.status,
        syncedTaskCount: 0,
        diagnostics: planResult.diagnostics,
        errorCode: "REMOTE_SYNC_FAILED",
        errorMessage: `Remote sync failed (HTTP ${res.status})${safeErr.length > 0 ? `: ${safeErr}` : ""}`,
      };
    }

    return {
      ok: true,
      dryRun: false,
      plan: planResult.plan,
      remoteStatus: res.status,
      syncedTaskCount: planResult.plan.tasks.length,
      diagnostics: planResult.diagnostics,
    };
  } catch (err: unknown) {
    return {
      ok: false,
      dryRun: false,
      plan: planResult.plan,
      syncedTaskCount: 0,
      diagnostics: planResult.diagnostics,
      errorCode: "NETWORK_ERROR",
      errorMessage: redactToken(
        err instanceof Error ? err.message : String(err),
        agentToken,
      ),
    };
  }
}

/**
 * Fetches a course & assignment bundle from the Agent-API 2.0 endpoint and writes
 * all files under `outDir`:
 * - Strictly validates `--api` URL and `courseSlug`
 * - Enforces file-count (500), single-file-size (1 MiB), and total-size (16 MiB) limits
 * - Rejects duplicate destination paths and ANY symlink (including dangling symlinks)
 *   along the prefix or at the target BEFORE writing any file
 * - Writes via `openSync(..., O_NOFOLLOW)` to close TOCTOU symlink races
 */
export async function executeCoursePull(
  options: ExecuteCoursePullOptions,
  fetchImpl: FetchLike = defaultFetch,
): Promise<ExecuteCoursePullResult> {
  const courseSlug = options.courseSlug.trim();
  const absOutDir = path.resolve(options.outDir);
  const rawApiUrl = options.apiUrl.trim();
  const agentToken = options.agentToken.trim();

  if (!Value.Check(CanonicalSlugSchema, courseSlug)) {
    return {
      ok: false,
      courseSlug,
      outDir: absOutDir,
      writtenFiles: [],
      errorCode: "INVALID_COURSE_SLUG",
      errorMessage: `Invalid canonical course slug '${courseSlug}'.`,
    };
  }

  if (!rawApiUrl || !agentToken) {
    return {
      ok: false,
      courseSlug,
      outDir: absOutDir,
      writtenFiles: [],
      errorCode: "MISSING_CREDENTIALS",
      errorMessage:
        "Missing required --api <url> and --token <oidea2_...> for pull.",
    };
  }

  const urlCheck = validateApiUrl(rawApiUrl);
  if (!urlCheck.ok) {
    return {
      ok: false,
      courseSlug,
      outDir: absOutDir,
      writtenFiles: [],
      errorCode: "INVALID_API_URL",
      errorMessage: urlCheck.reason,
    };
  }

  const endpoint = `${urlCheck.normalizedBaseUrl}/api/v2/agent/courses/${encodeURIComponent(courseSlug)}/bundle`;

  let payload: PullBundleWire;
  try {
    const res = await fetchImpl(endpoint, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${agentToken}`,
        Accept: "application/json",
      },
    });
    if (!res.ok) {
      const rawErr = await res.text().catch(() => "");
      const safeErr = redactToken(rawErr, agentToken).slice(0, 200);
      return {
        ok: false,
        courseSlug,
        outDir: absOutDir,
        writtenFiles: [],
        errorCode: "REMOTE_PULL_FAILED",
        errorMessage: `Remote pull failed (HTTP ${res.status})${safeErr.length > 0 ? `: ${safeErr}` : ""}`,
      };
    }
    payload = (await res.json()) as PullBundleWire;
  } catch (err: unknown) {
    return {
      ok: false,
      courseSlug,
      outDir: absOutDir,
      writtenFiles: [],
      errorCode: "NETWORK_ERROR",
      errorMessage: redactToken(
        err instanceof Error ? err.message : String(err),
        agentToken,
      ),
    };
  }

  if (payload === null || typeof payload !== "object" || !Array.isArray(payload.files)) {
    return {
      ok: false,
      courseSlug,
      outDir: absOutDir,
      writtenFiles: [],
      errorCode: "INVALID_BUNDLE_PAYLOAD",
      errorMessage: "Remote bundle response must include a 'files' array.",
    };
  }

  if (payload.files.length > MAX_SYNC_FILES) {
    return {
      ok: false,
      courseSlug,
      outDir: absOutDir,
      writtenFiles: [],
      errorCode: "FILE_COUNT_LIMIT_EXCEEDED",
      errorMessage: `Remote bundle contains ${payload.files.length} files, exceeding limit (${MAX_SYNC_FILES}).`,
    };
  }

  // Validate ALL returned paths, duplicates, and byte limits BEFORE writing a single byte
  const seenNormalizedPaths = new Set<string>();
  let totalBytes = 0;
  const validatedWrites: Array<{
    readonly absPath: string;
    readonly normalizedRel: string;
    readonly data: Buffer;
  }> = [];

  for (const item of payload.files) {
    if (item === null || typeof item !== "object" || typeof item.path !== "string") {
      return {
        ok: false,
        courseSlug,
        outDir: absOutDir,
        writtenFiles: [],
        errorCode: "INVALID_BUNDLE_ENTRY",
        errorMessage: "Every bundle file entry must have a string 'path'.",
      };
    }

    const check = validatePullRelativePath(absOutDir, item.path);
    if (!check.ok) {
      return {
        ok: false,
        courseSlug,
        outDir: absOutDir,
        writtenFiles: [],
        errorCode: "PATH_TRAVERSAL_FORBIDDEN",
        errorMessage: check.reason,
      };
    }

    if (seenNormalizedPaths.has(check.normalizedRel)) {
      return {
        ok: false,
        courseSlug,
        outDir: absOutDir,
        writtenFiles: [],
        errorCode: "DUPLICATE_PULL_PATH",
        errorMessage: `Duplicate destination path '${check.normalizedRel}' in pull bundle.`,
      };
    }
    seenNormalizedPaths.add(check.normalizedRel);

    // Enforce single-file size limit BEFORE base64 decoding / buffer allocation
    let data: Buffer;
    if (typeof item.contentBase64 === "string") {
      if (item.contentBase64.length > MAX_BASE64_CHARS_PER_FILE) {
        return {
          ok: false,
          courseSlug,
          outDir: absOutDir,
          writtenFiles: [],
          errorCode: "FILE_SIZE_LIMIT_EXCEEDED",
          errorMessage: `Remote file '${check.normalizedRel}' exceeds max file size (${MAX_SYNC_FILE_BYTES} bytes).`,
        };
      }
      data = Buffer.from(item.contentBase64, "base64");
    } else {
      const rawContent = typeof item.content === "string" ? item.content : "";
      if (Buffer.byteLength(rawContent, "utf8") > MAX_SYNC_FILE_BYTES) {
        return {
          ok: false,
          courseSlug,
          outDir: absOutDir,
          writtenFiles: [],
          errorCode: "FILE_SIZE_LIMIT_EXCEEDED",
          errorMessage: `Remote file '${check.normalizedRel}' exceeds max file size (${MAX_SYNC_FILE_BYTES} bytes).`,
        };
      }
      data = Buffer.from(rawContent, "utf8");
    }

    if (data.byteLength > MAX_SYNC_FILE_BYTES) {
      return {
        ok: false,
        courseSlug,
        outDir: absOutDir,
        writtenFiles: [],
        errorCode: "FILE_SIZE_LIMIT_EXCEEDED",
        errorMessage: `Remote file '${check.normalizedRel}' (${data.byteLength} bytes) exceeds max file size (${MAX_SYNC_FILE_BYTES} bytes).`,
      };
    }

    totalBytes += data.byteLength;
    if (totalBytes > MAX_SYNC_TOTAL_BYTES) {
      return {
        ok: false,
        courseSlug,
        outDir: absOutDir,
        writtenFiles: [],
        errorCode: "TOTAL_SIZE_LIMIT_EXCEEDED",
        errorMessage: `Remote bundle exceeds max total size (${MAX_SYNC_TOTAL_BYTES} bytes).`,
      };
    }

    validatedWrites.push({
      absPath: check.absPath,
      normalizedRel: check.normalizedRel,
      data,
    });
  }

  mkdirSync(absOutDir, { recursive: true });
  const realOutDir = realpathSync(absOutDir);
  const writtenFiles: string[] = [];

  for (const entry of validatedWrites) {
    const parentDir = path.dirname(entry.absPath);
    mkdirSync(parentDir, { recursive: true });
    const realParent = realpathSync(parentDir);
    if (!isWithinRealBase(realOutDir, realParent)) {
      return {
        ok: false,
        courseSlug,
        outDir: realOutDir,
        writtenFiles,
        errorCode: "PATH_TRAVERSAL_FORBIDDEN",
        errorMessage: `Target parent for '${entry.normalizedRel}' escaped output directory.`,
      };
    }

    // Open with O_NOFOLLOW to prevent TOCTOU symlink escapes on write
    const flags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_TRUNC |
      (fsConstants.O_NOFOLLOW ?? 0);
    const fd = openSync(entry.absPath, flags, 0o644);
    try {
      writeFileSync(fd, entry.data);
    } finally {
      closeSync(fd);
    }
    writtenFiles.push(entry.normalizedRel);
  }

  return {
    ok: true,
    courseSlug,
    outDir: realOutDir,
    writtenFiles,
  };
}

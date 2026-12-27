import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";
import {
  CanonicalSlugSchema,
  CourseSyncErrorDetailsSchema,
  CourseSyncResponseSchema,
  mapTaskFilesToAssignment,
  MAX_COURSE_SYNC_BODY_BYTES,
  MAX_COURSE_SYNC_FILE_BYTES,
  MAX_COURSE_SYNC_TASK_FILES,
  MAX_INSTRUCTIONS_LENGTH,
  Value,
  type AssignmentFileMode,
  type CourseSyncManifest,
  type CourseSyncProblem,
  type CourseSyncRequest,
  type CourseSyncResponse,
  type CourseSyncTask,
  type TaskFileConflict,
  type WithheldTaskFile,
} from "@oide/contracts";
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
  type VerifyDiagnostic,
} from "../verify/task-verifier.js";
import type { FetchLike } from "../mcp/stdio-server.js";

/** Files below one task directory, including those that are never sent. */
export const MAX_SYNC_FILES = 500;
export const MAX_SYNC_FILE_BYTES = MAX_COURSE_SYNC_FILE_BYTES;
export const MAX_SYNC_TOTAL_BYTES = MAX_COURSE_SYNC_BODY_BYTES;

export interface CourseSyncFileEntry {
  readonly relativePath: string;
  readonly mode: AssignmentFileMode;
  readonly sizeBytes: number;
}

export interface CourseSyncTaskPlan {
  readonly blockSlug: string;
  readonly taskSlug: string;
  readonly taskTitle: string;
  readonly module: OideTaskYamlV1["module"];
  readonly relativeDir: string;
  readonly continueFromSlug?: string;
  /** What is sent to the server, without the content. */
  readonly files: readonly CourseSyncFileEntry[];
  /** Files that stay on this computer. */
  readonly withheld: readonly WithheldTaskFile[];
  /** Files that would have the same name in a workspace; the stricter one is sent. */
  readonly conflicts: readonly TaskFileConflict[];
  /** Settings of `oide.yaml` the server cannot store yet, in German. */
  readonly notTransferred: readonly string[];
}

export interface CourseSyncPlan {
  readonly courseSlug: string;
  readonly courseTitle: string;
  readonly schoolYear: string;
  readonly gradeBand: OideCourseYamlV1["gradeBand"];
  readonly courseDir: string;
  readonly planSha256: string;
  readonly tasks: readonly CourseSyncTaskPlan[];
  /** Like `notTransferred` of a task, for `oide-course.yaml`. */
  readonly notTransferred: readonly string[];
}

export interface CourseSyncPlanResult {
  readonly ok: boolean;
  readonly plan?: CourseSyncPlan;
  /** Everything that is sent; contains hidden tests, so it must not end up in any output. */
  readonly tasks?: readonly CourseSyncTask[];
  readonly diagnostics: readonly VerifyDiagnostic[];
}

export interface ExecuteCourseSyncOptions {
  readonly courseDir: string;
  /** Fills this existing course instead of the one named in `oide-course.yaml`. */
  readonly courseSlug?: string;
  readonly apiUrl?: string;
  readonly agentToken?: string;
  readonly dryRun?: boolean;
  /** Slugs of tasks that are left out. */
  readonly skip?: readonly string[];
  readonly overwrite?: boolean;
  readonly archiveMissing?: boolean;
}

export interface ExecuteCourseSyncResult {
  readonly ok: boolean;
  readonly dryRun: boolean;
  /** Without the tasks that were left out. */
  readonly plan?: CourseSyncPlan;
  readonly skipped?: readonly string[];
  readonly remoteStatus?: number;
  readonly syncedTaskCount: number;
  readonly diagnostics: readonly VerifyDiagnostic[];
  /** Answer of the server; missing if the directory was only checked locally. */
  readonly remote?: CourseSyncResponse;
  /** Why the server refused the sync. */
  readonly problems?: readonly CourseSyncProblem[];
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

type ManifestLookupResult =
  | { readonly status: "found"; readonly absPath: string }
  | { readonly status: "not_found" }
  | { readonly status: "forbidden"; readonly fileName: string; readonly reason: string };

function sha256Hex(data: string): string {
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
        reason: `„${name}“ lässt sich nicht lesen.`,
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
          reason: `Die Verknüpfung „${name}“ führt ins Leere.`,
        };
      }
      if (!isWithinRealBase(realBase, realTarget)) {
        return {
          status: "forbidden",
          fileName: name,
          reason: `Die Verknüpfung „${name}“ führt aus dem Verzeichnis hinaus.`,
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
 * Lists the files below `startDir`. Symlinks are refused: a solution that is linked into another
 * directory could otherwise reach learners under a name `oide.yaml` does not protect.
 */
function collectContainedFiles(
  startDir: string,
  realBase: string,
  diagnostics: VerifyDiagnostic[],
  visitedRealDirs: Set<string>,
  out: string[] = [],
): string[] {
  for (const entry of readdirSync(startDir, { withFileTypes: true })) {
    if (IGNORED_NAMES.has(entry.name)) {
      continue;
    }
    if (out.length > MAX_SYNC_FILES) {
      return out;
    }

    const full = path.join(startDir, entry.name);
    const relative = toPosixRelative(realBase, full);
    if (entry.isSymbolicLink()) {
      diagnostics.push(describeSymlink(full, relative, realBase, visitedRealDirs));
    } else if (entry.isDirectory()) {
      visitedRealDirs.add(realpathSync(full));
      collectContainedFiles(full, realBase, diagnostics, visitedRealDirs, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function describeSymlink(
  full: string,
  relative: string,
  realBase: string,
  visitedRealDirs: ReadonlySet<string>,
): VerifyDiagnostic {
  const problem = (code: string, message: string): VerifyDiagnostic => ({
    severity: "error",
    code,
    message,
    filePath: relative,
  });
  let realTarget: string;
  try {
    realTarget = realpathSync(full);
  } catch {
    return problem("BROKEN_SYMLINK", `Die Verknüpfung „${relative}“ führt ins Leere.`);
  }
  if (!isWithinRealBase(realBase, realTarget)) {
    return problem(
      "PATH_TRAVERSAL_FORBIDDEN",
      `Die Verknüpfung „${relative}“ führt aus dem Aufgabenverzeichnis hinaus.`,
    );
  }
  if (visitedRealDirs.has(realTarget)) {
    return problem("SYMLINK_CYCLE_DETECTED", `Die Verknüpfung „${relative}“ führt im Kreis.`);
  }
  return problem(
    "SYMLINK_NOT_SUPPORTED",
    `„${relative}“ ist eine Verknüpfung. Lege dort die Datei selbst ab.`,
  );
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
    // The value may contain a password, so it is not repeated.
    return { ok: false, reason: "Die Adresse in --api ist ungültig." };
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, reason: "Die Adresse in --api muss mit https:// oder http:// beginnen." };
  }

  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return { ok: false, reason: "Die Adresse in --api darf keine Zugangsdaten enthalten." };
  }

  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    return { ok: false, reason: "Die Adresse in --api darf weder „?“ noch „#“ enthalten." };
  }

  return {
    ok: true,
    normalizedBaseUrl: parsed.href.replace(/\/+$/, ""),
  };
}

export function redactToken(text: string, token?: string): string {
  let out = text;
  if (token !== undefined && token.length >= 6) {
    out = out.split(token).join("[REDACTED]");
  }
  return out.replace(/\b(?:oidea2|oides|oideb)_[A-Za-z0-9_-]{6,}/g, "[REDACTED]");
}

function defaultFetch(
  input: string,
  init?: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
  },
) {
  // A redirect could send hidden tests to another address or turn the POST into a GET.
  return fetch(input, { ...init, redirect: "manual" });
}

/** Settings without a place in an assignment. They must not get lost without a word. */
function listNotTransferred(task: OideTaskYamlV1): readonly string[] {
  return [
    ...(task.runtime !== undefined ? ["Laufzeit-Einstellungen (runtime)"] : []),
    ...(task.exam !== undefined ? ["Prüfungs-Einstellungen (exam)"] : []),
  ];
}

/** Only what the server needs to know; see `CourseSyncManifestSchema`. */
function toSyncManifest(task: OideTaskYamlV1): CourseSyncManifest {
  const { slug, title, module, visibility, pedagogy, files, testing, hints, exam } = task;
  return {
    slug,
    title,
    module,
    visibility,
    pedagogy: { layer: pedagogy.layer, preset: pedagogy.preset },
    files,
    ...(testing !== undefined ? { testing } : {}),
    ...(hints !== undefined ? { hints } : {}),
    ...(exam !== undefined ? { exam } : {}),
  };
}

/** UTF-8 text without a byte order mark; undefined for anything else, e.g. an image. */
function readText(absPath: string): string | undefined {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(absPath));
    return text.includes("\0") ? undefined : text;
  } catch {
    return undefined;
  }
}

type AddProblem = (code: string, message: string, filePath: string) => void;

/**
 * Checks that every path of the manifest exists. A misspelled `solutionDir` inside `starterDir`
 * would hand out the solution, a misspelled test directory would drop the tests.
 */
function checkDeclaredPaths(
  task: OideTaskYamlV1,
  realTaskDir: string,
  addProblem: AddProblem,
): boolean {
  const declared = [
    task.files.starterDir,
    task.files.solutionDir,
    task.files.statement,
    task.exam?.variantBDir,
    ...(task.testing?.tiers.map((tier) => tier.dir) ?? []),
    ...(task.testing?.misconceptionChecks?.map((check) => check.dir) ?? []),
  ].filter((declaredPath) => declaredPath !== undefined);
  let ok = true;
  for (const declaredPath of new Set(declared)) {
    const check = resolveContainedPath(realTaskDir, declaredPath);
    if (!check.ok) {
      addProblem(
        "PATH_TRAVERSAL_FORBIDDEN",
        `„${declaredPath}“ führt aus dem Aufgabenverzeichnis hinaus.`,
        declaredPath,
      );
      ok = false;
    } else if (!existsSync(check.absPath)) {
      addProblem(
        "DECLARED_PATH_MISSING",
        `„${declaredPath}“ steht in oide.yaml, ist aber nicht vorhanden.`,
        declaredPath,
      );
      ok = false;
    }
  }
  return ok;
}

interface PlannedTask {
  readonly plan: Pick<
    CourseSyncTaskPlan,
    "files" | "withheld" | "conflicts" | "notTransferred"
  >;
  readonly instructionsMarkdown?: string;
  readonly files: CourseSyncTask["files"];
}

/** Decides which files of a task are sent, and reads only those. */
function planTaskFiles(
  task: OideTaskYamlV1,
  realTaskDir: string,
  diagnostics: VerifyDiagnostic[],
  addProblem: AddProblem,
): PlannedTask {
  const absByPath = new Map<string, string>();
  for (const absPath of collectContainedFiles(
    realTaskDir,
    realTaskDir,
    diagnostics,
    new Set([realTaskDir]),
  )) {
    // macOS spells umlauts in names differently (NFD); without this every sync would differ.
    const relative = toPosixRelative(realTaskDir, absPath).normalize("NFC");
    if (absByPath.has(relative)) {
      addProblem("DUPLICATE_FILE_NAME", `Den Namen „${relative}“ gibt es zweimal.`, relative);
    }
    absByPath.set(relative, absPath);
  }
  if (absByPath.size > MAX_SYNC_FILES) {
    addProblem(
      "FILE_COUNT_LIMIT_EXCEEDED",
      `Im Aufgabenverzeichnis liegen mehr als ${MAX_SYNC_FILES} Dateien.`,
      "",
    );
  }

  // The content only passes through, so each file can carry its own path here.
  const paths = [...absByPath.keys()].sort();
  const mapping = mapTaskFilesToAssignment(
    task,
    paths.map((filePath) => ({ path: filePath, content: filePath })),
  );
  if (mapping.starterFiles.length > MAX_COURSE_SYNC_TASK_FILES) {
    addProblem(
      "FILE_COUNT_LIMIT_EXCEEDED",
      `Eine Aufgabe kann höchstens ${MAX_COURSE_SYNC_TASK_FILES} Dateien haben, hier sind es ${mapping.starterFiles.length}.`,
      "",
    );
  }

  const readChecked = (filePath: string): { content: string; sizeBytes: number } => {
    const absPath = absByPath.get(filePath)!;
    const sizeBytes = statSync(absPath).size;
    const content = sizeBytes > MAX_SYNC_FILE_BYTES ? "" : readText(absPath);
    if (sizeBytes > MAX_SYNC_FILE_BYTES) {
      addProblem(
        "FILE_SIZE_LIMIT_EXCEEDED",
        `Die Datei ist größer als ${MAX_SYNC_FILE_BYTES / 1024 / 1024} MB.`,
        filePath,
      );
    } else if (content === undefined) {
      addProblem(
        "NOT_A_TEXT_FILE",
        "Aufgaben können nur Textdateien (UTF-8) enthalten, keine Bilder oder Programme.",
        filePath,
      );
    }
    return { content: content ?? "", sizeBytes };
  };

  const kept = mapping.starterFiles.map(({ content: source, mode = "editable" }) => {
    const { content, sizeBytes } = readChecked(source);
    return { source, mode, content, sizeBytes };
  });
  const statementPath = mapping.withheld.find(({ reason }) => reason === "statement")?.path;
  const instructionsMarkdown =
    statementPath === undefined ? undefined : readChecked(statementPath).content;
  if (task.files.statement !== undefined && statementPath === undefined) {
    addProblem(
      "DECLARED_PATH_MISSING",
      `Der Auftrag „${task.files.statement}“ ist keine Datei.`,
      task.files.statement,
    );
  }
  if ((instructionsMarkdown?.length ?? 0) > MAX_INSTRUCTIONS_LENGTH) {
    addProblem(
      "STATEMENT_TOO_LONG",
      `Der Auftrag ist länger als ${MAX_INSTRUCTIONS_LENGTH} Zeichen.`,
      statementPath!,
    );
  }

  return {
    plan: {
      files: kept.map(({ source, mode, sizeBytes }) => ({ relativePath: source, mode, sizeBytes })),
      withheld: mapping.withheld,
      conflicts: mapping.conflicts,
      notTransferred: listNotTransferred(task),
    },
    ...(instructionsMarkdown !== undefined ? { instructionsMarkdown } : {}),
    files: kept.map(({ source, content }) => ({ path: source, content })),
  };
}

/**
 * Plans a deterministic Course-as-Code sync from `courseDir`:
 * - Parses `oide-course.yaml` + every referenced `oide.yaml` with the prototype-safe YAML parser
 * - Enforces strict `realpathSync` containment (rejects `..` and symlinks)
 * - Picks the files learners may get (`mapTaskFilesToAssignment`); solutions, misconception checks
 *   and files the manifest does not mention are neither read nor sent
 * - Validates canonical slugs (`CanonicalSlugSchema`), schema invariants and size limits
 */
export function planCourseSync(courseDir: string): CourseSyncPlanResult {
  const absCourseDir = path.resolve(courseDir);
  const diagnostics: VerifyDiagnostic[] = [];
  const fail = (code: string, message: string, filePath?: string): CourseSyncPlanResult => {
    diagnostics.push({
      severity: "error",
      code,
      message,
      ...(filePath !== undefined ? { filePath } : {}),
    });
    return { ok: false, diagnostics };
  };

  if (!existsSync(absCourseDir) || !statSync(absCourseDir).isDirectory()) {
    return fail("COURSE_DIR_NOT_FOUND", `Das Verzeichnis „${absCourseDir}“ gibt es nicht.`);
  }

  const realCourseDir = realpathSync(absCourseDir);
  const courseManifestLookup = findContainedManifest(
    realCourseDir,
    realCourseDir,
    ["oide-course.yaml", "oide-course.yml", "oide-course.json"],
  );
  if (courseManifestLookup.status === "forbidden") {
    return fail(
      "PATH_TRAVERSAL_FORBIDDEN",
      courseManifestLookup.reason,
      courseManifestLookup.fileName,
    );
  }
  if (courseManifestLookup.status === "not_found") {
    return fail("MANIFEST_NOT_FOUND", `In „${realCourseDir}“ fehlt die Datei oide-course.yaml.`);
  }

  const courseManifestPath = courseManifestLookup.absPath;
  const courseManifestName = path.basename(courseManifestPath);

  let parsedCourse: unknown;
  try {
    parsedCourse = parseYamlSubset(readFileSync(courseManifestPath, "utf8"));
  } catch (err: unknown) {
    return fail(
      "YAML_PARSE_ERROR",
      err instanceof Error ? err.message : String(err),
      courseManifestName,
    );
  }

  if (!Value.Check(OideCourseYamlV1Schema, parsedCourse)) {
    for (const err of Value.Errors(OideCourseYamlV1Schema, parsedCourse)) {
      fail("SCHEMA_VALIDATION_ERROR", `${err.instancePath || "/"}: ${err.message}`, courseManifestName);
    }
    return { ok: false, diagnostics };
  }

  const course = parsedCourse;
  const taskSlugByPath = new Map<string, string>();
  const taskPathBySlug = new Map<string, string>();
  const taskPlans: CourseSyncTaskPlan[] = [];
  const tasks: CourseSyncTask[] = [];

  for (const block of course.blocks) {
    for (const entry of block.tasks) {
      const addProblem: AddProblem = (code, message, filePath) => {
        fail(code, message, path.posix.join(entry.path, filePath));
      };

      const taskCheck = resolveContainedPath(realCourseDir, entry.path);
      if (!taskCheck.ok) {
        addProblem(
          "PATH_TRAVERSAL_FORBIDDEN",
          `„${entry.path}“ führt aus dem Kursverzeichnis hinaus.`,
          "",
        );
        continue;
      }
      if (!existsSync(taskCheck.absPath) || !statSync(taskCheck.absPath).isDirectory()) {
        addProblem("TASK_DIR_NOT_FOUND", "Dieses Aufgabenverzeichnis gibt es nicht.", "");
        continue;
      }

      const realTaskDir = realpathSync(taskCheck.absPath);
      const taskManifestLookup = findContainedManifest(
        realTaskDir,
        realTaskDir,
        ["oide.yaml", "oide.yml", "oide.json"],
      );
      if (taskManifestLookup.status === "forbidden") {
        addProblem(
          "PATH_TRAVERSAL_FORBIDDEN",
          taskManifestLookup.reason,
          taskManifestLookup.fileName,
        );
        continue;
      }
      if (taskManifestLookup.status === "not_found") {
        addProblem("MANIFEST_NOT_FOUND", "Hier fehlt die Datei oide.yaml.", "");
        continue;
      }
      const taskManifestPath = taskManifestLookup.absPath;
      const taskManifestName = path.basename(taskManifestPath);

      let task: unknown;
      try {
        task = parseYamlSubset(readFileSync(taskManifestPath, "utf8"));
      } catch (err: unknown) {
        addProblem(
          "YAML_PARSE_ERROR",
          err instanceof Error ? err.message : String(err),
          taskManifestName,
        );
        continue;
      }

      if (!Value.Check(OideTaskYamlV1Schema, task)) {
        for (const err of Value.Errors(OideTaskYamlV1Schema, task)) {
          addProblem(
            "SCHEMA_VALIDATION_ERROR",
            `${err.instancePath || "/"}: ${err.message}`,
            taskManifestName,
          );
        }
        continue;
      }

      for (const violation of validateOideTaskInvariants(task)) {
        addProblem(violation.code, violation.message, taskManifestName);
      }
      const otherPath = taskPathBySlug.get(task.slug);
      if (otherPath !== undefined) {
        addProblem(
          "DUPLICATE_TASK_SLUG",
          `Die Kennung „${task.slug}“ hat schon die Aufgabe in „${otherPath}“.`,
          taskManifestName,
        );
      }
      taskPathBySlug.set(task.slug, entry.path);
      taskSlugByPath.set(entry.path, task.slug);

      if (!checkDeclaredPaths(task, realTaskDir, addProblem)) {
        continue;
      }
      const taskDiagnostics: VerifyDiagnostic[] = [];
      const planned = planTaskFiles(task, realTaskDir, taskDiagnostics, addProblem);
      for (const { code, message, filePath } of taskDiagnostics) {
        addProblem(code, message, filePath ?? "");
      }

      const continueFrom =
        entry.continueFromSlug !== undefined ? { continueFromSlug: entry.continueFromSlug } : {};
      taskPlans.push({
        blockSlug: block.slug,
        taskSlug: task.slug,
        taskTitle: task.title,
        module: task.module,
        relativeDir: toPosixRelative(realCourseDir, realTaskDir),
        ...continueFrom,
        ...planned.plan,
      });
      tasks.push({
        position: tasks.length + 1,
        manifest: toSyncManifest(task),
        blockId: block.slug,
        ...continueFrom,
        ...(planned.instructionsMarkdown !== undefined
          ? { instructionsMarkdown: planned.instructionsMarkdown }
          : {}),
        files: planned.files,
      });
    }
  }

  for (const violation of validateOideCourseInvariants(course, taskSlugByPath)) {
    fail(violation.code, violation.message, courseManifestName);
  }

  if (diagnostics.length > 0) {
    return { ok: false, diagnostics };
  }

  return {
    ok: true,
    plan: {
      courseSlug: course.slug,
      courseTitle: course.title,
      schoolYear: course.schoolYear,
      gradeBand: course.gradeBand,
      courseDir: realCourseDir,
      planSha256: sha256Hex(
        JSON.stringify([course.slug, course.title, course.schoolYear, course.gradeBand, tasks]),
      ),
      tasks: taskPlans,
      notTransferred: [
        ...((course.databases ?? []).length > 0 ? ["Datenbanken (databases)"] : []),
        ...(course.docks !== undefined ? ["Einstellungen zur Einbindung (docks)"] : []),
      ],
    },
    tasks,
    diagnostics,
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Reads the answer to a refused sync; anything may come from a proxy instead of the server. */
function describeRefusal(
  status: number,
  body: string,
): Pick<ExecuteCourseSyncResult, "errorMessage" | "problems"> {
  const parsed = parseJson(body) as { message?: unknown; details?: unknown } | null | undefined;
  const details = parsed?.details;
  const fallback =
    status === 404
      ? "Unter dieser Adresse antwortet keine Informatik-Werkstatt, die Abgleiche annimmt."
      : status === 413
        ? "Der Kurs ist zu groß für den Server oder einen vorgeschalteten Proxy."
        : status >= 300 && status < 400
          ? "Der Server leitet auf eine andere Adresse um. Gib in --api die endgültige Adresse an."
          : body.slice(0, 200);
  const message =
    typeof parsed?.message === "string" &&
    // The general 404 of the server says nothing about courses.
    !(status === 404 && parsed.message === "Not found")
      ? parsed.message
      : fallback;
  return {
    errorMessage: `${message} (HTTP ${status})`.trim(),
    ...(Value.Check(CourseSyncErrorDetailsSchema, details) ? { problems: details.problems } : {}),
  };
}

/**
 * Executes a Course-as-Code sync against the Agent-API 2.0 endpoint. With `dryRun` the server
 * reports what would happen without writing anything; without an address or a token the directory is
 * only checked locally. Strictly validates `--api` and redacts credentials before any truncation.
 */
export async function executeCourseSync(
  options: ExecuteCourseSyncOptions,
  fetchImpl: FetchLike = defaultFetch,
): Promise<ExecuteCourseSyncResult> {
  const dryRun = options.dryRun === true;
  const { plan: fullPlan, tasks: allTasks, diagnostics } = planCourseSync(options.courseDir);

  if (fullPlan === undefined || allTasks === undefined) {
    return {
      ok: false,
      dryRun,
      syncedTaskCount: 0,
      diagnostics,
      errorCode: "SYNC_PLAN_FAILED",
      errorMessage: diagnostics[0]?.message ?? "Der Kurs lässt sich nicht lesen.",
    };
  }

  const skipped = [...new Set(options.skip ?? [])];
  const plan: CourseSyncPlan = {
    ...fullPlan,
    tasks: fullPlan.tasks.filter(({ taskSlug }) => !skipped.includes(taskSlug)),
  };
  const tasks = allTasks.filter(({ manifest }) => !skipped.includes(manifest.slug));

  const fail = (
    errorCode: string,
    errorMessage: string | undefined,
    extra: Partial<ExecuteCourseSyncResult> = {},
  ): ExecuteCourseSyncResult => ({
    ok: false,
    dryRun,
    plan,
    syncedTaskCount: 0,
    diagnostics,
    errorCode,
    errorMessage: errorMessage ?? "Unbekannter Fehler",
    ...extra,
  });

  // A misspelled slug would sync the very task that was meant to be left out.
  const unknown = skipped.filter((slug) => !fullPlan.tasks.some((task) => task.taskSlug === slug));
  if (unknown.length > 0) {
    return fail(
      "UNKNOWN_SKIPPED_TASK",
      `Im Verzeichnis gibt es keine Aufgabe „${unknown.join("“, „")}“. Prüfe die Angabe bei --skip.`,
    );
  }

  const courseSlug = options.courseSlug?.trim();
  const request: CourseSyncRequest = {
    courseSlug: courseSlug ?? plan.courseSlug,
    ...(courseSlug === undefined
      ? {
          course: {
            title: plan.courseTitle,
            schoolYear: plan.schoolYear,
            gradeBand: plan.gradeBand,
          },
        }
      : {}),
    tasks,
    ...(skipped.length > 0 ? { skip: skipped } : {}),
    dryRun,
    ...(options.overwrite === true ? { overwrite: true } : {}),
    ...(options.archiveMissing === true ? { archiveMissing: true } : {}),
  };
  const body = JSON.stringify(request);
  const bodyBytes = Buffer.byteLength(body, "utf8");
  if (bodyBytes > MAX_SYNC_TOTAL_BYTES) {
    // Both lists hold the same tasks in the same order. Hints lie in the manifest, not in a file.
    const [largest] = tasks
      .flatMap(({ manifest, instructionsMarkdown = "", files }, index) =>
        [{ path: manifest.files.statement ?? "", content: instructionsMarkdown }, ...files].map(
          (file) => ({
            filePath: `${plan.tasks[index]!.relativeDir}/${file.path}`,
            sizeBytes: Buffer.byteLength(file.content, "utf8"),
          }),
        ),
      )
      .filter(({ sizeBytes }) => sizeBytes > 0)
      .sort((a, b) => b.sizeBytes - a.sizeBytes);
    const megabytes = (bytes: number) => (bytes / 1024 / 1024).toFixed(1).replace(".", ",");
    return fail(
      "TOTAL_SIZE_LIMIT_EXCEEDED",
      `Der Kurs ist mit ${megabytes(bodyBytes)} MB zu groß, möglich sind ${megabytes(MAX_SYNC_TOTAL_BYTES)} MB.${largest !== undefined ? ` Die größte Datei ist „${largest.filePath}“.` : ""}`,
    );
  }

  const rawApiUrl = options.apiUrl?.trim();
  const agentToken = options.agentToken?.trim();
  if (!rawApiUrl || !agentToken) {
    return dryRun
      ? { ok: true, dryRun, plan, skipped, syncedTaskCount: plan.tasks.length, diagnostics }
      : fail(
          "MISSING_CREDENTIALS",
          "Es fehlt die Adresse der Werkstatt (--api) oder der Zugangsschlüssel (--token oder OIDE_AGENT_TOKEN).",
        );
  }

  const urlCheck = validateApiUrl(rawApiUrl);
  if (!urlCheck.ok) {
    return fail("INVALID_API_URL", urlCheck.reason);
  }

  try {
    const res = await fetchImpl(`${urlCheck.normalizedBaseUrl}/api/v2/agent/courses/sync`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${agentToken}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body,
    });

    if (!res.ok) {
      const { errorMessage, problems } = describeRefusal(
        res.status,
        redactToken(await res.text().catch(() => ""), agentToken),
      );
      return fail("REMOTE_SYNC_FAILED", errorMessage, {
        remoteStatus: res.status,
        ...(problems !== undefined ? { problems } : {}),
      });
    }

    const remote = await res.json().catch(() => undefined);
    // E.g. the login page of a proxy, which also answers with 200.
    if (!Value.Check(CourseSyncResponseSchema, remote) || remote.dryRun !== dryRun) {
      return fail(
        "INVALID_RESPONSE",
        "Die Antwort des Servers ist unverständlich. Prüfe die Adresse in --api. Ob etwas geändert wurde, ist nicht sicher.",
        { remoteStatus: res.status },
      );
    }
    return {
      ok: true,
      dryRun,
      plan,
      skipped,
      remoteStatus: res.status,
      syncedTaskCount: remote.tasks.length,
      diagnostics,
      remote,
    };
  } catch (err: unknown) {
    const detail = redactToken(err instanceof Error ? err.message : String(err), agentToken);
    return fail(
      "NETWORK_ERROR",
      `Der Server ist nicht erreichbar oder die Verbindung brach ab (${detail}). Starte den Abgleich einfach noch einmal, er ist wiederholbar.`,
    );
  }
}

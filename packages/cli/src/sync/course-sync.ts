import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";
import {
  CourseSyncErrorDetailsSchema,
  CourseSyncResponseSchema,
  mapTaskJavaRunLimitsToAssignment,
  MAX_COURSE_SYNC_BODY_BYTES,
  MAX_COURSE_SYNC_FILE_BYTES,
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
import type { OideCourseYamlV1, OideTaskYamlV1 } from "@oide/contracts/oide-yaml";
import { MAX_TASK_DIR_FILES, toPosixRelative } from "../verify/task-loader.js";
import { verifyCourseDir, type VerifyDiagnostic } from "../verify/task-verifier.js";
import type { FetchLike } from "../mcp/stdio-server.js";

/** Files below one task directory, including those that are never sent. */
export const MAX_SYNC_FILES = MAX_TASK_DIR_FILES;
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

function sha256Hex(data: string): string {
  return createHash("sha256").update(data).digest("hex");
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

function hasUntransferredRuntime(task: OideTaskYamlV1): boolean {
  const { runtime } = task;
  if (runtime === undefined) {
    return false;
  }
  const { java, ...otherRuntimes } = runtime;
  if (Object.values(otherRuntimes).some((value) => value !== undefined)) {
    return true;
  }
  if (java === undefined) {
    return false;
  }
  if (task.module !== "java") {
    return true;
  }
  const { timeLimitMs: _timeLimitMs, stepBudget: _stepBudget, ...otherJava } = java;
  return Object.values(otherJava).some((value) => value !== undefined);
}

/** Settings without a place in an assignment. They must not get lost without a word. */
function listNotTransferred(task: OideTaskYamlV1): readonly string[] {
  return [
    ...(hasUntransferredRuntime(task) ? ["Laufzeit-Einstellungen (runtime)"] : []),
    ...(task.exam !== undefined ? ["Prüfungs-Einstellungen (exam)"] : []),
  ];
}

/** Only what the server needs to know; see `CourseSyncManifestSchema`. */
function toSyncManifest(task: OideTaskYamlV1): CourseSyncManifest {
  const { slug, title, module, visibility, pedagogy, files, testing, hints, exam } = task;
  const javaRunLimits = mapTaskJavaRunLimitsToAssignment(task);
  return {
    slug,
    title,
    module,
    visibility,
    pedagogy: { layer: pedagogy.layer, preset: pedagogy.preset },
    ...(javaRunLimits !== undefined ? { runtime: { java: javaRunLimits } } : {}),
    files,
    ...(testing !== undefined ? { testing } : {}),
    ...(hints !== undefined ? { hints } : {}),
    ...(exam !== undefined ? { exam } : {}),
  };
}

/**
 * Plans a deterministic Course-as-Code sync from `courseDir`. The course has to pass `oide verify`,
 * which also decides what is sent: solutions, misconception checks and files the manifest does not
 * mention stay on this computer.
 */
export function planCourseSync(courseDir: string): CourseSyncPlanResult {
  const { ok, manifest: course, taskResults, diagnostics } = verifyCourseDir(courseDir);
  if (!ok || course === undefined) {
    return { ok: false, diagnostics };
  }

  const realCourseDir = realpathSync(path.resolve(courseDir));
  const taskPlans: CourseSyncTaskPlan[] = [];
  const tasks: CourseSyncTask[] = [];
  const entries = course.blocks.flatMap((block) =>
    block.tasks.map(({ continueFromSlug }) => ({ blockSlug: block.slug, continueFromSlug })),
  );
  for (const [index, { blockSlug, continueFromSlug }] of entries.entries()) {
    // Complete, because the course passed.
    const { manifest, transfer, dirPath } = taskResults[index]!;
    const { files, withheld, conflicts, instructionsMarkdown } = transfer!;
    const continueFrom = continueFromSlug !== undefined ? { continueFromSlug } : {};
    taskPlans.push({
      blockSlug,
      taskSlug: manifest!.slug,
      taskTitle: manifest!.title,
      module: manifest!.module,
      relativeDir: toPosixRelative(realCourseDir, realpathSync(dirPath)),
      ...continueFrom,
      files: files.map(({ source, mode, sizeBytes }) => ({ relativePath: source, mode, sizeBytes })),
      withheld,
      conflicts,
      notTransferred: listNotTransferred(manifest!),
    });
    tasks.push({
      position: index + 1,
      manifest: toSyncManifest(manifest!),
      blockId: blockSlug,
      ...continueFrom,
      ...(instructionsMarkdown !== undefined ? { instructionsMarkdown } : {}),
      files: files.map(({ source, content }) => ({ path: source, content })),
    });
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
      errorMessage:
        diagnostics.find((d) => d.severity === "error")?.message ??
        "Der Kurs lässt sich nicht lesen.",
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

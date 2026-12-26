import type { OideTaskYamlV1 } from "./oide-yaml.js";
import type { AssignmentFileMode, AssignmentStarterFile } from "./workspace.js";

/** File of a task directory; `path` is relative to the directory that contains `oide.yaml`. */
export interface TaskSourceFile {
  readonly path: string;
  readonly content: string;
}

export type WithheldTaskFileReason =
  /** `files.solutionDir` */
  | "solution"
  /** `testing.misconceptionChecks[].dir`: wrong sample solutions that show what the tests look for */
  | "misconception_check"
  /** `exam.variantBDir` */
  | "exam_variant"
  /** `oide.yaml` itself; it names solution and hidden tests */
  | "manifest"
  /** `files.statement`; learners read it as the task text */
  | "statement"
  /** The manifest does not mention the file. */
  | "unlisted";

export interface WithheldTaskFile {
  readonly path: string;
  readonly reason: WithheldTaskFileReason;
}

export interface TaskFileConflict {
  /** Path both files would have in the workspace. */
  readonly path: string;
  readonly keptSource: string;
  readonly droppedSource: string;
}

export interface TaskFileMapping {
  /** Ready for `AssignmentInput.starterFiles`. */
  readonly starterFiles: readonly AssignmentStarterFile[];
  readonly withheld: readonly WithheldTaskFile[];
  readonly conflicts: readonly TaskFileConflict[];
}

type TaskFileSections = Pick<OideTaskYamlV1, "files"> &
  Partial<Pick<OideTaskYamlV1, "testing" | "exam">>;

const MANIFEST_FILE_NAMES: ReadonlySet<string> = new Set(["oide.yaml", "oide.yml"]);

const MODE_RANK: Readonly<Record<AssignmentFileMode, number>> = {
  editable: 0,
  readonly: 1,
  hidden: 2,
};

/** `./starter/` -> `starter`, `.` -> `` (the task directory itself). */
function normalizeTaskPath(raw: string): string {
  const segments: string[] = [];
  for (const segment of raw.replaceAll("\\", "/").split("/")) {
    if (segment === "..") {
      segments.pop();
    } else if (segment !== "" && segment !== ".") {
      segments.push(segment);
    }
  }
  return segments.join("/");
}

function isInside(path: string, dir: string): boolean {
  return dir === "" || path === dir || path.startsWith(`${dir}/`);
}

/**
 * Maps the directories of an `oide.yaml` task to the files of an assignment:
 * `starterDir` becomes editable, a test tier with `visibleToStudents: true` read-only, every other
 * tier hidden. The path in the workspace is relative to that directory.
 *
 * Nothing is handed out by accident: solution, misconception checks, exam variant and manifest are
 * always withheld, even inside a starter or test directory, and so is every file the manifest does
 * not mention. If a file lies in several directories, the innermost one decides; for the same
 * directory, or two files with the same target path, the stricter mode wins.
 */
export function mapTaskFilesToAssignment(
  task: TaskFileSections,
  sourceFiles: readonly TaskSourceFile[],
): TaskFileMapping {
  const never: { readonly dir: string; readonly reason: WithheldTaskFileReason }[] = [];
  if (task.files.solutionDir !== undefined) {
    never.push({ dir: normalizeTaskPath(task.files.solutionDir), reason: "solution" });
  }
  for (const check of task.testing?.misconceptionChecks ?? []) {
    never.push({ dir: normalizeTaskPath(check.dir), reason: "misconception_check" });
  }
  if (task.exam?.variantBDir !== undefined) {
    never.push({ dir: normalizeTaskPath(task.exam.variantBDir), reason: "exam_variant" });
  }
  const statement =
    task.files.statement === undefined ? undefined : normalizeTaskPath(task.files.statement);

  const roots: { readonly dir: string; readonly mode: AssignmentFileMode }[] = [
    { dir: normalizeTaskPath(task.files.starterDir), mode: "editable" },
    ...(task.testing?.tiers ?? []).map((tier) => ({
      dir: normalizeTaskPath(tier.dir),
      mode: tier.visibleToStudents ? ("readonly" as const) : ("hidden" as const),
    })),
  ];
  roots.sort(
    (a, b) => b.dir.length - a.dir.length || MODE_RANK[b.mode] - MODE_RANK[a.mode],
  );

  const withheldReason = (path: string): WithheldTaskFileReason | undefined => {
    if (MANIFEST_FILE_NAMES.has(path.slice(path.lastIndexOf("/") + 1).toLowerCase())) {
      return "manifest";
    }
    if (path === statement) {
      return "statement";
    }
    return never.find((entry) => isInside(path, entry.dir))?.reason;
  };

  const withheld: WithheldTaskFile[] = [];
  const conflicts: TaskFileConflict[] = [];
  const byTarget = new Map<
    string,
    { readonly source: string; readonly content: string; readonly mode: AssignmentFileMode }
  >();
  for (const file of sourceFiles) {
    const source = normalizeTaskPath(file.path);
    const reason = withheldReason(source);
    const root =
      reason === undefined ? roots.find(({ dir }) => isInside(source, dir)) : undefined;
    if (root === undefined) {
      withheld.push({ path: source, reason: reason ?? "unlisted" });
      continue;
    }
    // A tier may name a single file instead of a directory.
    const target =
      source === root.dir
        ? source.slice(source.lastIndexOf("/") + 1)
        : source.slice(root.dir === "" ? 0 : root.dir.length + 1);
    const candidate = { source, content: file.content, mode: root.mode };
    const existing = byTarget.get(target);
    if (existing === undefined) {
      byTarget.set(target, candidate);
      continue;
    }
    const candidateWins = MODE_RANK[candidate.mode] > MODE_RANK[existing.mode];
    if (candidateWins) {
      byTarget.set(target, candidate);
    }
    conflicts.push({
      path: target,
      keptSource: candidateWins ? source : existing.source,
      droppedSource: candidateWins ? existing.source : source,
    });
  }

  return {
    starterFiles: [...byTarget].map(([path, { content, mode }]) =>
      mode === "editable" ? { path, content } : { path, content, mode },
    ),
    withheld,
    conflicts,
  };
}

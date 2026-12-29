import { createHash } from "node:crypto";
import type { AgentAssignmentContext, AgentLatestCheck, AgentSubmission } from "@oide/contracts";

/**
 * Submissions with the same code are one question to the model. Line endings, trailing spaces and
 * blank lines do not count; every copy keeps its own line numbers for the hints.
 */

/** A file the learner has worked on. */
export interface SubmissionFile {
  readonly path: string;
  readonly sha256: string;
  /** Without line endings. */
  readonly lines: readonly string[];
  /** Numbers of the lines that are not blank, counted from 1. */
  readonly codeLines: readonly number[];
}

export interface PreparedSubmission {
  readonly submission: AgentSubmission;
  readonly files: readonly SubmissionFile[];
  /** Files the learner could change, but did not. */
  readonly unchangedPaths: readonly string[];
}

/** Submissions that differ in nothing that matters for a hint. */
export interface SubmissionGroup {
  readonly key: string;
  /** The first one is shown to the model. */
  readonly members: readonly PreparedSubmission[];
}

function splitLines(content: string): string[] {
  return content.split("\n").map((line) => line.trimEnd());
}

function codeOf(lines: readonly string[]): string[] {
  return lines.filter((line) => line !== "");
}

function prepareSubmission(
  submission: AgentSubmission,
  starterCode: ReadonlyMap<string, string>,
): PreparedSubmission {
  const files: SubmissionFile[] = [];
  const unchangedPaths: string[] = [];
  for (const file of submission.files) {
    if (file.readOnly) {
      continue; // Part of the task.
    }
    const path = file.path.untrusted;
    const lines = splitLines(file.content.untrusted);
    if (starterCode.get(path) === codeOf(lines).join("\n")) {
      unchangedPaths.push(path);
      continue;
    }
    files.push({
      path,
      sha256: file.sha256,
      lines,
      codeLines: lines.flatMap((line, index) => (line === "" ? [] : [index + 1])),
    });
  }
  const byPath = (a: string, b: string) => (a < b ? -1 : 1);
  return {
    submission,
    files: files.sort((a, b) => byPath(a.path, b.path)),
    unchangedPaths: unchangedPaths.sort(byPath),
  };
}

/**
 * Only those somebody has worked on. Other blank lines, a new file without code or a deleted
 * starter file leave nothing to give a hint on; a starter file whose code is gone counts.
 */
export function prepareSubmissions(
  context: AgentAssignmentContext,
  submissions: readonly AgentSubmission[],
): readonly PreparedSubmission[] {
  const starterCode = new Map(
    context.starterFiles.map((file) => [file.path, codeOf(splitLines(file.content)).join("\n")]),
  );
  return submissions
    .filter((submission) => !submission.unchangedFromStarter)
    .map((submission) => prepareSubmission(submission, starterCode))
    .filter(({ files }) =>
      files.some((file) => file.codeLines.length > 0 || starterCode.has(file.path)),
    );
}

export function groupSubmissions(
  submissions: readonly PreparedSubmission[],
): readonly SubmissionGroup[] {
  const groups = new Map<string, PreparedSubmission[]>();
  for (const prepared of submissions) {
    const key = groupKeyOf(prepared);
    const members = groups.get(key);
    if (members === undefined) {
      groups.set(key, [prepared]);
    } else {
      members.push(prepared);
    }
  }
  return [...groups].map(([key, members]) => ({ key, members }));
}

function groupKeyOf(prepared: PreparedSubmission): string {
  const { submission, files, unchangedPaths } = prepared;
  // The same place in each copy, whatever its line number.
  const toCodeLine = (path: string, line: number) =>
    files.find((file) => file.path === path)?.codeLines.filter((number) => number <= line)
      .length ?? line;
  return createHash("sha256")
    .update(
      JSON.stringify([
        submission.moduleKind,
        // The same word may be a placeholder in one copy and a variable in the other.
        submission.placeholderLabels,
        files.map((file) => [file.path, codeOf(file.lines)]),
        unchangedPaths,
        describeCheck(submission.latestCheck, toCodeLine),
      ]),
    )
    .digest("hex");
}

const MAX_LISTED_RESULTS = 20;

/** Texts of learners are quoted, so that they cannot pose as another part of the prompt. */
export function describeCheck(
  check: AgentLatestCheck | null,
  toLine: (path: string, line: number) => number = (_path, line) => line,
): string {
  if (check === null || !check.isCurrent) {
    return "Automatische Prüfung: Für diesen Stand liegt kein Ergebnis vor.";
  }
  const { tests, diagnostics } = check.details.untrusted;
  const failed = tests.filter((test) => !test.passed);
  return [
    // `passed` is false then, too, but no test has failed.
    check.totalTests === 0
      ? "Automatische Prüfung: Es lief kein Test."
      : `Automatische Prüfung: ${check.passedTests} von ${check.totalTests} Tests bestanden.`,
    ...(check.errorCode !== null
      ? [`Sie wurde nicht zu Ende geführt (${check.errorCode}).`]
      : []),
    ...diagnostics.slice(0, MAX_LISTED_RESULTS).map(({ severity, message, file, line }) => {
      const place =
        file === undefined
          ? ""
          : ` in ${JSON.stringify(file)}${line === undefined ? "" : `, Zeile ${toLine(file, line)}`}`;
      return `- Meldung (${severity})${place}: ${JSON.stringify(message)}`;
    }),
    ...failed.slice(0, MAX_LISTED_RESULTS).map(({ name, hidden, message }) => {
      const reason = message === undefined ? "" : `: ${JSON.stringify(message)}`;
      return `- Nicht bestanden${hidden ? " (versteckter Test)" : ""}: ${JSON.stringify(name)}${reason}`;
    }),
  ].join("\n");
}

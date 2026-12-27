import type { AgentHintCategory } from "@oide/contracts";
import { Value } from "@oide/contracts";
import type { SubmissionFile } from "./submission-group.js";

/** What the model has to answer, and what is checked although the schema was sent along. */

export const MAX_HINTS = 3;
const MAX_TITLE_LENGTH = 120;
const MAX_BODY_LENGTH = 2000;
const MAX_LABEL_LENGTH = 80;
const MAX_SUMMARY_LENGTH = 4000;
const MAX_QUESTION_LENGTH = 400;

const CATEGORIES = ["error", "requirement", "hint", "praise", "question"] as const;

/**
 * The same for all submissions: a server may put it into the prompt. Limits are left out because
 * many servers do not support them; `parseHints` checks them.
 */
export const HINTS_SCHEMA = {
  type: "object",
  properties: {
    hints: {
      type: "array",
      items: {
        type: "object",
        properties: {
          file: { type: "integer" },
          startLine: { type: "integer" },
          endLine: { type: "integer" },
          category: { type: "string", enum: CATEGORIES },
          mistake: { type: "string" },
          title: { type: "string" },
          body: { type: "string" },
        },
        required: ["file", "startLine", "endLine", "category", "mistake", "title", "body"],
        additionalProperties: false,
      },
    },
  },
  required: ["hints"],
  additionalProperties: false,
} as const;

export const PLENUM_SCHEMA = {
  type: "object",
  properties: { summary: { type: "string" }, guideQuestion: { type: "string" } },
  required: ["summary", "guideQuestion"],
  additionalProperties: false,
} as const;

/** A hint for every copy of the code. */
export interface GroupHint {
  /** Positions in `files` and `codeLines`; `null` if it is about the whole submission. */
  readonly anchor: {
    readonly fileIndex: number;
    readonly firstCodeLine: number;
    readonly lastCodeLine: number;
  } | null;
  readonly category: AgentHintCategory;
  /** Short name of the mistake; `null` for praise and the like. */
  readonly mistake: string | null;
  readonly title: string;
  readonly body: string;
}

export interface PlenumText {
  readonly summary: string;
  readonly guideQuestion: string;
}

/** The answer cannot be used; `problems` tells the model why. */
export class InvalidAnswerError extends Error {
  override readonly name = "InvalidAnswerError";
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(problems[0]);
    this.problems = problems;
  }
}

function parseAnswer(content: string, schema: object): unknown {
  // Some models think aloud or wrap the JSON in a code block in spite of the schema.
  const json = content
    .replace(/^\s*<think>[\s\S]*?<\/think>/, "")
    .replace(/^\s*```(?:json)?\s*\n([\s\S]*?)\n\s*```\s*$/, "$1");
  let answer: unknown;
  try {
    answer = JSON.parse(json);
  } catch {
    throw new InvalidAnswerError(["Die Antwort ist kein gültiges JSON"]);
  }
  const errors = [...Value.Errors(schema, answer)].filter((error) => error.keyword !== "boolean");
  if (errors.length > 0) {
    throw new InvalidAnswerError(
      errors.slice(0, 5).map(({ instancePath, message }) => `${instancePath} ${message}`.trim()),
    );
  }
  return answer;
}

/**
 * A label ends up in the checkpoint and in the prompts for other submissions, so it must not quote
 * the code. "Strings mit == verglichen" is fine.
 */
function quotesCode(label: string, files: readonly SubmissionFile[]): boolean {
  if (/[`{}[\];=<>\\\n]/.test(label.replaceAll("==", ""))) {
    return true;
  }
  // Words like `anzahlKunden` or `max_wert`; `NullPointerException` only if the code has it.
  const identifiers = label.match(/[\p{L}\p{N}_]*(?:\p{Ll}\p{Lu}|_|\p{L}\p{N})[\p{L}\p{N}_]*/gu) ?? [];
  return identifiers.some((word) =>
    files.some((file) => file.lines.some((line) => line.includes(word))),
  );
}

const PLACEHOLDER_RE =
  /(person|nachname|pseudonym|familienname)[ _]?\d+(@example\.invalid)?/gi;

/**
 * Whether the text names a placeholder: `Person2` is somebody else in every submission. Learners
 * may have a variable `person1` themselves; the server then calls people `Pseudonym1` instead.
 */
function namesPlaceholder(text: string, files: readonly SubmissionFile[]): boolean {
  return Array.from(text.matchAll(PLACEHOLDER_RE)).some(([word, label, address]) => {
    const isUsual = /^(?:person|nachname)$/i.test(label!);
    const isOwnWord = files.some(
      (file) =>
        file.lines.some((line) => line.includes(word)) &&
        (!file.redacted ||
          (isUsual && file.lines.some((line) => /(?:pseudonym|familienname)\d/i.test(line)))),
    );
    return address !== undefined || !isOwnWord;
  });
}

/** `value` leaves out what cannot be used; `problems` tells the model what that was. */
export interface ParsedAnswer<T> {
  readonly value: T;
  readonly problems: readonly string[];
}

export function parseHints(
  content: string,
  files: readonly SubmissionFile[],
  hasTextLines: boolean,
): ParsedAnswer<readonly GroupHint[]> {
  const { hints } = parseAnswer(content, HINTS_SCHEMA) as {
    hints: readonly {
      file: number;
      startLine: number;
      endLine: number;
      category: AgentHintCategory;
      mistake: string;
      title: string;
      body: string;
    }[];
  };
  const problems: string[] = [];
  if (hints.length > MAX_HINTS) {
    problems.push(`Es sind ${hints.length} Hinweise, höchstens ${MAX_HINTS} sind erlaubt`);
  }
  const usable = hints.slice(0, MAX_HINTS).flatMap((hint, index): GroupHint[] => {
    let isUsable = true;
    const complain = (problem: string) => {
      isUsable = false;
      problems.push(`/hints/${index} ${problem}`);
    };
    const title = hint.title.trim();
    const body = hint.body.trim();
    if (title === "" || title.length > MAX_TITLE_LENGTH) {
      complain(`title braucht 1 bis ${MAX_TITLE_LENGTH} Zeichen`);
    }
    if (body === "" || body.length > MAX_BODY_LENGTH) {
      complain(`body braucht 1 bis ${MAX_BODY_LENGTH} Zeichen`);
    }
    if (namesPlaceholder(`${title}\n${body}`, files)) {
      complain("enthält einen Platzhalter wie „Person1“");
    }
    const anchor = hasTextLines ? findAnchor(hint, files, complain) : null;

    let mistake: string | null = null;
    if (hint.category === "error" || hint.category === "requirement") {
      const label = hint.mistake.trim();
      // Without a label the hint is still good, it only belongs to no group.
      if (
        label.length > MAX_LABEL_LENGTH ||
        clusterKeyOf(label) === "" ||
        namesPlaceholder(label, files) ||
        quotesCode(label, files)
      ) {
        problems.push(
          `/hints/${index} mistake braucht bei ${hint.category} 1 bis ${MAX_LABEL_LENGTH} Zeichen, ohne Code und ohne Bezeichner aus der Abgabe`,
        );
      } else {
        mistake = label;
      }
    }
    return isUsable ? [{ anchor, category: hint.category, mistake, title, body }] : [];
  });
  if (hints.length > 0 && usable.length === 0) {
    throw new InvalidAnswerError(problems);
  }
  return { value: usable, problems };
}

function findAnchor(
  hint: { readonly file: number; readonly startLine: number; readonly endLine: number },
  files: readonly SubmissionFile[],
  complain: (problem: string) => void,
): GroupHint["anchor"] {
  if (hint.file === 0) {
    return null;
  }
  const file = files[hint.file - 1];
  if (file === undefined) {
    complain(`file ${hint.file} gibt es nicht, es sind ${files.length} Dateien`);
    return null;
  }
  const { startLine, endLine } = hint;
  const firstCodeLine = file.codeLines.findIndex((line) => line >= startLine);
  const lastCodeLine = file.codeLines.findLastIndex((line) => line <= endLine);
  if (
    startLine < 1 ||
    endLine > file.lines.length ||
    firstCodeLine === -1 ||
    firstCodeLine > lastCodeLine
  ) {
    complain(
      `Zeile ${startLine} bis ${endLine} gibt es in Datei ${hint.file} nicht oder sie ist leer; die Datei hat ${file.lines.length} Zeilen`,
    );
    return null;
  }
  return { fileIndex: hint.file - 1, firstCodeLine, lastCodeLine };
}

export function parsePlenumText(content: string): ParsedAnswer<PlenumText> {
  const answer = parseAnswer(content, PLENUM_SCHEMA) as PlenumText;
  const summary = answer.summary.trim();
  const guideQuestion = answer.guideQuestion.trim();
  const problems = [
    ...(summary === "" || summary.length > MAX_SUMMARY_LENGTH
      ? [`summary braucht 1 bis ${MAX_SUMMARY_LENGTH} Zeichen`]
      : []),
    ...(guideQuestion === "" || guideQuestion.length > MAX_QUESTION_LENGTH
      ? [`guideQuestion braucht 1 bis ${MAX_QUESTION_LENGTH} Zeichen`]
      : []),
  ];
  if (problems.length > 0) {
    throw new InvalidAnswerError(problems);
  }
  return { value: { summary, guideQuestion }, problems };
}

/** `clusterKey` of a label: "Leere Liste nicht beachtet." and "leere Liste nicht beachtet" agree. */
export function clusterKeyOf(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-|-$/g, "");
}

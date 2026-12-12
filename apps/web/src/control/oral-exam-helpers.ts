export type OralExamQuestionCategory =
  | "recursion"
  | "loop"
  | "nrw_ds"
  | "null_empty"
  | "string_equals"
  | "sql"
  | "edge_case"
  | "complexity"
  | "modification";

export interface OralExamQuestion {
  readonly id: string;
  readonly category: OralExamQuestionCategory;
  readonly labelDe: string;
  readonly questionDe: string;
  readonly filePath?: string;
  readonly line?: number;
}

export interface OralExamSourceFile {
  readonly path: string;
  readonly content: string;
}

export type OralRubricLevel =
  | "secure"
  | "with_hint"
  | "partially_unsure"
  | "unexplainable";

export interface OralRubricOption {
  readonly id: OralRubricLevel;
  readonly labelDe: string;
  readonly reviewStatus: "reviewed" | "needs_revision";
}

export const ORAL_RUBRIC_OPTIONS: readonly OralRubricOption[] = [
  {
    id: "secure",
    labelDe: "Sicher erklärt",
    reviewStatus: "reviewed",
  },
  {
    id: "with_hint",
    labelDe: "Mit Impuls erklärt",
    reviewStatus: "reviewed",
  },
  {
    id: "partially_unsure",
    labelDe: "Teilweise unsicher",
    reviewStatus: "needs_revision",
  },
  {
    id: "unexplainable",
    labelDe: "Nicht erklärbar",
    reviewStatus: "needs_revision",
  },
];

export const ORAL_EXAM_DEFAULT_SECONDS = 300;
export const MAX_ORAL_PROTOCOL_LENGTH = 3900;
export const MAX_ORAL_FUNCTION_NAME_LENGTH = 60;

const MAX_FILES_TO_SCAN = 20;
const MAX_CHARS_PER_FILE = 65_536;
const MAX_LINES_PER_FILE = 600;
const MAX_QUESTIONS = 5;
const MIN_QUESTIONS = 3;

const CONTROL_KEYWORDS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "return",
  "new",
  "else",
  "super",
  "this",
  "synchronized",
  "class",
]);

function isIdentChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    ch === "_"
  );
}

/**
 * Extracts a function or method name declared on a single line (Java, Python, JS)
 * using simple linear scanning (zero backtracking regexes).
 */
function extractDeclaredFunctionName(line: string): string | null {
  const trimmed = line.trim();
  if (
    trimmed.length === 0 ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("--") ||
    trimmed.startsWith("/*") ||
    trimmed.startsWith("*")
  ) {
    return null;
  }

  // Python: `def foo(...):`
  if (trimmed.startsWith("def ")) {
    const rest = trimmed.slice(4).trimStart();
    const parenIdx = rest.indexOf("(");
    if (parenIdx > 0) {
      const name = rest.slice(0, parenIdx).trim();
      if (
        name.length > 0 &&
        name.length <= MAX_ORAL_FUNCTION_NAME_LENGTH &&
        !CONTROL_KEYWORDS.has(name)
      ) {
        return name;
      }
    }
    return null;
  }

  // JS/TS: `function foo(...)`
  if (trimmed.startsWith("function ")) {
    const rest = trimmed.slice(9).trimStart();
    const parenIdx = rest.indexOf("(");
    if (parenIdx > 0) {
      const name = rest.slice(0, parenIdx).trim();
      if (
        name.length > 0 &&
        name.length <= MAX_ORAL_FUNCTION_NAME_LENGTH &&
        !CONTROL_KEYWORDS.has(name)
      ) {
        return name;
      }
    }
    return null;
  }

  // Java method declaration heuristic: has `(` and `{`, does not end with `;`
  const parenIdx = trimmed.indexOf("(");
  if (
    parenIdx > 0 &&
    !trimmed.endsWith(";") &&
    (trimmed.includes("{") ||
      trimmed.startsWith("public ") ||
      trimmed.startsWith("private ") ||
      trimmed.startsWith("protected ") ||
      trimmed.startsWith("static "))
  ) {
    const beforeParen = trimmed.slice(0, parenIdx).trimEnd();
    const parts = beforeParen.split(/\s+/);
    if (parts.length >= 2) {
      const candidate = parts[parts.length - 1]!;
      if (
        candidate.length > 0 &&
        candidate.length <= MAX_ORAL_FUNCTION_NAME_LENGTH &&
        !CONTROL_KEYWORDS.has(candidate) &&
        !candidate.includes(".") &&
        !candidate.includes("=")
      ) {
        return candidate;
      }
    }
  }

  return null;
}

/**
 * Checks whether `line` contains a standalone call to `fnName(...)`.
 */
function containsFunctionCall(line: string, fnName: string): boolean {
  let start = 0;
  while (start < line.length) {
    const idx = line.indexOf(fnName, start);
    if (idx === -1) {
      return false;
    }
    const beforeOk = idx === 0 || !isIdentChar(line[idx - 1]!);
    const afterIdx = idx + fnName.length;
    if (beforeOk && afterIdx < line.length) {
      let j = afterIdx;
      while (j < line.length && (line[j] === " " || line[j] === "\t")) {
        j += 1;
      }
      if (line[j] === "(") {
        return true;
      }
    }
    start = idx + fnName.length;
  }
  return false;
}

function isCommentLine(trimmed: string): boolean {
  return (
    trimmed.startsWith("//") ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("--") ||
    trimmed.startsWith("/*") ||
    trimmed.startsWith("*")
  );
}

/**
 * Deterministic, 100% client-side analyzer that inspects student code with strict
 * line/char budgets and returns 3–5 concrete, line-referenced German comprehension
 * questions for a 5-minute oral exam.
 */
export function generateOralExamQuestions(
  files: readonly OralExamSourceFile[],
): readonly OralExamQuestion[] {
  const questions: OralExamQuestion[] = [];
  const seenCategories = new Set<OralExamQuestionCategory>();

  const addQuestion = (q: OralExamQuestion): void => {
    if (questions.length >= MAX_QUESTIONS || seenCategories.has(q.category)) {
      return;
    }
    seenCategories.add(q.category);
    questions.push(q);
  };

  const limitedFiles = files.slice(0, MAX_FILES_TO_SCAN);

  for (const file of limitedFiles) {
    if (questions.length >= MAX_QUESTIONS) {
      break;
    }
    const bounded = file.content.slice(0, MAX_CHARS_PER_FILE);
    const lines = bounded.split(/\r?\n/).slice(0, MAX_LINES_PER_FILE);

    let currentFn: string | null = null;
    let currentFnLine = 0;
    let hasSqlKeyword = false;

    for (let i = 0; i < lines.length; i += 1) {
      if (questions.length >= MAX_QUESTIONS) {
        break;
      }
      const rawLine = lines[i]!;
      const trimmed = rawLine.trim();
      const lineNo = i + 1;
      if (trimmed.length === 0 || isCommentLine(trimmed)) {
        continue;
      }

      // 1. Track declared method/function and detect recursion
      const declared = extractDeclaredFunctionName(rawLine);
      if (declared !== null) {
        currentFn = declared;
        currentFnLine = lineNo;
      } else if (
        currentFn !== null &&
        lineNo > currentFnLine &&
        containsFunctionCall(trimmed, currentFn)
      ) {
        addQuestion({
          id: `recursion-${file.path}-${lineNo}`,
          category: "recursion",
          labelDe: `Rekursion (Z. ${lineNo})`,
          questionDe: `In Zeile ${lineNo} ruft sich die Methode „${currentFn}“ selbst auf — was verhindert eine Endlosschleife (Abbruchbedingung)?`,
          filePath: file.path,
          line: lineNo,
        });
      }

      // 2. While loop termination
      if (
        !seenCategories.has("loop") &&
        (trimmed.startsWith("while ") ||
          trimmed.startsWith("while(") ||
          trimmed.includes(" while(") ||
          trimmed.includes(" while "))
      ) {
        addQuestion({
          id: `while-${file.path}-${lineNo}`,
          category: "loop",
          labelDe: `Schleife (Z. ${lineNo})`,
          questionDe: `Warum terminiert die while-Schleife ab Zeile ${lineNo} garantiert?`,
          filePath: file.path,
          line: lineNo,
        });
      }

      // 3. NRW Linear/Tree data structures
      if (!seenCategories.has("nrw_ds")) {
        const matchedDs = ["Queue", "Stack", "BinaryTree", "BinarySearchTree", "List"].find(
          (ds) =>
            trimmed.includes(`${ds}<`) ||
            trimmed.includes(`new ${ds}`) ||
            trimmed.includes(` ${ds} `),
        );
        if (matchedDs !== undefined) {
          addQuestion({
            id: `nrw-ds-${file.path}-${lineNo}`,
            category: "nrw_ds",
            labelDe: `${matchedDs} (Z. ${lineNo})`,
            questionDe:
              matchedDs === "Queue" || matchedDs === "Stack"
                ? `Was passiert mit dem ursprünglichen Inhalt von ${matchedDs} nach deinem Durchlauf (ab Zeile ${lineNo})?`
                : `Wie bewegst du den Zugriff/Zeiger in ${matchedDs} (Zeile ${lineNo}), ohne Elemente zu verlieren?`,
            filePath: file.path,
            line: lineNo,
          });
        }
      }

      // 4. Null / empty handling (.front(), .getContent(), .top(), null)
      if (
        !seenCategories.has("null_empty") &&
        (trimmed.includes(".front()") ||
          trimmed.includes(".getContent()") ||
          trimmed.includes(".top()") ||
          trimmed.includes("== null") ||
          trimmed.includes("!= null") ||
          trimmed.includes("isEmpty()"))
      ) {
        addQuestion({
          id: `null-empty-${file.path}-${lineNo}`,
          category: "null_empty",
          labelDe: `Leerfall (Z. ${lineNo})`,
          questionDe: `Wie verhält sich dein Code rund um Zeile ${lineNo} im Leerfall (isEmpty() / null)?`,
          filePath: file.path,
          line: lineNo,
        });
      }

      // 5. String comparison / .equals(...)
      if (
        !seenCategories.has("string_equals") &&
        (trimmed.includes(".equals(") ||
          trimmed.includes(".equalsIgnoreCase(") ||
          (trimmed.includes("String") && trimmed.includes("==")))
      ) {
        addQuestion({
          id: `string-equals-${file.path}-${lineNo}`,
          category: "string_equals",
          labelDe: `String-Vergleich (Z. ${lineNo})`,
          questionDe: `In Zeile ${lineNo} werden Zeichenketten verglichen — warum ist hier .equals(...) statt == wichtig?`,
          filePath: file.path,
          line: lineNo,
        });
      }

      // 6. SQL JOIN / GROUP BY / HAVING
      const upper = trimmed.toUpperCase();
      if (
        upper.includes("SELECT ") ||
        upper.includes("FROM ") ||
        file.path.toLowerCase().endsWith(".sql")
      ) {
        hasSqlKeyword = true;
      }
      if (
        !seenCategories.has("sql") &&
        hasSqlKeyword &&
        (upper.includes("JOIN ") ||
          upper.includes("GROUP BY") ||
          upper.includes("HAVING "))
      ) {
        addQuestion({
          id: `sql-${file.path}-${lineNo}`,
          category: "sql",
          labelDe: `SQL-Klausel (Z. ${lineNo})`,
          questionDe: `Zeile ${lineNo}: Warum wird hier HAVING statt WHERE bzw. genau dieser JOIN-Typ genutzt?`,
          filePath: file.path,
          line: lineNo,
        });
      }

      // 7. Python for-loop fallback if no while-loop was found yet
      if (
        !seenCategories.has("loop") &&
        file.path.toLowerCase().endsWith(".py") &&
        trimmed.startsWith("for ") &&
        trimmed.includes(" in ")
      ) {
        addQuestion({
          id: `py-for-${file.path}-${lineNo}`,
          category: "loop",
          labelDe: `for-Schleife (Z. ${lineNo})`,
          questionDe: `Wie oft läuft die for-Schleife in Zeile ${lineNo} durch, und welchen Wert hat die Laufvariable im letzten Schritt?`,
          filePath: file.path,
          line: lineNo,
        });
      }
    }
  }

  // Always fill up to at least 3 (and up to 5) with didactic fallback questions
  const fallbacks: readonly OralExamQuestion[] = [
    {
      id: "fallback-edge-case",
      category: "edge_case",
      labelDe: "Randfall & Test",
      questionDe:
        "Welcher Randfall (z. B. leere Eingabe, nur ein Element oder ungültiger Wert) wäre für deinen Code besonders kritisch?",
    },
    {
      id: "fallback-modification",
      category: "modification",
      labelDe: "Änderungsimpuls",
      questionDe:
        "Was müsstest du an deiner Lösung ändern, wenn sich die Bedingung oder Ausgabeanforderung leicht verschiebt?",
    },
    {
      id: "fallback-complexity",
      category: "complexity",
      labelDe: "Aufwand & Struktur",
      questionDe:
        "Wie verändert sich die Laufzeit deines Codes, wenn sich die Eingabegröße verzehnfacht?",
    },
  ];

  for (const fb of fallbacks) {
    if (questions.length >= MIN_QUESTIONS) {
      break;
    }
    addQuestion(fb);
  }

  return questions.slice(0, MAX_QUESTIONS);
}

/**
 * Formats remaining countdown seconds as `MM:SS`.
 */
export function formatCountdownTimer(totalSeconds: number): string {
  const safe = Number.isFinite(totalSeconds)
    ? Math.max(0, Math.trunc(totalSeconds))
    : 0;
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export interface OralExamProtocolInput {
  readonly rubric: OralRubricLevel;
  readonly elapsedSeconds: number;
  readonly questions: readonly OralExamQuestion[];
  readonly checkedQuestionIds: readonly string[];
  readonly notes: string;
}

/**
 * Builds a structured German oral-exam protocol string suitable for persisting
 * via `POST /api/v2/courses/:courseId/submissions/:workspaceId/feedback`.
 */
export function formatOralExamProtocol(input: OralExamProtocolInput): string {
  const rubricOption =
    ORAL_RUBRIC_OPTIONS.find((opt) => opt.id === input.rubric) ??
    ORAL_RUBRIC_OPTIONS[0]!;
  const checkedSet = new Set(input.checkedQuestionIds);
  const lines: string[] = [
    `[Kurzgespräch 5 Min.] Einschätzung: ${rubricOption.labelDe} (Dauer: ${formatCountdownTimer(input.elapsedSeconds)})`,
  ];

  if (input.questions.length > 0) {
    lines.push("Besprochene Fragen:");
    for (const q of input.questions) {
      const mark = checkedSet.has(q.id) ? "[x]" : "[ ]";
      lines.push(`- ${mark} ${q.labelDe}: ${q.questionDe}`);
    }
  }

  const trimmedNotes = input.notes.trim();
  if (trimmedNotes.length > 0) {
    lines.push(`Notiz: ${trimmedNotes}`);
  }

  const joined = lines.join("\n");
  if (joined.length > MAX_ORAL_PROTOCOL_LENGTH) {
    return `${joined.slice(0, MAX_ORAL_PROTOCOL_LENGTH - 1)}…`;
  }
  return joined;
}

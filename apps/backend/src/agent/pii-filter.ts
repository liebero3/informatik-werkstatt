import type { DatabaseSync } from "node:sqlite";

/**
 * Replaces the names and e-mail addresses of a course in student files before an AI agent reads
 * them. This is pseudonymisation, not anonymisation: nicknames, typos, names inside identifiers,
 * lower-case names that are everyday words (`max`) and, outside of file names, lower-case surnames
 * (`klein` is mostly a word) stay readable.
 *
 * - Names are only replaced in comments, strings, prose and file names, so `Math.max` survives a
 *   learner called Max. E-mail addresses are replaced everywhere, in Python code only those of the
 *   course: `X@W.sum()` multiplies matrices.
 * - Placeholders are numbered per submission: `Person 1` is always its owner, everybody else
 *   gets the next free number. Two submissions can therefore not be linked through them.
 * - No replacement spans a line break. `Redaction.toOriginalColumn` maps columns back.
 */

export interface PersonIdentity {
  readonly id: number;
  readonly username: string;
  readonly display_name: string;
  readonly first_name: string;
  readonly last_name: string;
  readonly email: string | null;
}

const PERSON_COLUMNS = "id, username, display_name, first_name, last_name, email";

/** Everybody whose name may turn up in a submission of this assignment. */
export function readAssignmentPeople(
  db: DatabaseSync,
  assignment: { readonly id: number; readonly courseId: number },
): readonly PersonIdentity[] {
  return db
    .prepare(
      `SELECT ${PERSON_COLUMNS} FROM users
        WHERE id IN (
          SELECT user_id FROM course_memberships WHERE course_id = ?
          UNION SELECT owner_id FROM workspaces WHERE assignment_id = ?
          UNION SELECT wc.user_id
                  FROM workspace_collaborators wc
                  JOIN workspaces w ON w.id = wc.workspace_id
                 WHERE w.assignment_id = ?)
        ORDER BY id`,
    )
    .all(assignment.courseId, assignment.id, assignment.id) as unknown as PersonIdentity[];
}

/** The user and everybody who shares a course with them. */
export function readCoursemates(db: DatabaseSync, userId: number): readonly PersonIdentity[] {
  return db
    .prepare(
      `SELECT ${PERSON_COLUMNS} FROM users
        WHERE id = ?
           OR id IN (SELECT other.user_id
                       FROM course_memberships own
                       JOIN course_memberships other ON other.course_id = own.course_id
                      WHERE own.user_id = ?)
        ORDER BY id`,
    )
    .all(userId, userId) as unknown as PersonIdentity[];
}

/** Parts of account names that name nobody. */
const GENERIC_WORDS = new Set(
  `admin autor benutzer demo dev frau gast gruppe guest herr informatik klasse kurs lehrer lehrerin
   lehrkraft lernende lernender nachname name partner person prof schueler schuelerin schule
   student studentin teacher team test user vorname von van der den dem del und and
   boolean char double int integer string text`.split(/\s+/),
);

/** Names that are also everyday words or built-in functions: only replaced when capitalised. */
const EVERYDAY_WORDS = new Set(
  "art can ernst jade lang list long map mark max min per ring rosa set son sum will".split(" "),
);

interface Word {
  readonly start: number;
  readonly end: number;
  /** Lower case without accents and special letters. */
  readonly folded: string;
  readonly raw: string;
}

const WORD_RE = /[\p{L}\p{M}]+|\p{N}+/gu;
/** Splits `LoesungAnna` as well; used for file names. */
const CAMEL_WORD_RE = /\p{Lu}+(?!\p{Ll})|\p{Lu}?\p{Ll}+|[\p{L}\p{M}]+|\p{N}+/gu;
/** What may stand between the words of one name: `Anna A.`, `anna.a`, `Anna_A`, `A., Anna`. */
const NAME_GAP_RE = /^[ \t\u00a0.,_-]{0,3}$/;
/** The same for account names with an initial: `max.i` is one, "max i" is not. */
const ACCOUNT_GAP_RE = /^[._-]{0,3}$/;
const EMAIL_RE =
  /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]{1,64}@(?:[\p{L}\p{N}-]{1,63}\.)+\p{L}{2,63}(?![\p{L}\p{N}])/gu;

const FILE_EXTENSION = String.raw`\.(?:java|m?js|ts|css|py|sql|json|html?|svg|xml|txt|md|csv)`;
const FILE_EXTENSION_RE = new RegExp(`${FILE_EXTENSION}$`, "i");
const FILE_NAME_RE = new RegExp(
  String.raw`(?<![\p{L}\p{M}\p{N}_-])[\p{L}\p{M}\p{N}_-]{1,120}(?:\.[\p{L}\p{M}\p{N}_-]{1,40}){0,3}${FILE_EXTENSION}(?![\p{L}\p{M}\p{N}_])`,
  "giu",
);

/** Letters that do not decompose into a base letter and an accent. */
const SPECIAL_LETTERS: Readonly<Record<string, string>> = {
  ß: "ss", ẞ: "SS", æ: "ae", Æ: "AE", œ: "oe", Œ: "OE", ı: "i", ł: "l", Ł: "L", ø: "o", Ø: "O",
  đ: "d", Đ: "D", ð: "d", Ð: "D", þ: "th", Þ: "TH", ħ: "h", Ħ: "H", ə: "e", Ə: "E",
};
/** Second common spelling: `Müller` is also written `Mueller`, `Đorđe` also `Djordje`. */
const LONG_SPELLINGS: Readonly<Record<string, string>> = {
  ä: "ae", ö: "oe", ü: "ue", ø: "oe", å: "aa", đ: "dj", ə: "a",
};

/** The spelling on a keyboard without accents: `Yılmaz` becomes `Yilmaz`, `Müller` `Muller`. */
function plain(text: string): string {
  // Nearly every word is; this decides how long a page of submissions blocks the server.
  if (/^\p{ASCII}*$/u.test(text)) {
    return text;
  }
  return text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[^\p{ASCII}]/gu, (letter) => SPECIAL_LETTERS[letter] ?? letter);
}

/** Text and names are compared in this form, so `YILMAZ`, `Yılmaz` and `Yilmaz` are equal. */
function fold(text: string): string {
  return plain(text).toLowerCase();
}

function wordsOf(text: string, pattern: RegExp = WORD_RE): readonly Word[] {
  return Array.from(text.matchAll(pattern), (match) => ({
    start: match.index,
    end: match.index + match[0].length,
    folded: fold(match[0]),
    raw: match[0],
  }));
}

/** Lower-case spellings without accents: `Müller` gives `muller` and `mueller`. */
function spellings(text: string): readonly string[] {
  const long = text
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{ASCII}]/gu, (letter) => LONG_SPELLINGS[letter] ?? letter);
  return [...new Set([fold(text), fold(long)])];
}

function capitalize(text: string): string {
  const lower = text.toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

function isGeneric(word: string): boolean {
  return spellings(word).some((spelling) => GENERIC_WORDS.has(spelling));
}

interface NamePattern {
  readonly words: readonly string[];
  readonly people: number[];
  /** Accepted spellings of the last word without accents; undefined ignores upper and lower case. */
  exact: ReadonlySet<string> | undefined;
  /** What may stand between the words. */
  readonly gap: RegExp;
}

/** Name patterns of a group of people; build once and share it between their submissions. */
export class NameIndex {
  private readonly byFirstWord = new Map<string, NamePattern[]>();
  private readonly byAddress = new Map<string, number>();

  constructor(people: readonly PersonIdentity[]) {
    for (const person of people) {
      this.addPerson(person);
    }
    for (const patterns of this.byFirstWord.values()) {
      patterns.sort((a, b) => b.words.length - a.words.length);
    }
  }

  personByAddress(address: string): number | undefined {
    return this.byAddress.get(fold(address));
  }

  /** Longest name that starts at `words[index]`. In file names lower case is no hint: `mueller.py`. */
  match(
    text: string,
    words: readonly Word[],
    index: number,
    inFileName = false,
  ): { readonly people: readonly number[]; readonly wordCount: number; readonly end: number } | null {
    const first = words[index]!;
    // "Annas Lösung", "Bens Klasse"
    const candidates = first.folded.endsWith("s")
      ? [first.folded, first.folded.slice(0, -1)]
      : [first.folded];
    for (const candidate of candidates) {
      let found: { people: readonly number[]; wordCount: number; end: number } | null = null;
      for (const pattern of this.byFirstWord.get(candidate) ?? []) {
        if (found !== null && pattern.words.length < found.wordCount) {
          break;
        }
        const end = this.matchPattern(pattern, text, words, index, inFileName);
        if (end !== null) {
          // "Martin" may be the first name of one person and the surname of another.
          found = {
            people: found === null ? pattern.people : [...found.people, ...pattern.people],
            wordCount: pattern.words.length,
            end,
          };
        }
      }
      if (found !== null) {
        return found;
      }
    }
    return null;
  }

  private matchPattern(
    pattern: NamePattern,
    text: string,
    words: readonly Word[],
    index: number,
    inFileName: boolean,
  ): number | null {
    for (const [offset, expected] of pattern.words.entries()) {
      const word = words[index + offset];
      if (word === undefined) {
        return null;
      }
      if (
        offset > 0 &&
        !pattern.gap.test(text.slice(words[index + offset - 1]!.end, word.start))
      ) {
        return null;
      }
      const isLast = offset === pattern.words.length - 1;
      const isGenitive =
        isLast &&
        expected.length > 1 &&
        word.folded === `${expected}s` &&
        /s$/i.test(word.raw);
      if (word.folded !== expected && !isGenitive) {
        return null;
      }
      if (isLast) {
        const raw = isGenitive ? word.raw.slice(0, -1) : word.raw;
        const ignoresCase = inFileName && expected.length > 1 && !EVERYDAY_WORDS.has(expected);
        // "GROß" counts as all capitals.
        if (pattern.exact !== undefined && !ignoresCase && !pattern.exact.has(plain(raw.replace(/(?<=\p{Lu})ß/gu, "ẞ")))) {
          return null;
        }
        return isGenitive ? word.end - 1 : word.end;
      }
    }
    return null;
  }

  private addPerson(person: PersonIdentity): void {
    const lettersOf = (text: string) =>
      wordsOf(text)
        .map((word) => word.raw)
        .filter((raw) => /\p{L}/u.test(raw));
    const display = lettersOf(person.display_name).filter((raw) => !isGeneric(raw));
    let first = lettersOf(person.first_name);
    let last = lettersOf(person.last_name);
    if (first.length === 0 && last.length === 0) {
      // Some logins only send a display name.
      first = display.length > 1 ? display.slice(0, -1) : display;
      last = display.length > 1 ? display.slice(-1) : [];
    } else if (first.length === 0 || last.length === 0) {
      // Others only one half of the name.
      const known = new Set([...first, ...last].map(fold));
      const missing = display.filter((raw) => !known.has(fold(raw)));
      if (first.length === 0) {
        first = missing;
      } else {
        last = missing;
      }
    }

    if (display.length > 1) {
      this.addFullName(person.id, display);
    }
    if (first.length > 0 && last.length > 0) {
      for (const given of [first, first.slice(0, 1)]) {
        this.addFullName(person.id, [...given, ...last]);
        if (last[0]!.length > 1) {
          this.addFullName(person.id, [...last, ...given]);
        }
      }
      // "annaschmidt.py", "SchmidtAnna"; shorter ones may be words ("Al So").
      for (const joined of [[...first, ...last], [first[0]!, ...last], [...last, ...first]]) {
        if (last.join("").length > 1 && joined.join("").length >= 6) {
          this.addSequence(person.id, [joined.join("")]);
        }
      }
      // "Anna M."
      this.addFullName(person.id, [first[0]!, last[0]!.charAt(0)]);
    }
    for (const word of first) {
      this.addSingle(person.id, word, EVERYDAY_WORDS.has(fold(word)));
    }
    // Surnames are often nouns ("Klein", "Bauer"), so lower case never means the person.
    for (const word of last) {
      this.addSingle(person.id, word, true);
    }

    this.addAccountName(person.id, person.username);
    this.byAddress.set(fold(person.username), person.id);
    if (person.email !== null) {
      this.byAddress.set(fold(person.email), person.id);
      this.addAccountName(person.id, person.email.split("@")[0]!);
    }
  }

  /** An initial only counts as a capital: "Max A." is a name, "max a" is not. */
  private addFullName(personId: number, words: readonly string[]): void {
    const last = words.at(-1)!;
    this.addSequence(
      personId,
      words,
      last.length === 1 ? new Set([plain(last).toUpperCase()]) : undefined,
    );
  }

  private addAccountName(personId: number, accountName: string): void {
    const words = wordsOf(accountName.split("@")[0]!);
    if (words.length > 1) {
      if (words.some((word) => !isGeneric(word.raw))) {
        const hasInitial = words.some((word) => word.raw.length === 1);
        this.addSequence(
          personId,
          words.map((word) => word.raw),
          undefined,
          hasInitial ? ACCOUNT_GAP_RE : NAME_GAP_RE,
        );
      }
    } else if (words.length === 1) {
      this.addSingle(personId, words[0]!.raw, EVERYDAY_WORDS.has(words[0]!.folded));
    }
  }

  private addSingle(personId: number, word: string, exactCase: boolean): void {
    const minLength = /^\p{N}/u.test(word) ? 5 : 3;
    if (word.length < minLength || isGeneric(word)) {
      return;
    }
    const capitalized = spellings(word).map(capitalize);
    const accepted = EVERYDAY_WORDS.has(fold(word))
      ? capitalized
      : [...capitalized, ...spellings(word).map((own) => own.toUpperCase()), plain(word)];
    const exact = exactCase ? new Set(accepted) : undefined;
    this.addSequence(personId, [word], exact);
  }

  private addSequence(
    personId: number,
    words: readonly string[],
    exact?: ReadonlySet<string>,
    gap: RegExp = NAME_GAP_RE,
  ): void {
    const variants = words.map(spellings);
    for (let variant = 0; variant < 2; variant += 1) {
      const sequence = variants.map((own) => own[Math.min(variant, own.length - 1)]!);
      const patterns = this.byFirstWord.get(sequence[0]!) ?? [];
      this.byFirstWord.set(sequence[0]!, patterns);
      const existing = patterns.find(
        (pattern) =>
          (pattern.exact === undefined) === (exact === undefined) &&
          pattern.gap === gap &&
          pattern.words.join(" ") === sequence.join(" "),
      );
      if (existing === undefined) {
        patterns.push({ words: sequence, people: [personId], exact, gap });
      } else {
        if (!existing.people.includes(personId)) {
          existing.people.push(personId);
        }
        // "Mcdonald" and "McDonald" share a pattern.
        if (existing.exact !== undefined && exact !== undefined) {
          existing.exact = new Set([...existing.exact, ...exact]);
        }
      }
    }
  }
}

type SegmentKind = "code" | "string" | "comment" | "prose";

interface Segment {
  readonly kind: SegmentKind;
  readonly start: number;
  readonly end: number;
  /** True for strings in which `\n` is a line break and not a backslash and an n. */
  readonly escapes?: boolean;
}

// Comments and strings per language. Unterminated ones run to the end of the line or file.
const DOUBLE_QUOTED = String.raw`"(?:\\[^\n]|[^"\\\n]+)*(?:"|\\)?`;
const SINGLE_QUOTED = String.raw`'(?:\\[^\n]|[^'\\\n]+)*(?:'|\\)?`;
const TRIPLE_DOUBLE = String.raw`"""[\s\S]*?(?:"""|$)`;
const TRIPLE_SINGLE = String.raw`'''[\s\S]*?(?:'''|$)`;
const LINE_COMMENT = String.raw`\/\/[^\n]*`;
const BLOCK_COMMENT = String.raw`\/\*[\s\S]*?(?:\*\/|$)`;
const TEMPLATE_LITERAL = "`(?:\\\\[\\s\\S]|[^`\\\\]+)*`?";

const TOKENS = {
  java: [LINE_COMMENT, BLOCK_COMMENT, TRIPLE_DOUBLE, DOUBLE_QUOTED, SINGLE_QUOTED],
  js: [LINE_COMMENT, BLOCK_COMMENT, TEMPLATE_LITERAL, DOUBLE_QUOTED, SINGLE_QUOTED],
  css: [BLOCK_COMMENT, DOUBLE_QUOTED, SINGLE_QUOTED],
  py: ["#[^\\n]*", TRIPLE_DOUBLE, TRIPLE_SINGLE, DOUBLE_QUOTED, SINGLE_QUOTED],
  sql: ["--[^\\n]*", LINE_COMMENT, BLOCK_COMMENT, "'[^']*'?", '"[^"]*"?'],
  json: [DOUBLE_QUOTED],
} as const satisfies Record<string, readonly string[]>;

type Language = keyof typeof TOKENS | "html" | "prose";

function languageOf(path: string): Language {
  switch (/\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase()) {
    case "java":
      return "java";
    case "js":
    case "mjs":
    case "ts":
      return "js";
    case "css":
      return "css";
    case "py":
      return "py";
    case "sql":
      return "sql";
    case "json":
      return "json";
    case "html":
    case "htm":
    case "svg":
    case "xml":
      return "html";
    default:
      return "prose";
  }
}

/** `r"C:\new"` in Python, `String.raw` in JavaScript. */
const RAW_PREFIX_RE = /(?:(?<![\p{L}\p{N}_])(?:r|[bf]r|r[bf])|\bString\.raw)$/iu;

function segmentsOf(text: string, language: Language, base = 0): readonly Segment[] {
  if (language === "prose") {
    return [{ kind: "prose", start: base, end: base + text.length }];
  }
  if (language === "html") {
    return htmlSegments(text);
  }
  const segments: Segment[] = [];
  let position = 0;
  for (const match of text.matchAll(new RegExp(TOKENS[language].join("|"), "g"))) {
    const token = match[0];
    const isComment =
      !/^["'`]/.test(token) || (language === "py" && /^(?:"""|''')/.test(token));
    segments.push({ kind: "code", start: base + position, end: base + match.index });
    position = match.index + token.length;
    // Element ids stay as they are: hints refer to them.
    const isId =
      language === "json" &&
      /"id"\s*:\s*$/.test(text.slice(Math.max(0, match.index - 16), match.index));
    const isRaw = RAW_PREFIX_RE.test(text.slice(Math.max(0, match.index - 12), match.index));
    segments.push({
      kind: isId ? "code" : isComment ? "comment" : "string",
      start: base + match.index,
      end: base + position,
      escapes: language !== "sql" && !isRaw,
    });
  }
  segments.push({ kind: "code", start: base + position, end: base + text.length });
  return segments;
}

function htmlSegments(text: string): readonly Segment[] {
  const segments: Segment[] = [];
  const opening = /<!--|<(script|style)\b[^>]{0,500}>/gi;
  let position = 0;
  for (let match = opening.exec(text); match !== null; match = opening.exec(text)) {
    const bodyStart = match.index + match[0].length;
    const element = match[1]?.toLowerCase();
    const closing = element === undefined ? /-->/g : new RegExp(`</${element}`, "gi");
    closing.lastIndex = bodyStart;
    const bodyEnd = closing.exec(text)?.index ?? text.length;
    segments.push({ kind: "string", start: position, end: bodyStart });
    if (element === undefined) {
      segments.push({ kind: "comment", start: bodyStart, end: bodyEnd });
    } else {
      const language = element === "script" ? "js" : "css";
      // No spread: a long script has more segments than a call may have arguments.
      for (const segment of segmentsOf(text.slice(bodyStart, bodyEnd), language, bodyStart)) {
        segments.push(segment);
      }
    }
    position = bodyEnd;
    opening.lastIndex = bodyEnd;
  }
  segments.push({ kind: "string", start: position, end: text.length });
  return segments;
}

/**
 * "Autor: …", "@author …", "// Name: …": what follows is a name even if nobody knows it.
 * `field` labels also describe data ("Name: wird ausgegeben") and need a capital letter, `loose`
 * ones ("Von: Montag") additionally a first and a last name.
 */
const AUTHOR_LABEL_RE =
  /@author\b|(?<!\p{L})(?:(?:autor(?:in|en)?|author|verfasser(?:in)?|partner(?:in)?)[ \t]{0,9}:|(?:erstellt|bearbeitet|geschrieben|programmiert|entwickelt)[ \t]{1,9}von\b)|^[ \t]{0,40}(?:\/\/+|\/\*+|\*+|#+|--+|"""|''')?[ \t]{0,40}(?:(?<field>(?:name|namen|vorname|nachname|sch(?:ü|ue)ler(?:in)?)[ \t]{0,9}:)|(?<loose>(?:gruppe|von)[ \t]{0,9}:|by\b:?))|[,;][ \t]{0,9}(?<nextField>(?:vorname|nachname)[ \t]{0,9}:)/gimu;
/** `<meta name="author" content="…">`, attributes in any order. `\0`: an escaped quote. */
const AUTHOR_META_RE =
  /<meta\b(?=[^<>]{0,300}\bname=[\0"']{0,2}author\b)[^<>]{0,300}?\bcontent=[\0"']{0,2}/gi;
const JOINING_WORDS = new Set(["und", "and", "mit"]);
const NOT_IN_A_NAME = new Set(
  "am an auf aus der die das fur fuer im in ist klasse mit und and von vom zu zur".split(" "),
);

interface Edit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

export interface SourceFile {
  readonly path: string;
  readonly content: string;
  /** Set for files of the assignment, whose name teachers chose. */
  readonly keepPath?: boolean;
}

/** What the agent sees of one file, and the way back to the stored one. */
export class Redaction {
  readonly path: string;
  readonly originalPath: string;
  readonly content: string;
  readonly redacted: boolean;
  private readonly original: string;
  private readonly edits: readonly Edit[];

  constructor(file: SourceFile, path: string, edits: readonly Edit[]) {
    this.path = path;
    this.originalPath = file.path;
    this.original = file.content;
    this.edits = edits;
    this.content = applyEdits(file.content, edits);
    this.redacted = path !== file.path || edits.length > 0;
  }

  /**
   * Maps a 1-based column of the text the agent read to the stored text. An "end" column is
   * exclusive, as in `TargetRefV1`: it belongs to the character in front of it.
   */
  toOriginalColumn(line: number, column: number, side: "start" | "end"): number {
    let lineStart = 0;
    for (let current = 1; current < line; current += 1) {
      const next = this.original.indexOf("\n", lineStart);
      if (next === -1) {
        return column;
      }
      lineStart = next + 1;
    }
    const nextBreak = this.original.indexOf("\n", lineStart);
    const lineEnd = nextBreak === -1 ? this.original.length : nextBreak;
    const target = column - 1;
    let shift = 0;
    for (const edit of this.edits) {
      if (edit.start < lineStart) {
        continue;
      }
      const shownStart = edit.start - lineStart + shift;
      if (
        edit.start >= lineEnd ||
        target < shownStart ||
        (side === "end" && target === shownStart)
      ) {
        break;
      }
      if (target < shownStart + edit.text.length) {
        return (side === "start" ? edit.start : edit.end) - lineStart + 1;
      }
      shift += edit.text.length - (edit.end - edit.start);
    }
    return target - shift + 1;
  }
}

function applyEdits(text: string, edits: readonly Edit[]): string {
  let result = "";
  let position = 0;
  for (const edit of edits) {
    result += text.slice(position, edit.start) + edit.text;
    position = edit.end;
  }
  return result + text.slice(position);
}

/** `a/b.txt` becomes `a/b_2.txt`; the result always differs from `path`. */
function numberedPath(path: string, copy: number): string {
  const dot = path.indexOf(".", path.lastIndexOf("/") + 1);
  const stemEnd = dot === -1 ? path.length : dot;
  return `${path.slice(0, stemEnd)}_${copy}${path.slice(stemEnd)}`;
}

function fileName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

type PlaceholderStyle = "text" | "identifier";

/** Pseudonymises the files of one submission; use a new instance for every submission. */
export class SubmissionPseudonymizer {
  private readonly numbers = new Map<string, number>();
  private readonly index: NameIndex;
  private readonly ownerId: number;
  private renamedFiles: RenamedFiles | undefined;
  private renamedStems: ReadonlyMap<string, string> = new Map();
  private redactions: readonly Redaction[] = [];
  /** Identifiers in the files the agent sees; collected with the first report. */
  private shownIdentifiers: ReadonlySet<string> | undefined;

  constructor(index: NameIndex, ownerId: number) {
    this.index = index;
    this.ownerId = ownerId;
    this.numbers.set(String(ownerId), 1);
  }

  /** Same order as `files`. Equal input always yields equal output. */
  redactFiles(files: readonly SourceFile[]): readonly Redaction[] {
    const taken = new Set(files.map((file) => file.path));
    // `Anna_Loesung.java` declares `class Anna_Loesung`: both must keep matching. Without such a
    // declaration an equal word is something else, for example `java.util.List`.
    const renamedStems = new Map<string, string>();
    const renamedPaths = new Map<string, string>();
    const renamedNames = new Map<string, string>();
    const modules = moduleNames(files);
    const paths = files.map((file) => {
      if (file.keepPath === true) {
        return file.path;
      }
      const path = this.redactPath(file.path);
      if (path === file.path) {
        return path;
      }
      let unique = path;
      for (let copy = 2; taken.has(unique); copy += 1) {
        unique = numberedPath(path, copy);
      }
      taken.add(unique);
      renamedPaths.set(file.path, unique);
      // In "Anna/Main.java" only the folder changes, "Main.java" alone may be another file.
      const name = fileName(file.path);
      if (fileName(path) !== name && !renamedNames.has(name)) {
        renamedNames.set(name, fileName(unique));
      }
      const original = file.path.split("/");
      const shown = path.split("/");
      const classes = classNames(file.content);
      for (const [position, segment] of unique.split("/").entries()) {
        const stem = original[position]!.split(".")[0]!;
        const newStem = segment.split(".")[0]!;
        // A number that only tells two files apart ("Main_2.java") does not rename the class.
        const hasName = shown[position] !== original[position];
        if (hasName && stem !== newStem && (classes.has(stem) || modules.has(stem))) {
          renamedStems.set(stem, newStem);
        }
      }
      return unique;
    });
    this.renamedFiles =
      renamedPaths.size > 0 ? new RenamedFiles([...renamedPaths, ...renamedNames]) : undefined;
    this.renamedStems = renamedStems;
    this.redactions = files.map(
      (file, position) =>
        new Redaction(file, paths[position]!, this.findEdits(file, renamedStems)),
    );
    this.shownIdentifiers = undefined;
    return this.redactions;
  }

  /** Free text such as console output. In "prose" a label also marks unknown names: "Autor: …". */
  redactText(text: string, kind: "string" | "prose" = "string"): string {
    return applyEdits(text, this.findSegmentEdits(text, kind, "prose", this.renamedStems));
  }

  /**
   * Text about the program, such as compiler errors. It may be older than the files and name a
   * class like `AnnaLoesung` that none of them shows any more.
   */
  redactReport(text: string): string {
    this.shownIdentifiers ??= new Set(
      this.redactions.flatMap(({ content }) => content.match(IDENTIFIER_RE) ?? []),
    );
    const stems = new Map(this.renamedStems);
    for (const word of new Set(text.match(IDENTIFIER_RE))) {
      const isKnown = stems.has(word) || this.shownIdentifiers.has(word);
      if (!isKnown && wordsOf(word, CAMEL_WORD_RE).length > 1) {
        const shown = this.redactPath(word);
        if (shown !== word) {
          stems.set(word, shown);
        }
      }
    }
    return applyEdits(text, this.findSegmentEdits(text, "string", "prose", stems));
  }

  /** The file a report is about, under the name the agent sees. It may be gone, too. */
  redactReportPath(path: string): string {
    const file = this.redactions.find(({ originalPath }) => originalPath === path);
    return file?.path ?? this.redactPath(path);
  }

  redactPath(path: string): string {
    let result = path.normalize("NFC");
    // In "anna@schule.example.java" the extension is no part of the address.
    const stem = result.replace(FILE_EXTENSION_RE, "");
    const inStem = this.findEmails(stem);
    result = applyEdits(result, inStem.length > 0 ? inStem : this.findEmails(result));
    for (const pattern of [WORD_RE, CAMEL_WORD_RE]) {
      result = applyEdits(result, this.findKnownNames(result, wordsOf(result, pattern), "identifier"));
    }
    return result === path.normalize("NFC") ? path : result;
  }

  private findEdits(
    file: SourceFile,
    renamedStems: ReadonlyMap<string, string>,
  ): readonly Edit[] {
    return this.findTextEdits(
      file.content,
      languageOf(file.path),
      withoutImported(file.content, renamedStems),
    );
  }

  private findTextEdits(
    text: string,
    language: Language,
    stems: ReadonlyMap<string, string>,
  ): readonly Edit[] {
    const edits: Edit[] = [];
    /** Web projects are a JSON file with a list of files: `{ "path": …, "content": … }`. */
    let innerPath: string | undefined;
    for (const segment of segmentsOf(text, language)) {
      const part = text.slice(segment.start, segment.end);
      let found: readonly Edit[];
      if (language === "json" && segment.kind === "string") {
        const before = text.slice(Math.max(0, segment.start - 20), segment.start);
        const key = /"(path|content)"\s*:\s*$/.exec(before)?.[1];
        const decoded = decodeJsonString(part);
        const inner =
          key === "content" && innerPath !== undefined
            ? this.findTextEdits(decoded.text, languageOf(innerPath), stems)
            : this.findSegmentEdits(decoded.text, segment.kind, language, stems);
        found = inner.map((edit) => ({
          start: decoded.offsets[edit.start]!,
          end: decoded.offsets[edit.end]!,
          text: JSON.stringify(edit.text).slice(1, -1),
        }));
        if (key !== undefined) {
          innerPath = key === "path" ? decoded.text : undefined;
        }
      } else {
        // In "\nAnna" the n belongs to the escape sequence, not to the name.
        const scanned =
          segment.kind === "string" && segment.escapes === true
            ? part.replace(/\\[ntrbf0"'\\]/g, "\0\0")
            : part;
        found = this.findSegmentEdits(scanned, segment.kind, language, stems);
      }
      // No spread: a file has more names than a call may have arguments.
      for (const edit of found) {
        edits.push({
          ...edit,
          start: edit.start + segment.start,
          end: edit.end + segment.start,
        });
      }
    }
    return edits;
  }

  private findSegmentEdits(
    text: string,
    kind: SegmentKind,
    language: Language,
    stems: ReadonlyMap<string, string>,
  ): readonly Edit[] {
    if (!/[\p{L}\p{N}]/u.test(text)) {
      return [];
    }
    // In CSS code `url(anna.svg)` needs no quotes.
    const hasLinks = kind !== "code" || language === "css";
    // Of two edits for exactly the same place the first one counts.
    const fixed = withoutOverlaps([
      ...(hasLinks ? (this.renamedFiles?.findIn(text) ?? []) : []),
      ...this.findEmails(text, kind === "code" && language === "py"),
      ...findPlaceholders(text),
      ...(kind === "code"
        ? findIdentifiers(text, stems)
        : this.withoutPartsOfNames(text, findIdentifiers(text, stems))),
      ...(hasLinks ? this.findFileNames(text) : []),
    ]);
    if (kind === "code") {
      return fixed;
    }
    // Names are only looked for in what is left, so that no edit cuts another one in half.
    const rest = blankOut(text, fixed);
    const known = byPosition([...fixed, ...this.findKnownNames(rest, wordsOf(rest), "text")]);
    const labels = kind === "string" ? AUTHOR_META_RE : AUTHOR_LABEL_RE;
    return byPosition([
      ...known,
      ...this.findLabelledNames(text, wordsOf(text), known, labels),
    ]);
  }

  /** In "// Anna Li" the name counts, even if there is a `class Anna`. */
  private withoutPartsOfNames(text: string, identifiers: readonly Edit[]): readonly Edit[] {
    if (identifiers.length === 0) {
      return identifiers;
    }
    const names = this.findKnownNames(text, wordsOf(text), "text");
    let index = 0;
    return identifiers.filter((identifier) => {
      while (index < names.length && names[index]!.end < identifier.end) {
        index += 1;
      }
      const name = names[index];
      return (
        name === undefined ||
        name.start > identifier.start ||
        name.end - name.start === identifier.end - identifier.start
      );
    });
  }

  /** Names of files that are not part of the submission, such as `LoesungAnna.java`. */
  private findFileNames(text: string): readonly Edit[] {
    const edits: Edit[] = [];
    for (const match of text.matchAll(FILE_NAME_RE)) {
      const name = this.redactPath(match[0]);
      if (name !== match[0]) {
        edits.push({ start: match.index, end: match.index + match[0].length, text: name });
      }
    }
    return edits;
  }

  private findEmails(text: string, onlyKnown = false): readonly Edit[] {
    const edits: Edit[] = [];
    for (const match of text.matchAll(EMAIL_RE)) {
      const address = match[0];
      const key = this.personKeyOfAddress(address);
      if (!onlyKnown || !key.startsWith("unknown:")) {
        edits.push({
          start: match.index,
          end: match.index + address.length,
          text: `person${this.numberOf(key)}@example.invalid`,
        });
      }
    }
    return edits;
  }

  private personKeyOfAddress(address: string): string {
    const known = this.index.personByAddress(address);
    if (known !== undefined) {
      return String(known);
    }
    const localPart = address.slice(0, address.indexOf("@"));
    const words = wordsOf(localPart);
    const match = words.length > 1 ? this.index.match(localPart, words, 0) : null;
    return match !== null && match.wordCount > 1
      ? this.keyOfPeople(match.people)
      : `unknown:${fold(address)}`;
  }

  private findKnownNames(
    text: string,
    words: readonly Word[],
    style: PlaceholderStyle,
  ): readonly Edit[] {
    const edits: Edit[] = [];
    for (let position = 0; position < words.length; position += 1) {
      const match = this.index.match(text, words, position, style === "identifier");
      if (
        match !== null &&
        !(style === "text" && match.wordCount === 1 && isPartOfId(text, words[position]!))
      ) {
        edits.push({
          start: words[position]!.start,
          end: match.end,
          text: this.placeholder(this.keyOfPeople(match.people), style, text.charAt(match.end)),
        });
        position += match.wordCount - 1;
      }
    }
    return edits;
  }

  /** Names nobody in the course has, recognised by the label in front of them. */
  private findLabelledNames(
    text: string,
    words: readonly Word[],
    known: readonly Edit[],
    labels: RegExp,
  ): readonly Edit[] {
    const edits: Edit[] = [];
    const knownWords = new Set<Word>();
    let knownIndex = 0;
    for (const word of words) {
      while (knownIndex < known.length && known[knownIndex]!.end <= word.start) {
        knownIndex += 1;
      }
      if (knownIndex < known.length && known[knownIndex]!.start < word.end) {
        knownWords.add(word);
      }
    }
    let wordIndex = 0;
    for (const label of text.matchAll(labels)) {
      let previousEnd = label.index + label[0].length;
      while (wordIndex < words.length && words[wordIndex]!.start < previousEnd) {
        wordIndex += 1;
      }
      const { field, nextField, loose } = label.groups ?? {};
      const allowLowerCase = (field ?? nextField ?? loose) === undefined;
      let minWords = loose === undefined ? 1 : 2;
      let group: Word[] = [];
      const closeGroup = () => {
        if (group.length >= minWords) {
          const key = `unknown:${group.map((word) => word.folded).join(" ")}`;
          const end = group.at(-1)!.end;
          edits.push({
            start: group[0]!.start,
            end,
            text: this.placeholder(key, "text", text.charAt(end)),
          });
          minWords = 1;
        }
        group = [];
      };
      for (let count = 0; wordIndex < words.length && count < 12; count += 1) {
        const word = words[wordIndex]!;
        const gap = text.slice(previousEnd, word.start);
        if (gap.includes("\n") || !/^[ .,;:=&+/()@_[\]-]{0,5}$/.test(gap.trim())) {
          break;
        }
        if (JOINING_WORDS.has(word.folded) || knownWords.has(word)) {
          closeGroup();
          minWords = knownWords.has(word) ? 1 : minWords;
        } else {
          const startsUpper = /^\p{Lu}/u.test(word.raw);
          const isNameLike =
            !/^\p{N}/u.test(word.raw) &&
            !isGeneric(word.raw) &&
            !NOT_IN_A_NAME.has(word.folded) &&
            (startsUpper || (allowLowerCase && count < 2));
          if (!isNameLike) {
            break;
          }
          if (/[,;&+/]/.test(gap)) {
            closeGroup();
          }
          group.push(word);
        }
        previousEnd = word.end;
        wordIndex += 1;
      }
      closeGroup();
    }
    return edits;
  }

  /** Several people may share a first name; the owner is the most likely one. */
  private keyOfPeople(people: readonly number[]): string {
    return String(people.includes(this.ownerId) ? this.ownerId : people[0]!);
  }

  private numberOf(key: string): number {
    const known = this.numbers.get(key);
    if (known !== undefined) {
      return known;
    }
    const next = this.numbers.size + 1;
    this.numbers.set(key, next);
    return next;
  }

  private placeholder(key: string, style: PlaceholderStyle, nextChar: string): string {
    const label = `${style === "text" ? "Person " : "Person"}${this.numberOf(key)}`;
    // "Anna2" must not turn into "Person 12".
    return /\p{N}/u.test(nextChar) ? `${label}_` : label;
  }
}

/** True inside hashes and colours: the "ada" of `7f1ada20c9`, but not that of `ada2008`. */
function isPartOfId(text: string, word: Word): boolean {
  const before = /[\p{L}\p{N}]{0,64}$/u.exec(text.slice(Math.max(0, word.start - 64), word.start))![0];
  const after = /^[\p{L}\p{N}]{0,64}/u.exec(text.slice(word.end, word.end + 64))![0];
  if (before === "" && after === "") {
    return false;
  }
  if (/\p{N}$/u.test(before) && /^\p{N}/u.test(after)) {
    return true;
  }
  const run = before + word.raw + after;
  const isColour =
    text.charAt(word.start - before.length - 1) === "#" && /^(?:.{3,4}|.{6}|.{8})$/.test(run);
  return /^[0-9a-f]+$/i.test(run) && (isColour || /[a-f]/i.test(before + after));
}

/** Finds the original names of renamed files, so that links to them keep working. */
class RenamedFiles {
  private readonly names = new Map<string, string>();
  private readonly pattern: RegExp;
  private readonly minLength: number;

  /** Of two entries for the same name the first one counts. */
  constructor(renamed: readonly (readonly [from: string, to: string])[]) {
    for (const [from, to] of renamed) {
      this.add(from, to);
    }
    const alternatives = [...this.names.keys()]
      .sort((a, b) => b.length - a.length || (a < b ? -1 : 1))
      .map((name) => name.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"));
    this.minLength = Math.min(...Array.from(this.names.keys(), (name) => name.length));
    this.pattern = new RegExp(
      `(?<![\\p{L}\\p{N}_-])(?:${alternatives.join("|")})(?![\\p{L}\\p{N}_-])`,
      "gu",
    );
  }

  findIn(text: string): readonly Edit[] {
    if (text.length < this.minLength) {
      return [];
    }
    return Array.from(text.matchAll(this.pattern), (match) => ({
      start: match.index,
      end: match.index + match[0].length,
      text: this.names.get(match[0])!,
    }));
  }

  private add(from: string, to: string): void {
    // Links write a space as %20.
    for (const encode of [(name: string) => name, (name: string) => name.replaceAll(" ", "%20")]) {
      if (from !== to && !this.names.has(encode(from))) {
        this.names.set(encode(from), encode(to));
      }
    }
  }
}

const IDENTIFIER_RE = /[\p{L}\p{M}\p{N}_$]+/gu;

function classNames(content: string): ReadonlySet<string> {
  const declarations = content.matchAll(
    /\b(?:class|interface|enum|record)\s{1,20}([\p{L}\p{M}\p{N}_$]+)/gu,
  );
  return new Set(Array.from(declarations, (match) => match[1]!));
}

/** Names of files and folders that code refers to: Python imports and Java packages. */
function moduleNames(files: readonly SourceFile[]): ReadonlySet<string> {
  const names = new Set<string>();
  for (const { path, content } of files) {
    const language = languageOf(path);
    const statement =
      language === "py"
        ? /^[ \t]*(?:import|from)[ \t]+([^\n#]+?)(?:[ \t]import\b|$|#)/gm
        : language === "java"
          ? /^[ \t]*package[ \t]+([^\n;]+)/gm
          : undefined;
    for (const match of statement === undefined ? [] : content.matchAll(statement)) {
      for (const name of match[1]!.match(IDENTIFIER_RE) ?? []) {
        names.add(name);
      }
    }
  }
  return names;
}

/** After `import java.util.List` the word means that class, not the learner's `List.java`. */
function withoutImported(
  content: string,
  stems: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> {
  if (stems.size === 0) {
    return stems;
  }
  const own = new Map(stems);
  for (const match of content.matchAll(/^[ \t]*import[ \t]+javax?\.([\w.]+)[ \t]*;/gm)) {
    own.delete(match[1]!.slice(match[1]!.lastIndexOf(".") + 1));
  }
  return own;
}

function findIdentifiers(text: string, stems: ReadonlyMap<string, string>): readonly Edit[] {
  if (stems.size === 0) {
    return [];
  }
  const edits: Edit[] = [];
  for (const match of text.matchAll(IDENTIFIER_RE)) {
    const replacement = stems.get(match[0]);
    if (replacement !== undefined) {
      edits.push({ start: match.index, end: match.index + match[0].length, text: replacement });
    }
  }
  return edits;
}

/** Placeholders of the bug report filter stay; the names next to them must still be found. */
function findPlaceholders(text: string): readonly Edit[] {
  return Array.from(text.matchAll(/\[REDACTED_[A-Z]+\]/g), (match) => ({
    start: match.index,
    end: match.index + match[0].length,
    text: match[0],
  }));
}

/** The text of a JSON string token, and for each of its positions the one in the token. */
function decodeJsonString(token: string): {
  readonly text: string;
  readonly offsets: readonly number[];
} {
  const offsets: number[] = [];
  let text = "";
  const end = token.length > 1 && token.endsWith('"') ? token.length - 1 : token.length;
  for (let position = 1; position < end; ) {
    offsets.push(position);
    if (token[position] !== "\\" || position + 1 >= end) {
      text += token[position]!;
      position += 1;
      continue;
    }
    const code = /^u([0-9a-f]{4})/i.exec(token.slice(position + 1, position + 6))?.[1];
    const letter = token[position + 1]!;
    text +=
      code !== undefined
        ? String.fromCharCode(Number.parseInt(code, 16))
        : (JSON_ESCAPES[letter] ?? letter);
    position += code !== undefined ? 6 : 2;
  }
  offsets.push(end);
  return { text, offsets };
}

const JSON_ESCAPES: Readonly<Record<string, string>> = {
  n: "\n",
  t: "\t",
  r: "\r",
  b: "\b",
  f: "\f",
};

function byPosition(edits: readonly Edit[]): readonly Edit[] {
  return [...edits].sort((a, b) => a.start - b.start);
}

/**
 * Sorted by position, without edits inside of others: in "Anna.java" only the file name counts.
 * Where two edits overlap in part, the later one keeps the rest, so that no name stays behind.
 */
function withoutOverlaps(edits: readonly Edit[]): readonly Edit[] {
  const kept: Edit[] = [];
  let position = 0;
  for (const edit of [...edits].sort((a, b) => a.start - b.start || b.end - a.end)) {
    if (edit.end > position) {
      kept.push({ ...edit, start: Math.max(edit.start, position) });
      position = edit.end;
    }
  }
  return kept;
}

/** Same length, but nothing in the replaced places looks like a word or a gap between words. */
function blankOut(text: string, edits: readonly Edit[]): string {
  return applyEdits(
    text,
    edits.map((edit) => ({ ...edit, text: "\0".repeat(edit.end - edit.start) })),
  );
}

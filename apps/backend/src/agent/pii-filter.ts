import type { DatabaseSync } from "node:sqlite";

/**
 * Replaces the names of the people in a course, and every e-mail address, in student files before
 * an AI agent reads them. This is pseudonymisation, not anonymisation. The rules are fixed; nothing
 * is guessed from the order of words, from commas or from what a text may mean.
 *
 * 1. Who: everybody in the course or at the workspace. Names of other people stay readable.
 * 2. Names are the words of `first_name` (`Person1`) and `last_name` (`Nachname1`). If one of them is
 *    empty, every word of `display_name` with three letters or more is a `Person1`, too, except for
 *    `TITLE_WORDS`. The account name and the address belong to the person as well; `PARTICLES` such
 *    as "von" do not.
 * 3. A word is replaced the same way wherever it stands: comment, string, code, link or file name.
 *    Upper and lower case and the number of lines stay the same.
 * 4. A single capital letter with a dot next to a replaced name is replaced with it, whoever it
 *    belongs to: "Anna B.", "B. Bauer", "Bauer, A.".
 * 5. Behind `\` and one of a, b, f, n, r, t, v nobody can tell a folder from an escape sequence. So
 *    the word is looked up with this letter first, then without it: `C:\Users\tim`, "\nAnna". Only
 *    in the path of a file, a backslash always separates folders.
 * 6. An address never begins inside of an escape sequence: `\n@app.route` is none.
 * 7. Upper and lower case, decomposed letters and spellings such as `Mueller` or `Muller` for
 *    `Müller` make no difference.
 * 8. `EVERYDAY_WORDS` of the languages are only replaced as `Max` on their own, so that `max(x)` and
 *    the `MAX(x)` of SQL stay.
 * 9. Limits. Not replaced: nicknames, typos, names with less than three letters on their own or
 *    written in one (`boli`),
 *    lower-case surnames outside of file names, surnames inside of longer identifiers (`istKlein`),
 *    names that do not begin where an identifier does (`loesunganna`), names of assignment files, and
 *    accounts that only consist of ordinary words and digits (`schueler1`), or are very short
 *    (`k7`, `x1y1`). Replaced although nobody is meant: `getMax`, "\tim Wald", `C:\brand` (Rand).
 *
 * What rules 8 and 9 leave alone is still replaced directly next to another name of the same person
 * ("anna schmidt", "Bo Kern"). Placeholders are numbered per submission: 1 is always its owner,
 * everybody else gets the next free number, so two submissions cannot be linked through them.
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

/** Letters that are written with two without an accent: `Müller` as `Mueller`, `Đorđe` as `Djordje`. */
const LONG_SPELLINGS: Readonly<Record<string, string>> = {
  ä: "ae", ö: "oe", ü: "ue", ß: "ss", ø: "oe", å: "aa", æ: "ae", œ: "oe", đ: "dj", ə: "a", þ: "th",
};
/** Letters that do not decompose into a base letter and an accent. */
const SHORT_SPELLINGS: Readonly<Record<string, string>> = {
  ...LONG_SPELLINGS, ä: "a", ö: "o", ü: "u", ø: "o", å: "a", đ: "d", ə: "e", ı: "i", ł: "l", ð: "d", ħ: "h",
};

function withoutAccents(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[^\p{ASCII}]/gu, (letter) => SHORT_SPELLINGS[letter] ?? letter);
}

/** The form in which texts and names are compared: `MÜLLER`, `Müller` and `Mueller` are the same. */
function canonical(text: string): string {
  const lower = text.toLowerCase();
  // Nearly every word is ASCII; this decides how long a page of submissions blocks the server.
  return /^\p{ASCII}*$/u.test(lower)
    ? lower
    : withoutAccents(
        lower.normalize("NFC").replace(/[^\p{ASCII}]/gu, (letter) => LONG_SPELLINGS[letter] ?? letter),
      );
}

/** What `canonical` makes of a name, if it is written as it should be and as `Muller` or `Yilmaz`. */
function spellings(name: string): readonly string[] {
  return [...new Set([canonical(name), withoutAccents(name.toLowerCase())])];
}

const setOf = (words: string): ReadonlySet<string> => new Set(words.trim().split(/\s+/).map(canonical));

/** Belong to a surname, but name nobody: "von Berg" is found by "Berg". */
const PARTICLES = "von van der den dem de del des di da la le el al ter ten zu zum zur und and";
const PARTICLE_WORDS = setOf(PARTICLES);
/** Words of a display name that name nobody: "Frau Klein, Klasse 10b". */
const TITLE_WORDS = setOf(
  `${PARTICLES} admin demo frau grundkurs gruppe herr herrn informatik jahrgang klasse kurs lehrerin
   lehrkraft leistungskurs lernende lernender prof schule schuelerin stufe team test user`,
);
/** Nor do these in the name of an account: `schueler1`, `gast`. */
const ACCOUNT_WORDS = setOf(
  `${[...TITLE_WORDS].join(" ")} autor autorin benutzer boolean char dev double gast guest int integer
   lehrer nachname name namen partner partnerin person schueler string student studentin teacher text
   vorname`,
);
/** Words of everyday life and of the languages; see rule 8. */
const EVERYDAY_WORDS = setOf(
  `${[...ACCOUNT_WORDS].join(" ")}
   art can chance ernst grace jade lang mai mark max min nil nur per ring rosa rose sei set son sum
   till will
   abs all any array as assert async await base body bool break byte case catch chr class code col
   const continue data date def dialog dict div do elif else enum eval export false file final float
   for form frame from func function global goto head header html if image img import in index init
   input is item key label lambda len let line link list long main map math meta nav new none not null
   num number object optional or package page pass path pop print public queue raise random range raw
   return row script select self short sort span stack start state static step style sub super svg
   switch table tag this throw title true try type value var void while with yield
   am da du er es go id ja la le no ob of ok on so to up we wo zu`,
);

/** Letters of one word. */
const LETTERS_RE = /\p{L}[\p{L}\p{M}]*/gu;
/** Splits `LoesungAnna` and `ANNALoesung`. */
const CAMEL_RE =
  /(?:\p{Lu}\p{M}*)+(?![\p{M}\p{Ll}])|(?:\p{Lu}\p{M}*)?(?:\p{Ll}\p{M}*)+|(?:[\p{Lt}\p{Lm}\p{Lo}]\p{M}*)+/gu;
/** Where `CAMEL_RE` splits an identifier: `LoesungAnna`, `ANNALoesung`. */
const CAMEL_BORDER_RE =
  /\p{Ll}\p{M}*\p{Lu}|\p{Lu}\p{M}*\p{Lu}\p{M}*\p{Ll}|[\p{Lu}\p{Ll}]\p{M}*[\p{Lt}\p{Lm}\p{Lo}]|[\p{Lt}\p{Lm}\p{Lo}]\p{M}*[\p{Lu}\p{Ll}]/u;
/** Identifiers, and the parts of a path between dots, slashes and hyphens. */
const RUN_RE = /[\p{L}\p{M}\p{N}_$]+/gu;
/** The parts of an account name such as `max.bauer`. */
const ACCOUNT_PART_RE = /[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu;
const WORD_AT_RE = /[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/uy;
/**
 * Between the words of one name stand one separator and at most three additions: `Anna Bauer`,
 * `anna.bauer`, `Bauer, Anna`, `Lea von Berg`, `lea_von_berg`, `Lia D'Angelo`.
 */
const NAME_GAP_RE = new RegExp(
  String.raw`^(?:[\t\p{Zs}]{0,3}[,.]?[\t\p{Zs}]{0,3}|[_-])(?!(?:und|and)\P{L})` +
    String.raw`(?:(?:${PARTICLES.replaceAll(" ", "|")})(?:[\t\p{Zs}]{1,3}|[._-])|\p{L}['’]){0,3}$`,
  "iu",
);
const NAME_GAP_LIMIT = 25;
/** "A. Bauer", "A., Bauer", "A._Bauer", but not "anna - B.x" */
const INITIAL_BEFORE_RE =
  /(?<![\p{L}\p{N}]\p{M}*)\p{Lu}\p{M}*\.(?:[\t\p{Zs}]{0,3},?[\t\p{Zs}]{0,3}|[_-])$/u;
/** "Anna B.", "Bauer, A."; the dot stays. */
const INITIAL_BEHIND_RE = /^(?=[^\p{L}])(?:[\t\p{Zs}]{0,3},?[\t\p{Zs}]{0,3}|[_-])\p{Lu}\p{M}*(?=\.)/u;
/** Begins with a letter or digit: `--` and `<!--` in front of an address are comment marks. */
const EMAIL_RE =
  /[\p{L}\p{N}_][\p{L}\p{M}\p{N}._%+-]{0,63}@(?:[\p{L}\p{M}\p{N}-]{1,63}\.)+[\p{L}\p{M}]{2,63}(?![\p{L}\p{M}\p{N}])/gu;
/** `X@W.sum()` in Python: a matrix product and an attribute of the result. */
const MATRIX_ATTRIBUTE_RE =
  /\.(?:all|any|argmax|argmin|astype|clip|conj|copy|cumsum|data|diagonal|dot|dtype|flat|flatten|forward|imag|index|inv|max|mean|min|ndim|ravel|real|reshape|round|shape|size|sort|squeeze|std|sum|tolist|trace|transpose|values|var)$/;

const FILE_EXTENSION = String.raw`\.(?:java|class|m?js|ts|css|py|sql|json|html?|svg|png|jpe?g|gif|webp|xml|txt|md|csv)`;
const FILE_EXTENSION_RE = new RegExp(`${FILE_EXTENSION}$`, "i");
const PATH_PART = String.raw`[\p{L}\p{M}\p{N}_-]`;
/** Names of files in a text, such as links and the files of a web project. */
const FILE_PATH_RE = new RegExp(
  String.raw`(?<!${PATH_PART})(?:${PATH_PART}{1,80}(?:\/|\\{1,2})){0,6}${PATH_PART}{1,120}(?:\.${PATH_PART}{1,40}){0,3}${FILE_EXTENSION}(?![\p{L}\p{M}\p{N}_])`,
  "giu",
);
/** Two backslashes stand for one, which is no part of an escape sequence: the t of `daten\\tim`. */
const ESCAPE_RE = /\\[\\abfnrtv]/g;
/** In the form `readable` gives JSON. */
const WEB_PROJECT_PATH_RE = /\n(?:path|entryHtml)\n\s{0,9}:\s{0,9}\n([^\n]{1,200})\n/g;

/**
 * - `given`: first names, display names, account names and names in one word ("annaschmidt")
 * - `family`: often nouns ("Klein", "Bauer"), so lower case rarely means the person
 */
type NameKind = "given" | "family";

interface NameEntry {
  readonly person: number;
  readonly kind: NameKind;
  /** Which of the names of this person, whatever its spelling in the text: "Max" for `maxs`. */
  readonly word: string;
}

/** The names of a group of people; build once and share it between their submissions. */
export class NameIndex {
  private readonly names = new Map<string, NameEntry[]>();
  private readonly addresses = new Map<string, number>();
  /** Account names that are more than one word: `max.bauer`, `s12345`. */
  private readonly accounts = new Map<string, number>();
  /** How many parts they have, by their first one; the highest number comes first. */
  private readonly accountParts = new Map<string, readonly number[]>();

  constructor(people: readonly PersonIdentity[]) {
    for (const person of people) {
      const given = nameForms(person.first_name, PARTICLE_WORDS);
      const family = nameForms(person.last_name, PARTICLE_WORDS);
      const isComplete = given.length > 0 && family.length > 0;
      const hasNone = given.length + family.length === 0;
      const others = isComplete ? [] : nameForms(person.display_name, TITLE_WORDS, hasNone);
      this.addNames(person.id, [...given, ...others], [...family, ...others]);
      for (const account of [person.username, person.email ?? ""]) {
        if (account.includes("@")) {
          spellings(account).forEach((address) => this.addresses.set(address, person.id));
        }
        this.addAccount(person.id, account.split("@")[0]!);
      }
    }
  }

  personByAddress(address: string): number | undefined {
    return this.addresses.get(canonical(address));
  }

  /** `length` is shorter than the word in "Annas Lösung". */
  lookup(word: string): { readonly entries: readonly NameEntry[]; readonly length: number } | undefined {
    const entries = this.names.get(canonical(word));
    if (entries !== undefined) {
      return { entries, length: word.length };
    }
    const owners =
      word.length > 3 && /s$/i.test(word) ? this.names.get(canonical(word.slice(0, -1))) : undefined;
    return owners && { entries: owners, length: word.length - 1 };
  }

  findAccounts(text: string): readonly { start: number; end: number; person: number }[] {
    const found: { start: number; end: number; person: number }[] = [];
    const parts = matchesOf(ACCOUNT_PART_RE, text);
    for (let first = 0; first < parts.length; first += 1) {
      const { start, end } = parts[first]!;
      for (const count of this.accountParts.get(canonical(text.slice(start, end))) ?? []) {
        const last = parts[first + count - 1];
        const person = last && this.accounts.get(canonical(text.slice(start, last.end)));
        if (last !== undefined && person !== undefined && !isPartOfNumber(text, start, last.end)) {
          found.push({ start, end: last.end, person });
          first += count - 1;
          break;
        }
      }
    }
    return found;
  }

  /** Quickly rules out most places where neither a name nor an account begins. */
  mayBeginAt(text: string, position: number): boolean {
    WORD_AT_RE.lastIndex = position;
    const word = WORD_AT_RE.exec(text)?.[0] ?? "";
    const letters = word.match(LETTERS_RE)?.[0] ?? "";
    return (
      this.accountParts.has(canonical(word)) ||
      this.lookup(letters) !== undefined ||
      this.lookup(letters.match(CAMEL_RE)?.[0] ?? "") !== undefined
    );
  }

  private addNames(person: number, given: readonly string[], family: readonly string[]): void {
    given.forEach((name) => this.addName(person, name, "given"));
    family.forEach((name) => this.addName(person, name, "family"));
    // "annaschmidt", "SchmidtAnna"
    for (const first of given) {
      for (const last of family) {
        if (first !== last && first.length + last.length >= SHORTEST_JOINED_NAME) {
          this.addName(person, first + last, "given");
          this.addName(person, last + first, "given");
        }
      }
    }
  }

  private addName(person: number, word: string, kind: NameKind): void {
    for (const key of spellings(word)) {
      const others = (this.names.get(key) ?? []).filter((entry) => entry.person !== person);
      const known = this.names.get(key)?.find((entry) => entry.person === person);
      this.names.set(key, [...others, known?.kind === "given" ? known : { person, kind, word: canonical(word) }]);
    }
  }

  private addAccount(person: number, account: string): void {
    const parts = matchesOf(ACCOUNT_PART_RE, account);
    if (parts.length === 0) {
      return;
    }
    const { start, end } = parts[0]!;
    const name = account.slice(start, parts.at(-1)!.end).normalize("NFC");
    const words = lettersIn(name);
    if (words[0] === name) {
      if (name.length > 1 && !ACCOUNT_WORDS.has(canonical(name))) {
        this.addName(person, name, "given");
      }
      return;
    }
    // Neither `schueler1` nor `max1` names anybody: programs use them, too.
    const ordinary = parts.length > 1 ? ACCOUNT_WORDS : EVERYDAY_WORDS;
    const longer = words.filter((word) => word.length > 1);
    const isPersonal =
      longer.some((word) => !ordinary.has(canonical(word))) ||
      // "a1b2c3", but not the variable `x1y1`
      (longer.length === 0 && name.length >= 6);
    if (name.length >= 4 && (isPersonal || /\p{N}{4}/u.test(name))) {
      spellings(name).forEach((spelling) => this.accounts.set(spelling, person));
      for (const first of spellings(account.slice(start, end))) {
        const counts = new Set([...(this.accountParts.get(first) ?? []), parts.length]);
        this.accountParts.set(first, [...counts].sort((a, b) => b - a));
      }
    }
  }
}

/** Words, and single letters only in names such as "O'Neil": the B of "Anna B." is no name. */
const NAME_PART_RE = /\p{L}\p{M}*(?:[\p{L}\p{M}]+|(?=['’]\p{L}))/gu;
/** Shorter names in one may be words: "Al So". */
const SHORTEST_JOINED_NAME = 6;

/**
 * The words of a name without `ignored` ones, unless nothing else could be the name, and all of
 * them in one: "Anna-Lena" is also written "Annalena", "de Vries" "deVries".
 */
function nameForms(
  name: string,
  ignored: ReadonlySet<string>,
  isOnlyName = true,
): readonly string[] {
  const parts = name.normalize("NFC").match(NAME_PART_RE) ?? [];
  const words = parts.filter((word) => word.length > 1);
  const names = words.filter((word) => !ignored.has(canonical(word)));
  const known = names.length > 0 || !isOnlyName ? names : words;
  const joined = [known, parts].flatMap((all) => {
    const inOne = all.join("");
    const hasLetter = all.some((part) => part.length === 1);
    return all.length > 1 && (hasLetter || inOne.length >= SHORTEST_JOINED_NAME) ? [inOne] : [];
  });
  return known.length === 0 ? [] : [...new Set([...known, ...joined])];
}

interface Place {
  readonly start: number;
  readonly end: number;
}

function matchesOf(pattern: RegExp, text: string): readonly Place[] {
  return Array.from(text.matchAll(pattern), ({ 0: match, index }) => ({
    start: index,
    end: index + match.length,
  }));
}

function lettersIn(text: string): string[] {
  return text.match(LETTERS_RE) ?? [];
}

/** A name or account in a text, maybe as a part of a word such as the Anna of `LoesungAnna`. */
interface NameWord {
  readonly start: number;
  readonly end: number;
  readonly raw: string;
  readonly isPart: boolean;
  /** The identifier it stands in. */
  readonly run: string;
  readonly entries: readonly NameEntry[];
  /** Before `end` in the genitive. */
  readonly nameEnd: number;
  readonly isAccount?: boolean;
}

function namesIn(text: string, index: NameIndex): readonly NameWord[] {
  const names: NameWord[] = [];
  const add = (start: number, raw: string, run: string, isPart: boolean): boolean => {
    const found = index.lookup(raw);
    if (found === undefined) {
      return false;
    }
    const { entries, length } = found;
    names.push({ start, end: start + raw.length, raw, isPart, run, entries, nameEnd: start + length });
    return true;
  };
  const accounts = index.findAccounts(text);
  for (const { start, end, person } of accounts) {
    const raw = text.slice(start, end);
    const entries = [{ person, kind: "given", word: canonical(raw) }] as const;
    names.push({ start, end, raw, isPart: false, run: raw, entries, nameEnd: end, isAccount: true });
  }
  for (const { 0: run, index: runStart } of blankOut(text, accounts).matchAll(RUN_RE)) {
    for (const { 0: letters, index: offset } of run.matchAll(LETTERS_RE)) {
      if (!add(runStart + offset, letters, run, false)) {
        for (const part of letters.matchAll(CAMEL_RE)) {
          add(runStart + offset + part.index, part[0], run, part[0].length < letters.length);
        }
      }
    }
  }
  return names.sort((a, b) => a.start - b.start);
}

/** Scripts such as Arabic have no lower case that could tell a noun from a name. */
function isCapitalized(text: string): boolean {
  return /^[\p{Lu}\p{Lt}\p{Lo}]/u.test(text);
}

function isEveryday(word: string): boolean {
  return EVERYDAY_WORDS.has(canonical(word));
}

interface DecodedText {
  readonly text: string;
  /** For each position of `text`, and its end, the one in the stored text. */
  readonly offsets: readonly number[] | undefined;
}

function decode(source: DecodedText, pattern: RegExp, read: (match: string) => string): DecodedText {
  if (source.text.search(pattern) === -1) {
    return source;
  }
  const { text: from, offsets: before } = source;
  const offsets: number[] = [];
  const parts: string[] = [];
  let position = 0;
  const copyUntil = (end: number) => {
    parts.push(from.slice(position, end));
    for (; position < end; position += 1) {
      offsets.push(before?.[position] ?? position);
    }
  };
  for (const match of from.matchAll(pattern)) {
    copyUntil(match.index);
    const letters = read(match[0]);
    parts.push(letters);
    for (let count = 0; count < letters.length; count += 1) {
      offsets.push(before?.[position] ?? position);
    }
    position += match[0].length;
  }
  copyUntil(from.length);
  offsets.push(before?.[position] ?? position);
  return { text: parts.join(""), offsets };
}

const JSON_SYNTAX_RE = /\\(?:u[0-9a-fA-F]{4}|["\\/bfnrt])|"/g;
const JSON_ESCAPES: Readonly<Record<string, string>> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f" };
/** `J\u00fcrgen`, `J&uuml;rgen`, `J&#252;rgen`, `J%C3%BCrgen` and `Anna%20Schmidt`. */
const LETTER_ESCAPE_RE =
  /\\u[0-9a-f]{4}|&(?:[a-z](?:uml|acute|grave|circ|cedil|tilde|caron|ring)|szlig|nbsp|#\d{2,6}|#x[0-9a-f]{2,5});|%20|%(?:c[2-9a-f]|d[0-9a-f])%[89ab][0-9a-f]/gi;

const LETTER_MARKS: Readonly<Record<string, string>> = {
  uml: "\u0308", acute: "\u0301", grave: "\u0300", circ: "\u0302", cedil: "\u0327", tilde: "\u0303",
  caron: "\u030c", ring: "\u030a",
};

function readJsonEscape(escape: string): string {
  return escape.length > 2
    ? String.fromCharCode(Number.parseInt(escape.slice(2), 16))
    : (JSON_ESCAPES[escape.charAt(1)] ?? escape.charAt(1));
}

function readLetterEscape(escape: string): string {
  if (escape.startsWith("%")) {
    return decodeURIComponent(escape);
  }
  if (escape.startsWith("\\")) {
    return readJsonEscape(escape);
  }
  if (/^&#/.test(escape)) {
    const isHex = /^&#x/i.test(escape);
    return String.fromCodePoint(Number.parseInt(escape.slice(isHex ? 3 : 2), isHex ? 16 : 10));
  }
  const mark = LETTER_MARKS[escape.slice(2, -1).toLowerCase()];
  return mark !== undefined
    ? `${escape.charAt(1)}${mark}`.normalize("NFC")
    : /nbsp/i.test(escape)
      ? "\u00a0"
      : "ß";
}

/** Blanks numbers: an account such as `123456` may be one, but `person1` without quotes is no JSON. */
function blankJsonNumbers(stored: string): string {
  try {
    JSON.parse(stored);
  } catch {
    return stored;
  }
  return stored.replace(/"(?:[^"\\]+|\\.)*"|[-+.\w]+/g, (token) =>
    token.startsWith('"') ? token : "\0".repeat(token.length),
  );
}

/**
 * The text a reader sees, with composed letters. JSON files contain other files: each of their
 * strings becomes lines of its own, so that nothing is taken for a name across the end of a string.
 */
function readable(stored: string, path: string): DecodedText {
  const isJson = /\.json$/i.test(path);
  const plainText = { text: isJson ? blankJsonNumbers(stored) : stored, offsets: undefined };
  const outer = isJson
    ? decode(plainText, JSON_SYNTAX_RE, (found) => (found === '"' ? "\n" : readJsonEscape(found)))
    : plainText;
  const letters = decode(outer, LETTER_ESCAPE_RE, readLetterEscape);
  return decode(letters, /\p{L}\p{M}+/gu, (letter) => letter.normalize("NFC"));
}

interface Edit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

export interface SourceFile {
  readonly path: string;
  readonly content: string;
  /** Set for files of the assignment, whose name teachers chose: `Bauer.java` is no learner. */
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

  /** Finds the stored form of an id the agent read in a JSON document. */
  toOriginalId(shown: string): string {
    const token = JSON.stringify(shown);
    // Other texts may show the same placeholder for another spelling of the name.
    const field = new RegExp(`"id"\\s*:\\s*${token.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}`).exec(
      this.content,
    );
    const start =
      field !== null ? field.index + field[0].length - token.length : this.content.indexOf(token);
    if (start === -1) {
      return shown;
    }
    try {
      const stored = this.original.slice(
        this.toOriginalOffset(start),
        this.toOriginalOffset(start + token.length),
      );
      return JSON.parse(stored) as string;
    } catch {
      return shown;
    }
  }

  /** For positions outside of placeholders. */
  private toOriginalOffset(shown: number): number {
    let shift = 0;
    for (const edit of this.edits) {
      if (edit.start + shift >= shown) {
        break;
      }
      shift += edit.text.length - (edit.end - edit.start);
    }
    return shown - shift;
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

const PLACEHOLDER_LABELS = { given: "Person", family: "Nachname" };
/** For learners and tasks with words of their own that look the same: `person1`, "Person 1". */
const OTHER_PLACEHOLDER_LABELS = { given: "Pseudonym", family: "Familienname" };

function isPlaceholderLike(text: string): boolean {
  return /(?:person|nachname)[ _]?\d/i.test(text);
}

/** Replaces names in the parts of one report. */
export interface ReportFilter {
  readonly text: (text: string) => string;
  /** The file a part is about, under the name the agent sees. */
  readonly path: (path: string) => string;
}

/** Pseudonymises the files of one submission; use a new instance for every submission. */
export class SubmissionPseudonymizer {
  private readonly numbers = new Map<string, number>();
  private readonly index: NameIndex;
  private readonly ownerId: number;
  private readonly taskTexts: readonly string[];
  /** Words in the names of files. There, lower case is no hint: `mueller.py`. */
  private readonly pathRuns = new Set<string>();
  private readonly assignmentRuns = new Set<string>();
  private labels = PLACEHOLDER_LABELS;
  private redactions: readonly Redaction[] = [];
  private contents: readonly DecodedText[] = [];
  /** Identifiers in the files; collected with the first report. */
  private fileRuns: Set<string> | undefined;

  /** `taskTexts` are not replaced, but no placeholder looks like a word in them. */
  constructor(index: NameIndex, ownerId: number, taskTexts: readonly string[] = []) {
    this.index = index;
    this.ownerId = ownerId;
    this.taskTexts = taskTexts;
    this.numbers.set(String(ownerId), 1);
  }

  /** What stands in front of the number in a placeholder; known after `redactFiles`. */
  get placeholderLabels(): readonly string[] {
    return Object.values(this.labels);
  }

  /** Same order as `files`. Equal input always yields equal output. */
  redactFiles(files: readonly SourceFile[]): readonly Redaction[] {
    const contents = files.map((file) => this.read(file.content, file.path));
    for (const [position, file] of files.entries()) {
      addRuns(file.keepPath === true ? this.assignmentRuns : this.pathRuns, readPath(file.path).text);
      this.addMentionedPaths(contents[position]!.text);
    }
    // `Person person1 = …` must not get a second `person1`.
    const ownTexts = [...files.map((file) => file.path), ...contents.map(({ text }) => text)];
    if ([...this.taskTexts, ...ownTexts].some(isPlaceholderLike)) {
      this.labels = OTHER_PLACEHOLDER_LABELS;
    }
    this.contents = contents;
    this.fileRuns = undefined;
    const taken = new Set(files.map((file) => file.path));
    this.redactions = files.map((file, position) => {
      let path = file.path;
      if (file.keepPath !== true) {
        const redacted = this.redactPath(file.path);
        path = redacted;
        for (let copy = 2; redacted !== file.path && taken.has(path); copy += 1) {
          path = numberedPath(redacted, copy);
        }
        taken.add(path);
      }
      return new Redaction(file, path, this.findEdits(contents[position]!, file.path));
    });
    return this.redactions;
  }

  /** Other texts about the submission, such as error messages. */
  redactText(text: string): string {
    const content = this.read(text, "");
    this.addMentionedPaths(content.text);
    return applyEdits(text, this.findEdits(content, ""));
  }

  /**
   * For a report about the program, such as compiler errors. It may be older than the files and
   * name a class like `SchmidtLoesung` that has been deleted since: that is read like the name of
   * a file. Takes all parts at once, because a path in one part explains the words in the others.
   */
  createReportFilter(texts: readonly string[], paths: readonly string[]): ReportFilter {
    if (this.fileRuns === undefined) {
      this.fileRuns = new Set();
      for (const content of this.contents) {
        for (const text of bothReadings(content.text)) {
          addRuns(this.fileRuns, text);
        }
      }
    }
    for (const report of texts) {
      const { text } = this.read(report, "");
      for (const run of bothReadings(text).flatMap((reading) => reading.match(RUN_RE) ?? [])) {
        if (!this.fileRuns.has(run) && CAMEL_BORDER_RE.test(run)) {
          this.pathRuns.add(run);
        }
      }
      this.addMentionedPaths(text);
    }
    const shownPaths = new Map(this.redactions.map((file) => [file.originalPath, file.path]));
    for (const path of paths) {
      if (!shownPaths.has(path)) {
        addRuns(this.pathRuns, readPath(path).text);
      }
    }
    return {
      text: (text) => this.redactText(text),
      // The file may be gone, too.
      path: (path) => shownPaths.get(path) ?? this.redactPath(path),
    };
  }

  redactPath(path: string): string {
    const name = readPath(path);
    addRuns(this.pathRuns, name.text);
    return applyEdits(path, this.findEdits(name, ""));
  }

  /** Nothing in the places blanked here looks like a word or a gap between words. */
  private read(stored: string, path: string): DecodedText {
    const { text, offsets } = readable(stored, path);
    // Placeholders of the bug report filter stay; the names next to them must still be found.
    const own = text.replace(/\[REDACTED_[A-Z]+\]/g, (found) => "\0".repeat(found.length));
    return { text: own, offsets };
  }

  private addMentionedPaths(text: string): void {
    const escapes = new Set(matchesOf(ESCAPE_RE, text).map(({ end }) => end - 1));
    for (const { 0: path, index } of text.matchAll(FILE_PATH_RE)) {
      for (const run of path.matchAll(RUN_RE)) {
        this.pathRuns.add(run[0]);
        // The "mueller" of "\nmueller.py"; see rule 5.
        if (escapes.has(index + run.index)) {
          this.pathRuns.add(run[0].slice(1));
        }
      }
    }
    for (const match of text.matchAll(WEB_PROJECT_PATH_RE)) {
      addRuns(this.pathRuns, match[1]!);
    }
  }

  /** Names are only searched outside of addresses, so no replacement cuts another one in half. */
  private findEdits(content: DecodedText, path: string): readonly Edit[] {
    const { text } = content;
    const escapes = matchesOf(ESCAPE_RE, text);
    const emails = this.findEmails(blankOut(text, escapes), /\.py$/i.test(path));
    const rest = blankOut(text, emails);
    const words = this.wordsWithEscapeLetter(rest, escapes);
    const names = this.findNames(blankOut(rest, escapes.filter(({ end }) => !words.has(end - 1))));
    return toStored([...emails, ...names], content);
  }

  /** Where the letter of an escape sequence begins a name that is replaced: the t of `C:\tim`. */
  private wordsWithEscapeLetter(text: string, escapes: readonly Place[]): ReadonlySet<number> {
    const letters = new Set<number>();
    for (const { end } of escapes) {
      if (this.index.mayBeginAt(text, end - 1)) {
        letters.add(end - 1);
      }
    }
    const names = letters.size === 0 ? [] : namesIn(text, this.index);
    return new Set(
      names
        .filter(({ start }, at) => letters.has(start) && this.entryOf(text, names, at) !== undefined)
        .map(({ start }) => start),
    );
  }

  private findEmails(text: string, isPython: boolean): readonly Edit[] {
    const edits: Edit[] = [];
    for (const match of text.matchAll(EMAIL_RE)) {
      // In "anna@schule.example.java" the extension is no part of the address.
      const stem = match[0].replace(FILE_EXTENSION_RE, "");
      const address = /@.+\./.test(stem) ? stem : match[0];
      const person = this.index.personByAddress(address);
      // "logo@2x.png", "jquery@3.min.js"; only .py and .md are also countries.
      const isFile = !/\.(?:py|md)$/i.test(match[0]) && (address !== stem || (stem !== match[0] && /@\d{1,2}x?\./.test(stem)));
      if (person === undefined && (isFile || (isPython && MATRIX_ATTRIBUTE_RE.test(address)))) {
        continue;
      }
      const key = String(person ?? this.personOfAddress(address) ?? `unknown:${canonical(address)}`);
      edits.push({
        start: match.index,
        end: match.index + address.length,
        text: `person${this.numberOf(key)}@example.invalid`,
      });
    }
    return edits;
  }

  /** "anna.schmidt@web.example" and "annaschmidt@web.example", but not "schmidt@web.example". */
  private personOfAddress(address: string): number | undefined {
    const [first = [], ...others] = lettersIn(address.slice(0, address.indexOf("@"))).map(
      (word) => this.index.lookup(word)?.entries ?? [],
    );
    const people = first.filter(({ person, kind }) =>
      others.length === 0
        ? kind === "given"
        : others.every((entries) => entries.some((entry) => entry.person === person)),
    );
    return people.length === 1 ? people[0]!.person : undefined;
  }

  private findNames(text: string): readonly Edit[] {
    const names = namesIn(text, this.index);
    const edits: Edit[] = [];
    for (const [position, name] of names.entries()) {
      const entry = this.entryOf(text, names, position);
      if (entry === undefined) {
        continue;
      }
      const taken = edits.at(-1)?.end ?? 0;
      const before = name.start - initialBefore(text, name.start);
      // The J in "Anna, J.Mueller" belongs to the next name.
      const behind = name.end + initialBehind(text, name.end);
      const hasInitial = behind > name.end && behind <= (names[position + 1]?.start ?? text.length);
      const end = hasInitial ? behind : name.nameEnd;
      edits.push({
        start: before < taken ? name.start : before,
        end,
        text:
          this.placeholder(entry, text.slice(name.start, name.nameEnd), text.charAt(end)) +
          // "Annas B."
          (hasInitial ? text.slice(name.nameEnd, name.end) : ""),
      });
    }
    return edits;
  }

  /** Whom the word means here, if it is replaced at all. */
  private entryOf(text: string, names: readonly NameWord[], position: number): NameEntry | undefined {
    const name = names[position]!;
    if (name.isAccount === true) {
      return name.entries[0];
    }
    const inPath = this.pathRuns.has(name.run);
    const isOfAssignment = this.assignmentRuns.has(name.run);
    if (isOfAssignment ? name.raw.length < name.run.length : !inPath && isPartOfId(text, name)) {
      return undefined;
    }
    const beside = personsBeside(text, names, position);
    const isAlone = {
      given: !isOfAssignment && isNameAlone(text, name, "given", inPath),
      family: !isOfAssignment && isNameAlone(text, name, "family", inPath),
    };
    /** "Li, Anna" has a comma, but `klein, tim = 1, 2` are two variables. */
    const least = isCapitalized(name.raw) ? 1 : NEXT_TO_EACH_OTHER;
    const candidates = name.entries.filter(
      ({ person, kind }) => isAlone[kind] || (beside.get(person) ?? 0) >= least,
    );
    // Several people may share a name. The other half of it tells whom it means; without one the
    // owner is the most likely person.
    const evidence = ({ person }: NameEntry) =>
      (beside.get(person) ?? 0) + (person === this.ownerId ? 0.5 : 0);
    return candidates.reduce<NameEntry | undefined>(
      (best, entry) => (best === undefined || evidence(entry) > evidence(best) ? entry : best),
      undefined,
    );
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

  private placeholder(entry: NameEntry, raw: string, nextChar: string): string {
    const label = entry.kind === "family" ? this.labels.family : this.labels.given;
    const styled =
      raw === raw.toLowerCase()
        ? label.toLowerCase()
        : raw.length > 1 && raw === raw.toUpperCase()
          ? label.toUpperCase()
          : label;
    // "Anna2" must not turn into "Person12".
    return `${styled}${this.numberOf(String(entry.person))}${/\p{N}/u.test(nextChar) ? "_" : ""}`;
  }
}

/** There are no escape sequences in the path of a file. */
function readPath(path: string): DecodedText {
  const { text, offsets } = readable(path.replaceAll("\\", "/"), "");
  return { text, offsets };
}

function addRuns(runs: Set<string>, path: string): void {
  for (const run of path.match(RUN_RE) ?? []) {
    runs.add(run);
  }
}

/** With and without the letters of escape sequences; see rule 5. */
function bothReadings(text: string): readonly string[] {
  return [text, blankOut(text, matchesOf(ESCAPE_RE, text))];
}

/** Whether the word is a name without another one next to it. */
function isNameAlone(text: string, name: NameWord, kind: NameKind, inPath: boolean): boolean {
  const raw = name.raw.slice(0, name.nameEnd - name.start);
  if (isEveryday(raw) && !/^\p{Lu}[^\p{Lu}]+$/u.test(raw)) {
    return false;
  }
  if (raw.length < 3) {
    return (
      !name.isPart &&
      isCapitalized(raw) &&
      initialBefore(text, name.start) + initialBehind(text, name.end) > 0
    );
  }
  // "deVries" is written with capitals, too.
  if (!isCapitalized(raw) && (name.isPart || raw === raw.toLowerCase())) {
    return kind === "given" || inPath;
  }
  return kind === "given" || inPath || !name.isPart;
}

/** Length of the "A. " in front of a name. */
function initialBefore(text: string, start: number): number {
  return INITIAL_BEFORE_RE.exec(text.slice(Math.max(0, start - 14), start))?.[0].length ?? 0;
}

/** Length of the " A" of "Anna A." */
function initialBehind(text: string, end: number): number {
  return INITIAL_BEHIND_RE.exec(text.slice(end, end + 12))?.[0].length ?? 0;
}

/** More than all commas around a word add up to. */
const NEXT_TO_EACH_OTHER = 8;

/** What stands between two words, unless it is too long to be a gap in a name. */
function gapBetween(text: string, one: NameWord, other: NameWord): string | undefined {
  const [first, second] = one.start < other.start ? [one, other] : [other, one];
  return second.start - first.end > NAME_GAP_LIMIT ? undefined : text.slice(first.end, second.start);
}

/** How sure it is that the words around belong to the same name, for each person. */
function personsBeside(
  text: string,
  names: readonly NameWord[],
  position: number,
): ReadonlyMap<number, number> {
  const people = new Map<number, number>();
  for (const step of [-1, 1]) {
    let weight = NEXT_TO_EACH_OTHER;
    let near = names[position]!;
    let own = near.entries;
    let additions = 0;
    for (let next = position + step, count = 0; count < 3; next += step) {
      const other = names[next];
      const gap = other && gapBetween(text, near, other);
      if (other === undefined || gap === undefined) {
        break;
      }
      const isNear = NAME_GAP_RE.test(gap);
      const isAddition = additions < 3 && PARTICLE_WORDS.has(canonical(other.raw));
      if (!isNear && !isAddition) {
        break;
      }
      const words = new Map(other.entries.map(({ person, word }) => [person, word]));
      const shared = own.filter(({ person, word }) => words.has(person) && words.get(person) !== word);
      // "max al mansur" with an Al in the course, but not `for max in lang` with an Anna In.
      if (shared.length === 0 && isAddition) {
        additions += 1;
        continue;
      }
      if (shared.length === 0 || !isNear) {
        break;
      }
      weight = gap.includes(",") ? 1 : weight;
      for (const { person } of shared) {
        people.set(person, (people.get(person) ?? 0) + weight);
      }
      own = shared;
      near = other;
      additions = 0;
      count += 1;
    }
  }
  return people;
}

/** The 2026 of `28.12.2026` and the 1234 of `1234.56` are no account. */
function isPartOfNumber(text: string, start: number, end: number): boolean {
  return (
    /^\p{N}+$/u.test(text.slice(start, end)) &&
    (/\p{N}\.$/u.test(text.slice(Math.max(0, start - 2), start)) || /^\.\p{N}/u.test(text.slice(end, end + 2)))
  );
}

/** True inside of hashes and colours: the "ada" of `7f1ada20c9`, but not that of `Ada10b`. */
function isPartOfId(text: string, word: NameWord): boolean {
  const before = /[\p{L}\p{N}]{0,64}$/u.exec(text.slice(Math.max(0, word.start - 64), word.start))![0];
  const after = /^[\p{L}\p{N}]{0,64}/u.exec(text.slice(word.end, word.end + 64))![0];
  const run = before + word.raw + after;
  const isWritten = /^[A-Z][a-z]+$/.test(word.raw);
  if (isWritten || before + after === "" || !/^[0-9a-f]+$/i.test(run)) {
    return false;
  }
  const isColour =
    text.charAt(word.start - before.length - 1) === "#" && [3, 4, 6, 8].includes(run.length);
  return isColour || (run.length >= 7 && /\d/.test(run) && /[a-f]/i.test(before + after));
}

/** In the order of the text, and at the places of the stored one. */
function toStored(edits: readonly Edit[], { offsets }: DecodedText): readonly Edit[] {
  const sorted = [...edits].sort((a, b) => a.start - b.start);
  return offsets === undefined
    ? sorted
    : sorted.map((edit) => ({ ...edit, start: offsets[edit.start]!, end: offsets[edit.end]! }));
}

/** Same length, but nothing in the replaced places looks like a word or a gap between words. */
function blankOut(text: string, places: readonly Place[]): string {
  return applyEdits(
    text,
    places.map(({ start, end }) => ({ start, end, text: "\0".repeat(end - start) })),
  );
}

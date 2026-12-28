import type { DatabaseSync } from "node:sqlite";

/**
 * Replaces the names of the people in a course, and every e-mail address, in student files before
 * an AI agent reads them. This is pseudonymisation, not anonymisation. Names of people outside the
 * course stay readable wherever they stand, also in "Autor: …": nobody knows that they are names.
 * So do nicknames, typos, names with less than three letters, lower-case names that are everyday
 * words (`max`), lower-case surnames (`klein`) and surnames inside of longer identifiers.
 *
 * One rule for everything: a word is replaced the same way wherever it stands, be it a comment, a
 * string, code, a link or a file name. So `class Anna`, `Anna.java`, `import anna` and "// Anna"
 * still belong together, and there is no parser for any language that could lose its place.
 *
 * - `Person1` stands for a first name and `Nachname1` for the surname of the same person. Upper and
 *   lower case are kept (`person1`, `PERSON1`), so different identifiers stay different.
 * - Words of the languages (`max`, `List`, `<meta>`) are not names on their own.
 * - Placeholders are numbered per submission: 1 is always its owner, everybody else gets the next
 *   free number. Two submissions can therefore not be linked through them.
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

const setOf = (words: string): ReadonlySet<string> => new Set(words.trim().split(/\s+/));

/** Parts of account names and display names that name nobody, except in a full name: "Anna Gast". */
const GENERIC_WORDS = setOf(
  `admin autor autorin benutzer demo dev frau gast gruppe guest herr informatik klasse kurs lehrer
   lehrerin lehrkraft lernende lernender nachname name namen partner partnerin person prof schueler
   schuelerin schule student studentin teacher team test user vorname von van der den dem del und and
   boolean char double int integer string text`,
);
/** In front of the name in a display name: "Frau Klein", "Prof. Dr. Klein". */
const TITLE_RE = /^\s*(?:(?:dr|frau|herrn?|prof|team)(?!\p{L})[\s.]*)+/iu;
const NAME_PARTICLES = setOf("von van der den dem del de di da zu zur al el la le ter ten o d");

/** Names that are also everyday words or part of a language: alone only replaced as `Max`. */
const EVERYDAY_WORDS = setOf(
  `art can chance else ernst grace jade lang mai mark max min nil nur per ring rosa rose sei set son
   sum till will
   abs all any as assert async await base body bool break byte case catch chr class code col const
   continue data def dialog dict div do else elif enum eval export false file final float for form
   frame from func function global goto head header html if image img import in index init input is
   item key label lambda len let line link list long main map meta name nav new none not null num
   object or package page pass path pop print public raise range raw return row script select self
   short sort span start state static step style sub super svg switch table tag this throw title
   true try type value var void while with yield
   am da du er es go id ja la le no ob of ok on so to up we wo zu`,
);
/** Types every program uses: never a name on their own. */
const TYPE_WORDS = setOf(
  "array character date integer list long map math number object optional queue random set stack string",
);

/** Letters of one word. */
const LETTERS_RE = /[\p{L}\p{M}]+/gu;
/** Splits `LoesungAnna`. */
const CAMEL_RE =
  /(?:\p{Lu}\p{M}*)+(?![\p{M}\p{Ll}])|(?:\p{Lu}\p{M}*)?(?:\p{Ll}\p{M}*)+|[\p{L}\p{M}]+/gu;
/** Identifiers, and the parts of a path between dots, slashes and hyphens. */
const RUN_RE = /[\p{L}\p{M}\p{N}_$]+/gu;
/** What may stand between the words of one name: `Anna A.`, `anna.a`, `Anna_A`, `A., Anna`, `O'Neil`. */
const NAME_GAP_RE = /^(?:[ \t\u00a0.,_-]{0,3}|['’])$/;
/** Begins with a letter or digit: `--` and `<!--` in front of an address are comment marks. */
const EMAIL_RE =
  /[\p{L}\p{N}_][\p{L}\p{M}\p{N}._%+-]{0,63}@(?:[\p{L}\p{M}\p{N}-]{1,63}\.)+[\p{L}\p{M}]{2,63}(?![\p{L}\p{M}\p{N}])/gu;
/** `X@W.sum()` in Python: a matrix product and an attribute of the result. */
const MATRIX_ATTRIBUTE_RE =
  /\.(?:all|any|argmax|argmin|astype|clip|conj|copy|cumsum|data|diagonal|dot|dtype|flat|flatten|forward|imag|index|inv|max|mean|min|ndim|ravel|real|reshape|round|shape|size|sort|squeeze|std|sum|tolist|trace|transpose|values|var)$/;

const FILE_EXTENSION = String.raw`\.(?:java|class|m?js|ts|css|py|sql|json|html?|svg|png|jpe?g|gif|webp|xml|txt|md|csv)`;
const FILE_EXTENSION_RE = new RegExp(`${FILE_EXTENSION}$`, "i");
const PATH_PART = String.raw`[\p{L}\p{M}\p{N}_-]`;
/** Paths in a text, such as links and the files of a web project. */
const FILE_PATH_RE = new RegExp(
  String.raw`(?<!${PATH_PART})(?:${PATH_PART}{1,80}(?:\/|\\{1,2})){0,6}${PATH_PART}{1,120}(?:\.${PATH_PART}{1,40}){0,3}${FILE_EXTENSION}(?![\p{L}\p{M}\p{N}_])`,
  "giu",
);
/** The account in `C:\Users\mueller\Meine Dateien` and `/home/mueller/projekt`. */
const HOME_FOLDER_RE = /(?<![\p{L}\p{N}])(?:users|benutzer|home)(?:\/|\\{1,2})([\p{L}\p{M}\p{N}._-]{1,80})/giu;
/**
 * Up to a folder in `C:\Users\`, `..\`, `\Users\`, `\\server\home\` or, with doubled backslashes,
 * any string.
 */
const WINDOWS_PATH_RE =
  /(?:(?:(?<![\p{L}\p{N}.])(?:\.{1,2}|~)|(?<![\p{L}\p{N}\\])\\(?:users|benutzer|home|\\[\p{L}\p{N}][\p{L}\p{N}._-]+))\\[^\n"'`<>|]*|\\\\)$/iu;
/** Not `x:\tim`, which is a variable and a tab. */
const DRIVE_PATH_RE = /(?<![\p{L}\p{N}.])[A-Z]:\\[^\n"'`<>|]*$/u;
/** The rest of a relative path: the `nina\a.py` of `src\nina\a.py`. */
const PATH_REST_RE = new RegExp(
  String.raw`^(?:[\p{L}\p{M}\p{N}._-]{1,80}[\\/]{1,2}){0,6}[\p{L}\p{M}\p{N}._-]{1,80}${FILE_EXTENSION}(?![\p{L}\p{M}\p{N}_])`,
  "iu",
);
/** Whether the n belongs to "\n". In `C:\nina` and `bilder\nina.png` it does not. */
function isEscapeLetter(text: string, position: number): boolean {
  if (text.charAt(position - 1) !== "\\" || !/[abfnrtv]/.test(text.charAt(position))) {
    return false;
  }
  const before = text.slice(Math.max(0, position - 200), position);
  return !(
    WINDOWS_PATH_RE.test(before) ||
    DRIVE_PATH_RE.test(before) ||
    // "bilder\nina.png", "c:\nina.png"
    (/(?:[\p{L}\p{M}\p{N}_-]|(?<![\p{L}\p{N}])[a-z]:)\\$/u.test(before) &&
      PATH_REST_RE.test(text.slice(position, position + 600)))
  );
}
/** In the form `readable` gives JSON. */
const WEB_PROJECT_PATH_RE = /\n(?:path|entryHtml)\n\s{0,9}:\s{0,9}\n([^\n]{1,200})\n/g;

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

/** Scripts such as Arabic have no lower case that could tell a noun from a name. */
function isCapitalized(text: string): boolean {
  return /^[\p{Lu}\p{Lo}]/u.test(text);
}

/** Lower-case spellings without accents: `Müller` gives `muller` and `mueller`, `Mueller` too. */
function spellings(text: string): readonly string[] {
  const long = text
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{ASCII}]/gu, (letter) => LONG_SPELLINGS[letter] ?? letter);
  const short = fold(text);
  return [...new Set([short, fold(long), short.replace(/(?<![aeq])ue|oe|ae/g, (pair) => pair[0]!)])];
}

function isGeneric(word: string): boolean {
  return spellings(word).some((spelling) => GENERIC_WORDS.has(spelling));
}

/**
 * - `given`: first names, account names and names written in one word ("annaschmidt")
 * - `family`: often nouns ("Klein", "Bauer"), so lower case never means the person
 * - `extra`: more words of the display name, only replaced next to another name of the person
 */
type NameKind = (typeof NAME_KINDS)[number];
/** The most certain one first. */
const NAME_KINDS = ["given", "family", "extra"] as const;

interface NameEntry {
  readonly person: number;
  readonly kind: NameKind;
}

/** The names of a group of people; build once and share it between their submissions. */
export class NameIndex {
  private readonly names = new Map<string, NameEntry[]>();
  private readonly addresses = new Map<string, number>();
  private readonly initials = new Set<string>();
  /** Account names that are more than one word: `max.bauer`, `s12345`. */
  private readonly accounts = new Map<string, number>();
  private readonly accountsRe: RegExp | undefined;

  constructor(people: readonly PersonIdentity[]) {
    for (const person of people) {
      this.addPerson(person);
    }
    if (this.accounts.size > 0) {
      const alternatives = [...this.accounts.keys()]
        .sort((a, b) => b.length - a.length || (a < b ? -1 : 1))
        .map((name) => name.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"));
      // Also directly behind the n of "\\n".
      this.accountsRe = new RegExp(
        `(?:(?<![\\p{L}\\p{M}\\p{N}])|(?<=\\\\[abfnrtv]))(?:${alternatives.join("|")})(?![\\p{L}\\p{M}\\p{N}])`,
        "giu",
      );
    }
  }

  personByAddress(address: string): number | undefined {
    return this.addresses.get(address.normalize("NFC").toLowerCase());
  }

  findAccounts(text: string): readonly { start: number; end: number; person: number }[] {
    return this.accountsRe === undefined
      ? []
      : Array.from(text.matchAll(this.accountsRe), (match) => ({
          start: match.index,
          end: match.index + match[0].length,
          person: this.accounts.get(match[0].toLowerCase()) ?? 0,
        })).filter(
          ({ start, person }) =>
            person !== 0 &&
            !isEscapeLetter(text, start) &&
            // The n in "\nanna.a" is no part of the account, but that in `C:\nina.kern` is.
            (!/[\p{L}\p{N}]/u.test(text.charAt(start - 1)) || isEscapeLetter(text, start - 1)),
        );
  }

  /** `length` is shorter than the word in "Annas Lösung". */
  lookup(word: string): { readonly entries: readonly NameEntry[]; readonly length: number } | undefined {
    const folded = fold(word);
    const entries = this.names.get(folded);
    if (entries !== undefined) {
      return { entries, length: word.length };
    }
    const owners =
      folded.length > 3 && /s$/i.test(word) ? this.names.get(folded.slice(0, -1)) : undefined;
    return owners && { entries: owners, length: word.length - 1 };
  }

  /** Whether the letter abbreviates the other half of the name: the A of "Anna A.". */
  isInitial(letter: string, beside: NameEntry): boolean {
    return this.initials.has(`${beside.person} ${beside.kind} ${fold(letter)}`);
  }

  private addPerson(person: PersonIdentity): void {
    const { given: givenPart, family: familyPart } = readDisplayName(person.display_name);
    const words = lettersIn(`${givenPart} ${familyPart}`).filter((word) => !isAnd(word));
    let given = lettersIn(person.first_name.normalize("NFC"));
    let family = lettersIn(person.last_name.normalize("NFC"));
    // Some logins only send a display name, others only one half of the name. The words may be
    // ordinary ones, too: "Tim Schüler", "Dev Patel". Those are never replaced alone.
    const known = new Set([...given, ...family].map(fold));
    const others = words.filter((word) => !known.has(fold(word)));
    if (given.length === 0 && family.length === 0) {
      given = lettersIn(givenPart).filter((word) => !isAnd(word));
      family = lettersIn(familyPart).filter((word) => !isAnd(word));
    } else if (given.length === 0) {
      given = others;
    } else if (family.length === 0) {
      family = others;
    } else {
      others.forEach((word) => this.addName(person.id, word, "extra"));
    }

    // "Anna-Lena" is also written "Annalena", and "García López" "GarciaLopez".
    [...withoutParticles(given), given.join("")].forEach((word) => this.addName(person.id, word, "given"));
    [...withoutParticles(family), family.join("")].forEach((word) => this.addName(person.id, word, "family"));
    if (given.length > 0 && family.length > 0) {
      const givenParts = withoutParticles(given);
      const familyParts = withoutParticles(family);
      // "annaschmidt.py", "SchmidtAnna", "annaberg"; shorter ones may be words ("Al So").
      for (const last of [...familyParts, familyParts.join(""), family.join("")]) {
        for (const first of [...givenParts, given.join("")]) {
          if (first.length > 1 && last.length > 1 && first.length + last.length >= 6) {
            this.addName(person.id, first + last, "given");
            this.addName(person.id, last + first, "given");
          }
        }
      }
      family.forEach((word) => this.initials.add(`${person.id} given ${fold(word).charAt(0)}`));
      givenParts.forEach((word) => this.initials.add(`${person.id} family ${fold(word).charAt(0)}`));
    }

    // "Anna A." may be all a course shows of a longer name.
    for (const letter of words.filter((word) => word.length === 1)) {
      for (const kind of NAME_KINDS) {
        this.initials.add(`${person.id} ${kind} ${fold(letter)}`);
      }
    }

    for (const account of [person.username, person.email ?? ""]) {
      if (account.includes("@")) {
        this.addresses.set(account.normalize("NFC").toLowerCase(), person.id);
      }
      this.addAccount(person.id, account.split("@")[0]!);
    }
  }

  private addAccount(person: number, account: string): void {
    if (/^[\p{L}\p{M}]*$/u.test(account)) {
      if (!isGeneric(account)) {
        this.addName(person, account, "given");
      }
      return;
    }
    // Neither `schueler1` nor `max1` names anybody: programs use them, too.
    const isPersonal = /[._-]/.test(account)
      ? lettersIn(account).some((word) => word.length > 1 && !isGeneric(word))
      : lettersIn(account).some((word) => !isGeneric(word) && !EVERYDAY_WORDS.has(fold(word)));
    if (account.length >= 4 && (isPersonal || /\p{N}{4}/u.test(account))) {
      const umlauts = account
        .normalize("NFC")
        .replace(/(?<![aeq])ue|oe|ae/gi, (pair) => `${pair[0]!}\u0308`.normalize("NFC"));
      const withSharpS = [account, umlauts].flatMap((name) => [
        name,
        name.replace(/ss/gi, "ß"),
        name.replace(/ß/g, "ss"),
      ]);
      for (const spelling of [...withSharpS, ...spellings(account)]) {
        this.accounts.set(spelling.normalize("NFC").toLowerCase(), person);
        this.accounts.set(spelling.normalize("NFD").toLowerCase(), person);
      }
    }
  }

  private addName(person: number, word: string, kind: NameKind): void {
    if (word.length < 2) {
      return;
    }
    for (const spelling of spellings(word)) {
      const entries = this.names.get(spelling) ?? [];
      this.names.set(spelling, entries);
      const known = entries.findIndex((entry) => entry.person === person);
      if (known === -1) {
        entries.push({ person, kind });
      } else if (NAME_KINDS.indexOf(kind) < NAME_KINDS.indexOf(entries[known]!.kind)) {
        entries[known] = { person, kind };
      }
    }
  }
}

/** No first name, but a class, a course or a role: "Ana López, Klasse 10b", "Ana López, EF". */
const NO_FIRST_NAME_RE =
  /\p{N}|(?:kurs|klasse|stufe|jahrgang)$|^(?:jg\.?|ef|gk|lk|gast|lehrkraft|lehrer(?:in)?|sch(?:ü|ue)ler(?:in)?|lernende[rn]?|student(?:in)?|teacher)$/iu;

function readDisplayName(displayName: string): { readonly given: string; readonly family: string } {
  const [front = "", behindComma = ""] = displayName.normalize("NFC").replace(/\([^()]*\)/g, " ").split(",");
  const name = withoutTitle(front);
  const words = name.split(/\s+/).filter((word) => lettersIn(word).length > 0);
  // "García López, Ana"
  const firstNames = withoutTitle(behindComma)
    .split(/\s+/)
    .filter((word) => lettersIn(word).length > 0 && !NO_FIRST_NAME_RE.test(word));
  if (firstNames.length > 0) {
    return { given: firstNames.join(" "), family: name };
  }
  // The surname is the last word, "Klein-Schmidt" and "von Berg" included. "Frau Klein" only has a
  // surname, "Zeynep" only a first name.
  const least = name === front ? 1 : 0;
  let split = Math.max(least, words.length - 1);
  while (split > least && NAME_PARTICLES.has(fold(words[split - 1]!))) {
    split -= 1;
  }
  return { given: words.slice(0, split).join(" "), family: words.slice(split).join(" ") };
}

/** "Herr, Lukas" is a name, too. */
function withoutTitle(name: string): string {
  const rest = name.replace(TITLE_RE, "");
  return lettersIn(rest).length > 0 ? rest : name;
}

/** "zur Heide" is found by "Heide"; only a surname like "Le" is nothing but a particle. */
function withoutParticles(words: readonly string[]): readonly string[] {
  const others = words.filter((word) => !NAME_PARTICLES.has(fold(word)));
  return others.length > 0 ? others : words.slice(0, 1);
}

function isAnd(word: string): boolean {
  return /^(?:und|and)$/i.test(word);
}

function lettersIn(text: string): string[] {
  return text.match(LETTERS_RE) ?? [];
}

/** A word of a text, or a part of one such as the Anna of `LoesungAnna`. */
interface Word {
  readonly start: number;
  readonly end: number;
  readonly raw: string;
  readonly isPart: boolean;
  /** The identifier it stands in. */
  readonly run: string;
  readonly entries: readonly NameEntry[];
  /** Before `end` in the genitive. */
  readonly nameEnd: number;
}

function wordsOf(text: string, index: NameIndex): readonly Word[] {
  const words: Word[] = [];
  const add = (start: number, raw: string, run: string, isPart: boolean) => {
    const found = index.lookup(raw);
    words.push({
      start,
      end: start + raw.length,
      raw,
      isPart,
      run,
      entries: found?.entries ?? [],
      nameEnd: start + (found?.length ?? raw.length),
    });
  };
  for (const run of text.matchAll(RUN_RE)) {
    const identifier = run[0].normalize("NFC");
    for (const letters of run[0].matchAll(LETTERS_RE)) {
      let start = run.index + letters.index;
      let raw = letters[0];
      // In "\nAnna" the n belongs to the backslash, in "C:\nina" and "C:\ninaTest" it does not.
      if (
        text.charAt(start - 1) === "\\" &&
        /^[abfnrtv]/.test(raw) &&
        (/^.\p{Lu}/u.test(raw) ||
          isEscapeLetter(text, start) ||
          ![raw, raw.match(CAMEL_RE)![0]].some((part) => index.lookup(part) !== undefined))
      ) {
        start += 1;
        raw = raw.slice(1);
      }
      if (raw === "") {
        continue;
      }
      if (index.lookup(raw) !== undefined) {
        add(start, raw, identifier, false);
        continue;
      }
      const parts = Array.from(raw.matchAll(CAMEL_RE));
      for (const part of parts) {
        add(start + part.index, part[0], identifier, parts.length > 1);
      }
    }
  }
  return words;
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

/**
 * The text a reader sees. JSON files contain other files: each of their strings becomes lines of its
 * own, so that nothing is taken for a name across the end of a string.
 */
function readable(stored: string, path: string): DecodedText {
  const plainText: DecodedText = { text: stored, offsets: undefined };
  const outer = /\.json$/i.test(path)
    ? decode(plainText, JSON_SYNTAX_RE, (found) => (found === '"' ? "\n" : readJsonEscape(found)))
    : plainText;
  return decode(outer, LETTER_ESCAPE_RE, readLetterEscape);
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
/** For learners who number their own variables: `person1`. */
const OTHER_PLACEHOLDER_LABELS = { given: "Pseudonym", family: "Familienname" };

function isPlaceholderLike(text: string): boolean {
  return /(?:person|nachname)_?\d/i.test(text);
}

/** Pseudonymises the files of one submission; use a new instance for every submission. */
export class SubmissionPseudonymizer {
  private readonly numbers = new Map<string, number>();
  private readonly index: NameIndex;
  private readonly ownerId: number;
  /** Words in the names of files. There, lower case is no hint: `mueller.py`. */
  private readonly pathRuns = new Set<string>();
  private readonly assignmentRuns = new Set<string>();
  private labels = PLACEHOLDER_LABELS;

  constructor(index: NameIndex, ownerId: number) {
    this.index = index;
    this.ownerId = ownerId;
    this.numbers.set(String(ownerId), 1);
  }

  /** Same order as `files`. Equal input always yields equal output. */
  redactFiles(files: readonly SourceFile[]): readonly Redaction[] {
    const contents = files.map((file) => readable(file.content, file.path));
    for (const [position, file] of files.entries()) {
      addRuns(
        file.keepPath === true ? this.assignmentRuns : this.pathRuns,
        readable(file.path, "").text,
      );
      this.addMentionedPaths(contents[position]!.text);
      // `Person person1 = …` must not get a second `person1`.
      if (isPlaceholderLike(file.path) || isPlaceholderLike(contents[position]!.text)) {
        this.labels = OTHER_PLACEHOLDER_LABELS;
      }
    }
    const taken = new Set(files.map((file) => file.path));
    return files.map((file, position) => {
      let path = file.path;
      if (file.keepPath !== true) {
        const redacted = this.redactPath(file.path);
        path = redacted;
        for (let copy = 2; redacted !== file.path && taken.has(path); copy += 1) {
          path = numberedPath(redacted, copy);
        }
        taken.add(path);
      }
      const content = contents[position]!;
      return new Redaction(file, path, toStored(this.findEdits(content.text, file.path), content));
    });
  }

  /** Other texts about the submission, such as error messages. */
  redactText(text: string): string {
    const content = readable(text, "");
    this.addMentionedPaths(content.text);
    return applyEdits(text, toStored(this.findEdits(content.text, ""), content));
  }

  redactPath(path: string): string {
    const normalized = path.normalize("NFC");
    const name = readable(normalized, "");
    addRuns(this.pathRuns, name.text);
    // There are no escape sequences in a path.
    const result = applyEdits(normalized, toStored(this.findEdits(name.text.replaceAll("\\", "/"), ""), name));
    return result === normalized ? path : result;
  }

  private addMentionedPaths(text: string): void {
    for (const [path] of text.matchAll(FILE_PATH_RE)) {
      addRuns(this.pathRuns, path);
    }
    for (const pattern of [WEB_PROJECT_PATH_RE, HOME_FOLDER_RE]) {
      for (const match of text.matchAll(pattern)) {
        addRuns(this.pathRuns, match[1]!);
      }
    }
  }

  /** Each step only sees what the earlier ones left, so no replacement cuts another one in half. */
  private findEdits(text: string, path: string): readonly Edit[] {
    // Placeholders of the bug report filter stay; the names next to them must still be found.
    const own = text.replace(/\[REDACTED_[A-Z]+\]/g, (found) => "\0".repeat(found.length));
    const emails = this.findEmails(own, /\.py$/i.test(path));
    const rest = blankOut(own, emails);
    const accounts = this.index.findAccounts(rest).map(({ start, end, person }) => ({
      start,
      end,
      text: this.placeholder({ person, kind: "given" }, text.slice(start, end), text.charAt(end)),
    }));
    return byPosition([...emails, ...accounts, ...this.findNames(blankOut(rest, accounts))]);
  }

  private findEmails(text: string, isPython: boolean): readonly Edit[] {
    const edits: Edit[] = [];
    for (const match of text.matchAll(EMAIL_RE)) {
      // In "anna@schule.example.java" the extension is no part of the address.
      const stem = match[0].replace(FILE_EXTENSION_RE, "");
      let address = /@.+\./.test(stem) ? stem : match[0];
      const end = match.index + address.length;
      // In "\nanna@schule.example" the n belongs to the backslash.
      if (isEscapeLetter(text, match.index) && this.index.personByAddress(address) === undefined) {
        if (address.charAt(1) === "@") {
          continue; // "\n@app.route"
        }
        address = address.slice(1);
      }
      const person = this.personOfAddress(address);
      const isProduct =
        isPython &&
        this.index.personByAddress(address) === undefined &&
        MATRIX_ATTRIBUTE_RE.test(address);
      if (!isProduct) {
        const key = person === undefined ? `unknown:${fold(address)}` : String(person);
        edits.push({
          start: end - address.length,
          end,
          text: `person${this.numberOf(key)}@example.invalid`,
        });
      }
    }
    return edits;
  }

  private personOfAddress(address: string): number | undefined {
    const known = this.index.personByAddress(address);
    if (known !== undefined) {
      return known;
    }
    // "anna.schmidt@web.example", "annaschmidt@web.example"
    const words = lettersIn(address.slice(0, address.indexOf("@")));
    const people = words.map((word) => this.index.lookup(word)?.entries ?? []);
    if (people.length === 1) {
      const [only, ...others] = people[0]!;
      return only?.kind === "given" && others.length === 0 ? only.person : undefined;
    }
    return people[0]?.find(({ person }) =>
      people.every((entries) => entries.some((entry) => entry.person === person)),
    )?.person;
  }

  private findNames(text: string): readonly Edit[] {
    const words = wordsOf(text, this.index);
    const edits: Edit[] = [];
    for (let position = 0; position < words.length; position += 1) {
      const word = words[position]!;
      const entry = word.entries.length > 0 ? this.entryOf(text, words, position) : undefined;
      if (entry === undefined) {
        continue;
      }
      let { start, nameEnd: end } = word;
      const before = this.initialBeside(text, words, position, -1, entry);
      if (before !== undefined && before.start >= (edits.at(-1)?.end ?? 0)) {
        start = before.start;
      }
      const after = this.initialBeside(text, words, position, 1, entry);
      if (after !== undefined) {
        end = after.end;
        position += 1;
      }
      edits.push({
        start,
        end,
        text: this.placeholder(entry, text.slice(word.start, word.nameEnd), text.charAt(end)),
      });
    }
    return edits;
  }

  /** The A of "Anna A.", "A. Schmidt" or "Schmidt, A.", if the entry is Anna Schmidt. */
  private initialBeside(
    text: string,
    words: readonly Word[],
    position: number,
    step: -1 | 1,
    entry: NameEntry,
  ): Word | undefined {
    const word = words[position]!;
    let near = word;
    let other = words[position + step];
    // "A. von Berg", "A. O'Neil"
    for (let distance = 2; step === -1 && entry.kind === "family" && distance <= 4; distance += 1) {
      if (
        other === undefined ||
        other.entries.length > 0 ||
        !NAME_PARTICLES.has(fold(other.raw)) ||
        (this.index.isInitial(other.raw, entry) && isInitialGap(textBetween(text, near, other), other)) ||
        !isNameGap(text, other, near)
      ) {
        break;
      }
      near = other;
      other = words[position - distance];
    }
    if (
      other === undefined ||
      !/^\p{Lu}\p{M}*$/u.test(other.raw) ||
      // The class "10A"
      /\p{N}/u.test(text.charAt(other.start - 1) + text.charAt(other.end)) ||
      !this.index.isInitial(other.raw, entry) ||
      (step === 1 && word.nameEnd !== word.end)
    ) {
      return undefined;
    }
    const gap = textBetween(text, near, other);
    const isReversed = step === 1 && entry.kind === "family";
    return isInitialGap(isReversed ? gap.replace(",", "") : gap, other) ? other : undefined;
  }

  /** Whom the word means here, if it is a name at all. */
  private entryOf(text: string, words: readonly Word[], position: number): NameEntry | undefined {
    const word = words[position]!;
    const isOfAssignment = this.assignmentRuns.has(word.run);
    const inPath = this.pathRuns.has(word.run);
    if ((isOfAssignment && word.isPart) || (!inPath && isPartOfId(text, word))) {
      return undefined;
    }
    const beside = [-1, 1]
      .flatMap((step) => namesBeside(text, words, position, step))
      .filter((other) => isPair(text, word, other, inPath))
      .flatMap((other) => {
        const comma = textBetween(text, word, other).includes(",");
        return other.entries.map(({ person }) => ({ person, comma }));
      });
    const isBeside = (entry: NameEntry) => beside.some(({ person }) => person === entry.person);
    const initialsOf = (entry: NameEntry) =>
      ([-1, 1] as const)
        .map((step) => this.initialBeside(text, words, position, step, entry))
        .filter((initial) => initial !== undefined)
        .map((initial) => ({ person: entry.person, comma: textBetween(text, word, initial).includes(",") }));
    /** Two letters are too few on their own, but not in "Bo K.", "A. Li" and "Li, A.". */
    const isShort = /^\p{Lu}\p{L}$/u.test(word.raw.normalize("NFC")) && !EVERYDAY_WORDS.has(fold(word.raw));
    const candidates = word.entries.filter(
      (entry) =>
        isBeside(entry) ||
        (!isOfAssignment &&
          (isNameAlone(word, entry, inPath) || (isShort && initialsOf(entry).length > 0))),
    );
    if (candidates.length < 2) {
      return candidates[0];
    }
    // "Martin" may be the first name of one person and the surname of another. Several people may
    // share a first name; without a surname or an initial the owner is the most likely one.
    // "Bauer, Anna" is one person, but in "Ben Bauer, Anna Schmidt" the comma separates two.
    const evidence = (entry: NameEntry) =>
      [...beside, ...initialsOf(entry)]
        .filter(({ person }) => person === entry.person)
        .reduce((sum, { comma }) => sum + (comma ? 1 : 4), entry.person === this.ownerId ? 0.5 : 0);
    return candidates.reduce((best, entry) => (evidence(entry) > evidence(best) ? entry : best));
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

function addRuns(runs: Set<string>, path: string): void {
  for (const run of path.normalize("NFC").match(RUN_RE) ?? []) {
    runs.add(run);
  }
}

/** Whether the word is a name without another one next to it. */
function isNameAlone(word: Word, { kind }: NameEntry, inPath: boolean): boolean {
  const raw = word.raw.slice(0, word.nameEnd - word.start);
  const folded = fold(raw);
  if (
    kind === "extra" ||
    folded.length < 3 ||
    TYPE_WORDS.has(folded) ||
    NAME_PARTICLES.has(folded) ||
    isGeneric(raw)
  ) {
    return false;
  }
  if (EVERYDAY_WORDS.has(folded)) {
    return /^\p{Lu}.*\p{Ll}/u.test(word.raw) && (inPath || !word.isPart);
  }
  return kind === "given" || inPath || (isCapitalized(word.raw) && !word.isPart);
}

/** In "Anna BTest" the B belongs to the next word, in "AnnaB" to the name. */
function isInitialGap(gap: string, initial: Word): boolean {
  return gap === "" || (!initial.isPart && /^[ \t\u00a0._-]{1,3}$/.test(gap));
}

/** In either order. */
function textBetween(text: string, word: Word, other: Word): string {
  return text.slice(Math.min(word.end, other.end), Math.max(word.start, other.start));
}

function isNameGap(text: string, left: Word, right: Word): boolean {
  return right.start - left.end <= 3 && NAME_GAP_RE.test(text.slice(left.end, right.start));
}

/** Whether two words in a row may be a first name and a surname. */
function isPair(text: string, word: Word, other: Word, inPath: boolean): boolean {
  if (fold(word.raw) === fold(other.raw)) {
    return false;
  }
  if (inPath || (isCapitalized(word.raw) && isCapitalized(other.raw))) {
    return true;
  }
  // "max lang" and "anna li" are names, `max, lang = 1, 2` and "anna so wie" are not.
  return (
    !textBetween(text, word, other).includes(",") &&
    [word.raw, other.raw].every((raw) => raw.length > 2 || !EVERYDAY_WORDS.has(fold(raw)))
  );
}

/** The next words that may belong to the same name: of "Anna" in "Anna-Lena von Berg" Lena and Berg. */
function namesBeside(
  text: string,
  words: readonly Word[],
  position: number,
  step: number,
): readonly Word[] {
  const names: Word[] = [];
  let previous = words[position]!;
  for (let distance = 1; distance <= 3; distance += 1) {
    const other = words[position + step * distance];
    if (
      other === undefined ||
      !(step > 0 ? isNameGap(text, previous, other) : isNameGap(text, other, previous)) ||
      (other.entries.length === 0 && !NAME_PARTICLES.has(fold(other.raw)))
    ) {
      break;
    }
    if (other.entries.length > 0) {
      names.push(other);
    }
    previous = other;
  }
  return names;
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

function byPosition(edits: readonly Edit[]): readonly Edit[] {
  return [...edits].sort((a, b) => a.start - b.start);
}

/** Moves edits of the readable text to the stored one. */
function toStored(edits: readonly Edit[], { offsets }: DecodedText): readonly Edit[] {
  return offsets === undefined
    ? edits
    : edits.map((edit) => ({ ...edit, start: offsets[edit.start]!, end: offsets[edit.end]! }));
}

/** Same length, but nothing in the replaced places looks like a word or a gap between words. */
function blankOut(text: string, edits: readonly Edit[]): string {
  return applyEdits(
    text,
    edits.map((edit) => ({ ...edit, text: "\0".repeat(edit.end - edit.start) })),
  );
}

import type { DatabaseSync } from "node:sqlite";

/**
 * Replaces the names and e-mail addresses of a course in student files before an AI agent reads
 * them. This is pseudonymisation, not anonymisation: nicknames, typos, first names with less than
 * three letters, lower-case names that are everyday words (`max`), lower-case surnames (`klein`)
 * and surnames inside of longer identifiers stay readable.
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
  /(?:\p{Lu}\p{M}*)+(?!\p{Ll})|(?:\p{Lu}\p{M}*)?(?:\p{Ll}\p{M}*)+|[\p{L}\p{M}]+/gu;
/** Where `CAMEL_RE` splits an identifier: `LoesungAnna`, `ANNALoesung`. */
const CAMEL_BORDER_RE = /\p{Ll}\p{M}*\p{Lu}|\p{Lu}\p{M}*\p{Lu}\p{M}*\p{Ll}/u;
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
/** Up to a folder in `C:\Users\`, `..\` or, with doubled backslashes, any string. */
const WINDOWS_PATH_RE = /(?:(?<![\p{L}\p{N}])(?:\p{L}:|\.{1,2}|~)\\[^\n"'`<>|]*|\\\\)$/u;
/** Whether the n belongs to "\n". In `C:\nina` it does not. */
function isEscapeLetter(text: string, position: number): boolean {
  return (
    text.charAt(position - 1) === "\\" &&
    /[abfnrtv]/.test(text.charAt(position)) &&
    !WINDOWS_PATH_RE.test(text.slice(Math.max(0, position - 200), position))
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

function isCapitalized(text: string): boolean {
  return /^\p{Lu}/u.test(text);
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
        `(?:(?<![\\p{L}\\p{N}])|(?<=\\\\[abfnrtv]))(?:${alternatives.join("|")})(?![\\p{L}\\p{N}])`,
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
        })).filter(({ start, person }) => person !== 0 && !isEscapeLetter(text, start));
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
    const words = lettersIn(person.display_name.replace(/\([^()]*\)/g, " ")).filter((word) => !isAnd(word));
    const hasTitle = words.length > 0 && TITLES.has(fold(words[0]!));
    while (words.length > 0 && TITLES.has(fold(words[0]!))) {
      words.shift();
    }
    // Ordinary words may be names, too: "Tim Schüler", "Dev Patel". They are never replaced alone.
    const ordinary = words.filter(isGeneric);
    let display = words.filter((word) => !isGeneric(word));
    if (display.length === 0) {
      display = ordinary.splice(0);
    } else if (display.length === 1 && words[0] === display[0] && ordinary.length > 0) {
      display = [display[0]!, ordinary.pop()!];
    }
    let given = lettersIn(person.first_name);
    let family = lettersIn(person.last_name);
    const known = new Set([...given, ...family].map(fold));
    const others = display.filter((word) => !known.has(fold(word)));
    if (given.length === 0 && family.length === 0) {
      // Some logins only send a display name, others only one half of the name.
      // "Frau Klein" only has a surname.
      const hasFamily = display.length > 1 || hasTitle;
      given = hasFamily ? display.slice(0, -1) : display;
      family = hasFamily ? display.slice(-1) : [];
    } else if (given.length === 0) {
      given = others;
    } else if (family.length === 0) {
      family = others;
    } else {
      others.forEach((word) => this.addName(person.id, word, "extra"));
    }

    ordinary.forEach((word) => this.addName(person.id, word, "extra"));
    if (ordinary.length > 0) {
      this.addName(person.id, words.join(""), "given");
    }

    // "Anna-Lena" is also written "Annalena", and "García López" "GarciaLopez".
    [...given, given.join("")].forEach((word) => this.addName(person.id, word, "given"));
    [...family, family.join("")].forEach((word) => this.addName(person.id, word, "family"));
    if (given.length > 0 && family.length > 0) {
      const [first, all] = [given[0]!, given.join("")];
      // "annaschmidt.py", "SchmidtAnna", "annaberg"; shorter ones may be words ("Al So").
      for (const last of [
        family.join(""),
        family.filter((word) => !NAME_PARTICLES.has(fold(word))).join(""),
      ]) {
        for (const joined of [first + last, last + first, all + last]) {
          if (last.length > 1 && joined.length >= 6) {
            this.addName(person.id, joined, "given");
          }
        }
      }
      for (const word of family) {
        this.initials.add(`${person.id} given ${fold(word).charAt(0)}`);
      }
      this.initials.add(`${person.id} family ${fold(first).charAt(0)}`);
    }

    // "Anna A." may be all a course shows of a longer name.
    for (const letter of display.filter((word) => word.length === 1)) {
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
      for (const spelling of [account, umlauts, ...spellings(account)]) {
        this.accounts.set(spelling.normalize("NFC").toLowerCase(), person);
        this.accounts.set(spelling.normalize("NFD").toLowerCase(), person);
      }
    }
  }

  private addName(person: number, word: string, kind: NameKind): void {
    if (word.length < 2 || (isGeneric(word) && NAME_PARTICLES.has(fold(word)))) {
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

/**
 * "Autor: …", "@author …", "// Name: …": what follows is a name even if nobody knows it.
 * `field` labels also describe data ("Name: wird ausgegeben") and need a capital letter, `loose`
 * ones ("Von: Montag") additionally a first and a last name.
 */
const AUTHOR_LABEL_RE =
  /@author\b|(?<!\p{L})(?:(?:autor(?:[:/*_]?in(?:nen)?|en)?|author|verfasser(?:in)?|partner(?:in)?)[ \t]{0,9}:|(?:erstellt|bearbeitet|geschrieben|programmiert|entwickelt)[ \t]{1,9}von\b)|^[ \t]{0,40}(?:<!--+|\/\/+|\/\*+|\*+|#+|--+|"""|''')?[ \t]{0,40}(?:(?<field>(?:name|namen|vorname|nachname|sch(?:ü|ue)ler(?:in)?)[ \t]{0,9}:)|(?<loose>(?:gruppe|von)[ \t]{0,9}:|by\b:?))|[,;][ \t]{0,9}(?<nextField>(?:vorname|nachname)[ \t]{0,9}:)/gimu;
/** `<meta name="author" content="…">`, attributes in any order. */
const AUTHOR_META_RE =
  /<meta\b(?=[^<>]{0,300}\bname=[\\"']{0,2}author\b)[^<>]{0,300}?\bcontent=\\?["']/gi;
/** The label opens a comment. `x--`, `10//2`, `--farbe`, `*args` and `#feld` do not. */
const COMMENT_BEFORE_RE =
  /(?:(?:(?<!:)\/\/+|\/\*+!?|<!--+|"""|''')[ \t]*|(?:(?:^|\s)(?:#+|--)|^\s*\*+)[ \t]+)$/;
/** "#Autor:" without a space, but not the field `#autor: Buch`. */
const HASH_BEFORE_RE = /(?:^|\s)#+$/;
/** The label opens a string or an element: `"Autor: Zoe"`, `<p>Autor: Zoe</p>`. */
const TEXT_BEFORE_RE = /["'`>][ \t]*$/;
/** Names after a label, or a place where one has been replaced already. */
const LABELLED_RE = /\0+|[\p{L}\p{M}]+/gu;

/** Where a label stands, and how names after it look like there. */
interface LabelPlace {
  /** What may stand between the label and the first name, and between the words after that. */
  readonly first: RegExp;
  readonly next: RegExp;
  /** What follows a name. */
  readonly behind: RegExp;
  readonly allowLowerCase: boolean;
  readonly minWords: number;
}
/** `"Zoe", "Kim"` and `"Zoe" und "Kim"`, but not `'", "` where the string around the label ends. */
const NEXT_QUOTED_RE = /^["'“”‘’»][ \t]{0,3}[,;&+/][ \t]{0,3}["'„“‚‘«]$/;
const QUOTED_BEFORE_AND_RE = /^["'“”‘’»][ \t]{1,3}$/;
const QUOTED_AFTER_AND_RE = /^[ \t]{1,3}["'„“‚‘«]$/;
/** Nothing breaks here, so many ways to write a list of names are accepted. */
const IN_COMMENT: LabelPlace = {
  first: /^[ \t.,;:=&+/()@_[\]-]{0,6}["'„“‚‘«]?$/,
  next: /^[ \t.,;:=&+/()@_[\]-]{0,6}$/,
  behind: /^/,
  allowLowerCase: true,
  minWords: 1,
};
const IN_CODE: LabelPlace = {
  first: /^[ \t]{0,6}["'„“‚‘«]?$/,
  next: /^(?:[ \t]{1,3}|-|\.[ \t]{1,3}|[ \t]{0,3}[,&][ \t]{0,3})$/,
  behind: /^(?![\p{N}_$([{]|\.\p{L}|[ \t]{0,9}[=;])/u,
  allowLowerCase: false,
  minWords: 2,
};
/** The names fill the string or the element, so the closing mark shows that this is no code. */
const IN_TEXT: LabelPlace = { ...IN_CODE, behind: /^[.!]?[ \t]{0,3}(?:["'`\\]|<\/|,[ \t])/, minWords: 1 };
const IN_ATTRIBUTE: LabelPlace = { ...IN_TEXT, behind: /^/, allowLowerCase: true };
const TITLES = setOf("dr frau herr herrn prof team");
const NOT_IN_A_NAME = setOf(
  `abgabe am an auf aufgabe aus bearbeitet das datum date die ein eine erstellt fuer fur hat ich im in
   ist mit programmiert seite stand version vom war wird wir`,
);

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
    const contents = files.map((file) => readable(file.content, file.path));
    for (const [position, file] of files.entries()) {
      addRuns(
        file.keepPath === true ? this.assignmentRuns : this.pathRuns,
        readable(file.path, "").text,
      );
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
      const content = contents[position]!;
      return new Redaction(file, path, toStored(this.findEdits(content.text, file.path), content));
    });
    return this.redactions;
  }

  /** Other texts about the submission, such as error messages. */
  redactText(text: string): string {
    const content = readable(text, "");
    this.addMentionedPaths(content.text);
    return applyEdits(text, toStored(this.findEdits(content.text, ""), content));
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
        addRuns(this.fileRuns, content.text);
      }
    }
    for (const report of texts) {
      const { text } = readable(report, "");
      for (const run of text.normalize("NFC").match(RUN_RE) ?? []) {
        if (!this.fileRuns.has(run) && CAMEL_BORDER_RE.test(run)) {
          this.pathRuns.add(run);
        }
      }
      this.addMentionedPaths(text);
    }
    const shownPaths = new Map(this.redactions.map((file) => [file.originalPath, file.path]));
    for (const path of paths) {
      if (!shownPaths.has(path)) {
        addRuns(this.pathRuns, readable(path, "").text);
      }
    }
    return {
      text: (text) => this.redactText(text),
      // The file may be gone, too.
      path: (path) => shownPaths.get(path) ?? this.redactPath(path),
    };
  }

  redactPath(path: string): string {
    const normalized = path.normalize("NFC");
    const name = readable(normalized, "");
    addRuns(this.pathRuns, name.text);
    const result = applyEdits(normalized, toStored(this.findKnownNames(name.text, ""), name));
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
    const known = this.findKnownNames(own, path);
    const isProse = !/\.[a-z]+$/i.test(path) || /\.(?:txt|md|csv)$/i.test(path);
    return byPosition([...known, ...this.findLabelledNames(blankOut(own, known), isProse)]);
  }

  private findKnownNames(text: string, path: string): readonly Edit[] {
    const emails = this.findEmails(text, /\.py$/i.test(path));
    const rest = blankOut(text, emails);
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
      if (
        text.charAt(match.index - 1) === "\\" &&
        /^[abfnrtv][^@]/.test(address) &&
        this.index.personByAddress(address) === undefined
      ) {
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
    const other = words[position + step];
    if (
      other === undefined ||
      !/^\p{Lu}\p{M}*$/u.test(other.raw) ||
      !this.index.isInitial(other.raw, entry) ||
      (step === 1 && word.nameEnd !== word.end)
    ) {
      return undefined;
    }
    const gap = step === 1 ? text.slice(word.end, other.start) : text.slice(other.end, word.start);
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
    const beside = [-1, 1].flatMap((step) => {
      const other = nameBeside(text, words, position, step);
      return other !== undefined && isPair(text, word, other, inPath) ? other.entries : [];
    });
    const isBeside = (entry: NameEntry) => beside.some(({ person }) => person === entry.person);
    const candidates = word.entries.filter(
      (entry) => isBeside(entry) || (!isOfAssignment && isNameAlone(word, entry, inPath)),
    );
    // "Martin" may be the first name of one person and the surname of another. Several people may
    // share a first name; without a surname or an initial the owner is the most likely one.
    return (
      candidates.find(isBeside) ??
      candidates.find((entry) =>
        ([-1, 1] as const).some((step) => this.initialBeside(text, words, position, step, entry)),
      ) ??
      candidates.find((entry) => entry.person === this.ownerId) ??
      candidates[0]
    );
  }

  /** Names nobody in the course has, recognised by the label in front of them. */
  private findLabelledNames(text: string, isProse: boolean): readonly Edit[] {
    const edits: Edit[] = [];
    let position = 0;
    for (const label of labelsIn(text, isProse)) {
      for (const { start, end, words } of label.end >= position ? namesAfter(text, label) : []) {
        edits.push({ start, end, text: this.labelledPlaceholder(words) });
        position = end;
      }
    }
    return edits;
  }

  private labelledPlaceholder(words: readonly string[]): string {
    const people = words.map((word) => this.index.lookup(word)?.entries ?? []);
    const person = people[0]!.find((entry) =>
      people.every((entries) => entries.some((other) => other.person === entry.person)),
    )?.person;
    const key = person === undefined ? `unknown:${words.map(fold).join(" ")}` : String(person);
    return `${this.labels.given}${this.numberOf(key)}`;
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

interface AuthorLabel {
  readonly end: number;
  readonly place: LabelPlace;
  /** Only a first and a last name: "Von: Lea Muster". */
  readonly isLoose: boolean;
}

/**
 * A word behind a label is replaced there and nowhere else, which would break code. No language is
 * parsed to find out: only what stands directly before the label and behind the names decides. Where
 * that leaves a doubt, a first and a last name in a row are needed; code hardly ever has them.
 */
function labelsIn(text: string, isProse: boolean): readonly AuthorLabel[] {
  const labels: AuthorLabel[] = Array.from(text.matchAll(AUTHOR_META_RE), (match) => ({
    end: match.index + match[0].length,
    place: IN_ATTRIBUTE,
    isLoose: false,
  }));
  /** End of the last label in a comment: "// Autor: Zoe, Partner: Kim". */
  let commentEnd = -1;
  for (const match of text.matchAll(AUTHOR_LABEL_RE)) {
    const { field, nextField, loose } = match.groups ?? {};
    const end = match.index + match[0].length;
    // Labels at the start of a line are matched together with the comment mark.
    const start = end - (field ?? nextField ?? loose ?? match[0]).length;
    const before = text.slice(Math.max(0, start - 100), start);
    const line = before.slice(before.lastIndexOf("\n") + 1);
    const inComment =
      isProse ||
      match[0].startsWith("@") ||
      COMMENT_BEFORE_RE.test(line) ||
      (HASH_BEFORE_RE.test(line) && isCapitalized(text.slice(start, end))) ||
      (commentEnd !== -1 && /^[^\n*<>"'`]*$/.test(text.slice(commentEnd, start)));
    const isStrict = (field ?? nextField ?? loose) === undefined;
    // Not `name: "Rote Kugel"` and "ORDER\nBY Titel DESC".
    if (isStrict || inComment || /^\p{Lu}.*:$/u.test(text.slice(start, end))) {
      labels.push({
        end,
        place: inComment
          ? isStrict
            ? IN_COMMENT
            : { ...IN_COMMENT, allowLowerCase: false }
          : TEXT_BEFORE_RE.test(line)
            ? IN_TEXT
            : IN_CODE,
        isLoose: loose !== undefined,
      });
    }
    commentEnd = inComment ? end : -1;
  }
  return labels.sort((a, b) => a.end - b.end);
}

interface LabelledName {
  readonly start: number;
  readonly end: number;
  readonly words: readonly string[];
}

/** The names behind a label, up to the first word that is none. Known ones are blanked out. */
function namesAfter(text: string, label: AuthorLabel): readonly LabelledName[] {
  const rest = /^[^\n]{0,400}/.exec(text.slice(label.end, label.end + 400))![0];
  const names: LabelledName[] = [];
  const { place } = label;
  let minWords = label.isLoose ? 2 : place.minWords;
  /** Quotation marks only separate names if there is one in front of the first. */
  let isQuoted = false;
  let wasAnd = false;
  let name: { start: number; end: number; words: string[]; count: number } | undefined;
  let previousEnd = 0;
  /** At the start of a name; only there and in a lower-case name lower case is accepted. */
  let isStart = true;
  const finishName = () => {
    if (
      name !== undefined &&
      name.count >= minWords &&
      place.behind.test(text.slice(name.end, name.end + 10))
    ) {
      names.push(name);
      minWords = 1;
    }
    name = undefined;
  };
  for (const match of rest.matchAll(LABELLED_RE)) {
    const raw = match[0];
    const folded = fold(raw);
    const gap = rest.slice(previousEnd, match.index);
    const isAndWord = isAnd(raw);
    const isNext =
      previousEnd === 0
        ? place.first.test(gap)
        : place.next.test(gap) ||
          (isQuoted &&
            (NEXT_QUOTED_RE.test(gap) ||
              (isAndWord && QUOTED_BEFORE_AND_RE.test(gap)) ||
              (wasAnd && QUOTED_AFTER_AND_RE.test(gap))));
    if (!isNext) {
      break;
    }
    isQuoted ||= previousEnd === 0 && /["'„“‚‘«]$/.test(gap);
    wasAnd = isAndWord;
    previousEnd = match.index + raw.length;
    if (/[,;&+/]/.test(gap)) {
      finishName();
      isStart = true;
    }
    if (raw.startsWith("\0")) {
      finishName();
      minWords = place === IN_CODE ? minWords : 1;
      isStart = false;
    } else if (isAndWord || folded === "mit") {
      finishName();
      isStart = folded !== "mit";
    } else if (!(isStart && TITLES.has(folded)) && (!NAME_PARTICLES.has(folded) || isCapitalized(raw))) {
      const isLowerCaseName =
        place.allowLowerCase &&
        (isStart || (name?.words.length === 1 && !isCapitalized(name.words[0]!)));
      if (
        !(isCapitalized(raw) || isLowerCaseName) ||
        isGeneric(raw) ||
        NOT_IN_A_NAME.has(folded)
      ) {
        break;
      }
      name ??= { start: label.end + match.index, end: 0, words: [], count: 0 };
      // `Breite-Hoehe` is one word.
      name.count += name.count === 0 || /[ \t]/.test(gap) ? 1 : 0;
      name.end = label.end + previousEnd;
      name.words.push(raw);
      isStart = false;
    }
  }
  finishName();
  return names;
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
  const between = text.slice(Math.min(word.end, other.end), Math.max(word.start, other.start));
  return (
    !between.includes(",") &&
    [word.raw, other.raw].every((raw) => raw.length > 2 || !EVERYDAY_WORDS.has(fold(raw)))
  );
}

/** The next word of the same name, as the Schmidt of "Anna Schmidt" and the Berg of "Anna von Berg". */
function nameBeside(
  text: string,
  words: readonly Word[],
  position: number,
  step: number,
): Word | undefined {
  let previous = words[position]!;
  for (let distance = 1; distance <= 3; distance += 1) {
    const other = words[position + step * distance];
    if (other === undefined || !(step > 0 ? isNameGap(text, previous, other) : isNameGap(text, other, previous))) {
      return undefined;
    }
    if (other.entries.length > 0) {
      return other;
    }
    if (!NAME_PARTICLES.has(fold(other.raw))) {
      return undefined;
    }
    previous = other;
  }
  return undefined;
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

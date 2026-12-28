import { describe, expect, it } from "vitest";
import {
  NameIndex,
  SubmissionPseudonymizer,
  type PersonIdentity,
  type SourceFile,
} from "./pii-filter.js";

/**
 * Checks the rules at the top of pii-filter.ts with accounts and submissions put together at random.
 * PII_FILTER_CASES runs more of them, PII_FILTER_SEED others.
 */
const CASES = Number(process.env["PII_FILTER_CASES"] ?? 1_500);
const SEED = Number(process.env["PII_FILTER_SEED"] ?? 20_261_228);

const FIRST_NAMES = [
  "Anna", "Ben", "Jürgen", "Tim", "Nina", "Anna-Lena", "Zeynep", "Łukasz", "Søren", "Felix", "Rita",
  "Tobias", "Vera", "Mohammed Ali", "José", "Bo", "Анна", "Max", "Rosa",
];
const LAST_NAMES = [
  "Bauer", "Müller", "Schmidt", "Yıldırım", "von Berg", "zur Heide", "O'Neil", "García López", "Weiß",
  "Klein-Peters", "Đorđević", "Groß", "Kern", "Ünal", "Neumann", "Tausch", "Li", "Иванова", "Lang",
  "X.",
];
/** Without any name, but with everything that looks like one. */
const CODE: Readonly<Record<string, readonly string[]>> = {
  "java": [
    "int max = Math.max(a, b); // sucht MAX(x)", "@Override public int getWert() { return wert; }",
    'String s = "a\\n@app.route()\\t@media.print";', "return x > autor ? \"C:\\\\temp\\\\neu\" : t;",
    "List<String> liste = new ArrayList<>(); // Autor: Zoe Fremd", "// Klasse 10A, Team B: fertig",
    "s = \"Option A:\\n@app.route\" + \"B:\\t@media.print\";", "int maxX = 100, maxs = 2, MAXX = 3;",
  ],
  "py": [
    "@author.setter", "y = X@W.transpose()", "def f(autor: str = None): return autor",
    "print('Zeile\\nWert:\\tx', r'\\bwort\\b', \"\\\\\\\\\")", "for x in liste: summe += x",
    "farbe = '#ada5b0' # 7f1ada20c9",
  ],
  "js": [
    "const o = { autor: buch.autor, name: titel };", "log(`Autor: ${buch.autor}`);", "/\\d+\\s*\\.a/.test(x);",
  ],
  "html": ['<meta name="author" content="Zoe Quast">', "<p lang=\"de\">Hallo &auml; &#252; %20</p>", '<div class="box">', '<img src="logo@2x.png">'],
  "txt": ["Partner: Kim Fremd, siehe Aufgabe 3 b.", "C:\\neu\\alt\\text.txt \\\\server\\frei\\readme.md",
    "C:\\Daten\\a.txt\\r\\n@app.route und \\t@media.print", "\\\\server\\frei\\a.py \\n@app.route",
    "C:\\Meine Dateien\\a.txt\\n{wert} Team A:\\n(wert) C:\\Daten ist da\\n@app.route"],
};

let state = 0;
const below = (count: number): number => {
  state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
  return (state >>> 8) % count;
};
const pick = <T>(values: readonly T[]): T => values[below(values.length)]!;
const lettersIn = (text: string) => text.match(/\p{L}[\p{L}\p{M}]*/gu) ?? [];
/** Written without umlauts. */
const spelledOut = (text: string) =>
  text.replace(/[äöüß]/g, (letter) => ({ ä: "ae", ö: "oe", ü: "ue", ß: "ss" })[letter]!);
/** Everything the rules treat as equal is equal here; written independently of the filter. */
const simplified = (text: string) =>
  spelledOut(text.normalize("NFC").toLowerCase())
    .replace(/[łøđıə]/g, (letter) => ({ ł: "l", ø: "o", đ: "d", ı: "i", ə: "a" })[letter]!)
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/ue|oe|ae/g, (pair) => pair[0]!);

interface Member {
  readonly identity: PersonIdentity;
  readonly first: string;
  readonly last: string;
  /** The words of the display name count, because the first or the last name is empty. */
  readonly usesDisplayName: boolean;
}

function randomPeople(): readonly Member[] {
  const names = new Set<string>();
  while (names.size < 4) {
    names.add(`${pick(FIRST_NAMES)}|${pick(LAST_NAMES)}`);
  }
  return [...names].map((name, index) => {
    const [first, last] = name.split("|") as [string, string];
    const empty = pick(["", "", "", "first", "last", "first last"]);
    const account = `${simplified(first).replace(/\W/g, "") || "konto"}.k${index}x`;
    return {
      first,
      last,
      usesDisplayName: empty !== "",
      identity: {
        id: index + 1,
        username: pick([
          account,
          `${account}@schule.example`,
          `s12345${index}`,
          `12345${index}`,
          last === "X." ? account : `${first.charAt(0)}.${lettersIn(last).join("")}`,
        ]),
        display_name: pick([`${first} ${last}`, `${last}, ${first}`, `Frau ${last}, ${first} (Klasse 10b)`]),
        first_name: empty.includes("first") ? "" : first,
        last_name: empty.includes("last") ? "" : last,
        email: pick([
          null,
          `post${index}@web.example`,
          `${lettersIn(pick([first, last])).join("-")}@schule${index}.example`,
          `${lettersIn(`${first} ${last}`).join(".")}@schule${index}.example`,
        ]),
      },
    };
  });
}

/** One way to write the person that rule 8 does not leave readable. */
function mention({ first, last, identity }: Member): string {
  const isWord = lettersIn(first).some((word) => ["Max", "Rosa"].includes(word));
  const withoutSpaces = (text: string) => lettersIn(text).join("");
  const written = pick([
    `${first} ${last}`,
    `${last}, ${first}`,
    `${first} ${last.charAt(0).toUpperCase()}.`,
    `${pick(["A", "J", "Ö"])}. ${last.replace(/^(?:von|zur) /, "")}`,
    `${first}_${last}`.replaceAll(" ", "_"),
    `${first} ${last}`.toUpperCase(),
    first.length > 2 ? first : `${first} ${last}`,
    last.length > 2 ? last : `${last}, ${first}`,
    isWord || first.length < 3 ? `${first} ${last}` : first.toLowerCase(),
    first.length < 3 ? `${first} ${last}` : `Loesung${withoutSpaces(first)}`,
    last === "X." ? `${first} ${last}` : withoutSpaces(`${first}${last}`),
    isWord || last === "X." ? `${first} ${last}` : withoutSpaces(`${last}${first}`).toLowerCase(),
    identity.username,
    identity.email ?? identity.username,
    `zoe${below(3)}@web.example`,
  ]);
  return pick([written, written, spelledOut(written), written.normalize("NFD")]);
}

/** Puts the text where a learner may write it; what is in front never ends in a letter. */
function surrounded(text: string): string {
  return pick([
    `// ${text}`, `"${text}"`, `x = '${text}'; y = 1`, `"Hallo\\n${text}\\n"`, `"\\t${text}"`,
    `/* Autor: ${text} */`, `<p>${text}</p>`, `(${text})`, `C:\\Users\\${text}\\Desktop`,
    `\\\\server\\${text}\\a.txt`, `bilder/${text}.png`, `[REDACTED_USER] ${text}`, `"Team A:\\n${text}"`, `"\u0308${text}"`,
    `"C:\\\\Users\\\\a.txt\\n${text}"`, `C:\\Users\\Desktop\\${text}`, `"\\\\${text}"`,
    `C:\\Users\\${text}\\t_neu\\a.py`, `C:\\Users\\${text}\\Meine Dateien\\n_alt\\a.py`,
    `C:\\Daten\\a.txt und C:\\temp\\${text}\\a.py`, `\\\\server\\Klasse 8\\${text}\\a.py \\n(x)`,
  ]);
}

/** Words of people in the text that rule 8 does not explain. */
function leaksIn(shown: string, people: readonly Member[]): readonly string[] {
  const words = shown
    .replace(/(?:person|nachname)\d+(?:@example\.invalid)?/gi, " ")
    .match(/\p{L}[\p{L}\p{M}]*/gu) ?? [];
  const names = new Map<string, "first" | "last">();
  for (const { first, last, usesDisplayName, identity } of people) {
    for (const word of lettersIn(last)) {
      names.set(simplified(word), usesDisplayName ? "first" : "last");
    }
    // The X of "Max X." is no name, so `maxX` is no leak.
    const lastWords = last === "X." ? [] : lettersIn(last);
    for (const word of [...lettersIn(first), [...lettersIn(first), ...lastWords].join("")]) {
      names.set(simplified(word), "first");
    }
    if (shown.includes(identity.username) || (identity.email !== null && shown.includes(identity.email))) {
      return [identity.username];
    }
  }
  return words.filter((word) => {
    const kind = names.get(simplified(word));
    const isLower = word === word.toLowerCase();
    return (
      kind !== undefined &&
      word.normalize("NFC").length > 2 &&
      !["von", "zur"].includes(word.toLowerCase()) &&
      !(isLower && kind === "last") &&
      !(["max", "rosa", "lang"].includes(word.toLowerCase()) && (isLower || word === word.toUpperCase()))
    );
  });
}

function randomFile(people: readonly Member[], names: boolean, index: number): SourceFile {
  const extension = pick(Object.keys(CODE));
  const lines = Array.from({ length: 1 + below(5) }, () =>
    names && below(2) === 0
      ? `${pick(["", "  "])}${surrounded(mention(pick(people)))}`
      : pick(CODE[extension]!),
  );
  const content = lines.join(pick(["\n", "\r\n"]));
  const member = pick(people);
  const stem = names && below(2) === 0 ? `${pick([member.first, member.last]).replaceAll(" ", "_")}_${index}` : `datei${index}`;
  if (extension === "py" || below(3) > 0) {
    return { path: `${stem}.${extension}`, content };
  }
  const files = [{ path: `${stem}.html`, content }];
  // Numbers may look like an account, but have to stay numbers.
  const project = { entryHtml: `${stem}.html`, files, sizes: [123_450 + below(4), -123_451, true, null] };
  return { path: `${stem}.web.json`, content: JSON.stringify(project, null, pick([0, 2])) };
}

describe("rules of the name filter with random submissions", () => {
  it("replaces every name, changes nothing else and leads back to the stored text", () => {
    state = SEED;
    for (let run = 0; run < CASES; run += 1) {
      const people = randomPeople();
      const nameIndex = new NameIndex(people.map(({ identity }) => identity));
      const pseudonymizer = () => new SubmissionPseudonymizer(nameIndex, people[0]!.identity.id);
      const hasNames = run % 3 > 0;
      const files = Array.from({ length: 1 + below(3) }, (_, index) => randomFile(people, hasNames, index));
      const shown = pseudonymizer().redactFiles(files);
      const about = JSON.stringify({ run, people: people.map(({ identity }) => identity), files });

      expect(new Set(shown.map(({ path }) => path)).size, about).toBe(files.length);
      for (const [index, file] of files.entries()) {
        const { content, path } = shown[index]!;
        if (!hasNames) {
          expect({ path, content }, about).toEqual(file);
          continue;
        }
        const isJson = path.endsWith(".json");
        const texts = isJson
          ? (JSON.parse(content) as { files: SourceFile[] }).files.flatMap((inner) => [inner.path, inner.content])
          : [content];
        for (const text of [path, ...texts]) {
          expect(leaksIn(text, people), `${text}\n${about}`).toEqual([]);
          expect(text, about).not.toMatch(/(?:erson|achname|ERSON|ACHNAME)\d+,? ?\p{Lu}\.|\p{Lu}\.,? ?(?:[Pp]erson|[Nn]achname|PERSON|NACHNAME)\d/u);
        }
        const storedLines = file.content.split("\n");
        const shownLines = content.split("\n");
        expect(shownLines.length, about).toBe(storedLines.length);
        if (!isJson) {
          expect(pseudonymizer().redactText(file.content).split("\n").length, about).toBe(storedLines.length);
        }
        // What stands outside of the placeholders is found again at its place.
        for (const [line, text] of shownLines.entries()) {
          for (const { 0: rest, index: at } of text.matchAll(/(?<=^|\d|invalid)[^\p{L}\p{M}\d]+(?=$|person\d|nachname\d)/giu)) {
            const start = shown[index]!.toOriginalColumn(line + 1, at + 1, "start") - 1;
            const end = shown[index]!.toOriginalColumn(line + 1, at + rest.length + 1, "end") - 1;
            expect(storedLines[line]!.slice(start, end), `${rest}\n${about}`).toBe(rest);
          }
        }
      }
    }
  }, 60_000 + CASES * 10);
});

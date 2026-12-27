import { describe, expect, it } from "vitest";
import {
  NameIndex,
  SubmissionPseudonymizer,
  type PersonIdentity,
  type SourceFile,
} from "./pii-filter.js";

function person(
  id: number,
  firstName: string,
  lastName: string,
  more: Partial<PersonIdentity> = {},
): PersonIdentity {
  return {
    id,
    username: `konto${id}@schule.example`,
    display_name: `${firstName} ${lastName}`.trim(),
    first_name: firstName,
    last_name: lastName,
    email: null,
    ...more,
  };
}

const PEOPLE: readonly PersonIdentity[] = [
  person(1, "Anna", "A.", { username: "anna@preview.local", email: "anna@preview.local" }),
  person(2, "Ben", "B."),
  person(3, "Max", "Bauer", { username: "max.bauer", email: "max.bauer@schule.example" }),
  person(4, "Jürgen", "Müller"),
  person(5, "Anna-Lena", "von Berg"),
  person(6, "", "", { username: "lti-77", display_name: "Zeynep Yılmaz" }),
];

function redactAll(files: readonly SourceFile[], ownerId = 1, people = PEOPLE) {
  return new SubmissionPseudonymizer(new NameIndex(people), ownerId).redactFiles(files);
}

function redact(path: string, content: string, ownerId = 1): string {
  return redactAll([{ path, content }], ownerId)[0]!.content;
}

function redactReport(pseudonymizer: SubmissionPseudonymizer, text: string): string {
  return pseudonymizer.createReportFilter([text], []).text(text);
}

function redactReportPath(pseudonymizer: SubmissionPseudonymizer, path: string): string {
  return pseudonymizer.createReportFilter([], [path]).path(path);
}

describe("pseudonymising submissions", () => {
  it("replaces names, account names and addresses of the course", () => {
    expect(
      redact("A.java", "/** @author Anna A. (anna@preview.local), Partner: Ben B. */"),
    ).toBe("/** @author Person1. (person1@example.invalid), Partner: Person2. */");
    expect(redact("A.java", "// Anna und Ben B., Max Bauer")).toBe(
      "// Person1 und Person2., Person3 Nachname3",
    );
    expect(redact("a.py", "# von max.bauer, BAUER, Max und maxbauer@web.example")).toBe(
      "# von person2, NACHNAME2, Person2 und person2@example.invalid",
    );
    expect(redact("A.java", "// Zeynep hat geholfen")).toBe("// Person2 hat geholfen");
  });

  it("knows other spellings, initials and the genitive", () => {
    for (const [spelling, shown] of [
      ["Jürgen Müller", "Person1 Nachname1"],
      ["Juergen Mueller", "Person1 Nachname1"],
      ["Müller, Jürgen", "Nachname1, Person1"],
      ["Jurgen", "Person1"],
      ["JÜRGEN", "PERSON1"],
      ["Jürgen M", "Person1"],
      ["J. Müller", "Nachname1"],
      ["Ju\u0308rgen", "Person1"],
      ["J\\u00fcrgen", "Person1"],
      ["J&uuml;rgen M&#252;ller", "Person1 Nachname1"],
      ["J%C3%BCrgen%20M%c3%bcller", "Person1%20Nachname1"],
    ] as const) {
      expect(redact("A.java", `// ${spelling}!`, 4)).toBe(`// ${shown}!`);
    }
    // The account says "Mueller", the learner writes "Müller".
    expect(
      redactAll([{ path: "A.java", content: "// Müller" }], 1, [person(1, "Tim", "Mueller")])[0]!
        .content,
    ).toBe("// Nachname1");
    expect(redact("A.java", "// Annas Idee, Bens Klasse")).toBe(
      "// Person1s Idee, Person2s Klasse",
    );
    expect(redact("A.java", "// Anna-Lena von Berg und Lena", 5)).toBe(
      "// Person1-Person1 von Nachname1 und Person1",
    );
  });

  it("finds names with special letters in every common spelling", () => {
    const people = [
      person(1, "Işıl", "Yılmaz"),
      person(2, "Çağrı", "Kılıç"),
      person(3, "Łukasz", "Wałęsa"),
      person(4, "Søren", "Đorđević"),
      person(5, "Şeyma", "Yıldız"),
      person(6, "Elif", "Demir"),
      person(7, "Jörg", "Müßig"),
    ];
    const show = (path: string, content: string) => redactAll([{ path, content }], 1, people)[0]!;
    for (const [owner, spelled] of [
      [1, ["Işıl Yılmaz", "Isil Yilmaz", "ISIL YILMAZ", "IŞIL YILMAZ", "isil yilmaz", "Yilmaz", "YILMAZ", "Isil Y", "IsilYilmaz", "yilmazisil"]],
      [2, ["Cagri Kilic", "ÇAĞRI KILIÇ", "Cagri", "KILIC"]],
      [3, ["Lukasz Walesa", "LUKASZ WALESA", "ŁUKASZ WAŁĘSA", "Walesa"]],
      [4, ["Soren Dordevic", "Soeren Djordjevic", "SØREN ĐORĐEVIĆ", "DJORDJEVIC", "Dordevic"]],
      [5, ["Seyma Yildiz", "Şeyma YILDIZ", "SEYMA YILDIZ"]],
      [6, ["ELİF DEMİR", "DEMİR", "Demir"]],
      [7, ["Joerg Muessig", "JOERG MUESSIG", "MUESSIG", "MÜSSIG", "Jorg Mussig", "Müßig", "MÜßIG"]],
    ] as const) {
      for (const spelling of spelled) {
        expect(
          redactAll([{ path: "A.java", content: `// ${spelling}!` }], owner, people)[0]!.content,
          spelling,
        ).toMatch(/^\/\/ (?:(?:Person|Nachname)1(?: Nachname1)?)!$/i);
      }
    }
    expect(show("Isil_Yilmaz.java", "class Isil_Yilmaz{}\n// Lukasz Walesa, Soren Dordevic")).toMatchObject({
      path: "Person1_Nachname1.java",
      content: "class Person1_Nachname1{}\n// Person2 Nachname2, Person3 Nachname3",
      redacted: true,
    });
    for (const [path, shown] of [
      ["isilyilmaz.py", "person1.py"],
      ["IŞIL_YILMAZ.py", "PERSON1_NACHNAME1.py"],
      ["YilmazIsil.py", "Person1.py"],
      ["isil-yilmaz.py", "person1-nachname1.py"],
    ] as const) {
      expect(show(path, "").path).toBe(shown);
    }
  });

  it("recognises first and last name written together", () => {
    const people = [person(1, "Anna", "Schmidt"), person(2, "Al", "So")];
    const [file] = redactAll(
      [{ path: "annaschmidt.py", content: "# annaschmidt AnnaSchmidt SchmidtAnna, also" }],
      1,
      people,
    );
    expect(file).toMatchObject({
      path: "person1.py",
      content: "# person1 Person1 Person1, also",
    });
  });

  it("tells matrix products from addresses in Python code", () => {
    const code = "y = X@W.transpose()\nz = A@B.dot(c)";
    expect(redact("a.py", code)).toBe(code);
    expect(redact("a.py", "anna@preview.local\n'zoe@web.example' # zoe@web.example")).toBe(
      "person1@example.invalid\n'person2@example.invalid' # person2@example.invalid",
    );
    expect(redact("A.java", "zoe@web.example")).toBe("person2@example.invalid");
  });

  it("leaves everyday words and words of the languages alone", () => {
    const code = [
      "int max = Math.max(a, b); // sucht max, der Bauernhof ist lang",
      "int getMax() { return MAX; } char c = '\"'; boolean istBauer;",
      'String s = "max: " + max; // Annahme',
    ].join("\n");
    expect(redact("A.java", code)).toBe(code);
    expect(redact("A.java", 'print("Max Bauer"); // Bauer')).toBe(
      'print("Person2 Nachname2"); // Nachname2',
    );
    const people = [person(1, "Meta", "Link"), person(2, "Else", "List"), person(3, "Max", "Lang")];
    for (const [path, content] of [
      ["a.html", '<meta charset="utf-8"><link rel="stylesheet" href="a.css"><p lang="de">'],
      ["d.json", '{"schema":"oide.web.v1","meta":{"title":"Test"},"files":[]}'],
      ["A.java", "import java.util.List;\nif (a) { List<String> l; } else { }"],
      ["a.py", "max, lang = 1, 2"],
    ] as const) {
      expect(redactAll([{ path, content }], 1, people)[0]!.content).toBe(content);
    }
    expect(
      redactAll([{ path: "A.java", content: "// Meta, Else List, max lang" }], 1, people)[0]!
        .content,
    ).toBe("// Person1, Person2 Nachname2, person3 nachname3");
  });

  it.each([
    ["a.py", "x = 'Ben' # Ben\n\"\"\"Ben\nBen\"\"\"\nBen = 1", "x = 'Person2' # Person2\n\"\"\"Person2\nPerson2\"\"\"\nPerson2 = 1"],
    ["a.sql", "-- Ben\nSELECT ben FROM t WHERE n = 'Ben' /* Ben */", "-- Person2\nSELECT person2 FROM t WHERE n = 'Person2' /* Person2 */"],
    ["a.css", "/* Ben */ .Ben { content: 'Ben' }", "/* Person2 */ .Person2 { content: 'Person2' }"],
    ["a.js", "let Ben = `Hallo\nBen`; // Ben", "let Person2 = `Hallo\nPerson2`; // Person2"],
    [
      "a.html",
      "<!-- Ben --><h1>Ben</h1><script>let Ben = Math.max(1); // Ben</script><p>Ben",
      "<!-- Person2 --><h1>Person2</h1><script>let Person2 = Math.max(1); // Person2</script><p>Person2",
    ],
    ["a.txt", "Ben war hier", "Person2 war hier"],
    ["A.java", 'print("Autor:\\nBen"); """\nBen\n"""', 'print("Autor:\\nPerson2"); """\nPerson2\n"""'],
    ["A.java", 'print("offen\nBen b; // Ben', 'print("offen\nPerson2 b; // Person2'],
    ["d.json", '{"id":"Ben","text":"Ben sagt \\"ja\\""}', '{"id":"Person2","text":"Person2 sagt \\"ja\\""}'],
  ])("replaces a name the same way in comments, strings and code of %s", (path, before, after) => {
    expect(redact(path, before)).toBe(after);
  });

  it("replaces unknown names behind an author label", () => {
    expect(redact("A.java", "/**\n * @author Zoe Fremd, Klasse 10b\n * @version 1\n */")).toBe(
      "/**\n * @author Person2, Klasse 10b\n * @version 1\n */",
    );
    expect(redact("A.java", "// Name: Zoe Fremd und Ben")).toBe("// Name: Person3 und Person2");
    expect(redact("a.py", "# autor: zoe\n# Partnerin: Lia-Marie K.\n# Erstellt von Kim am 3.4.")).toBe(
      "# autor: Person2\n# Partnerin: Person3.\n# Erstellt von Person4 am 3.4.",
    );
    for (const [before, after] of [
      ["// Schüler: Zoe Quast", "// Schüler: Person2"],
      ["// Schuelerin: Zoe", "// Schuelerin: Person2"],
      ["// Vorname: Zoe, Nachname: Quast", "// Vorname: Person2, Nachname: Person3"],
      ["// Von: Zoe Quast", "// Von: Person2"],
      ["// Gruppe: Zoe Quast, Ben und Tim", "// Gruppe: Person3, Person2 und Person4"],
      ["// by Zoe Quast", "// by Person2"],
    ] as const) {
      expect(redact("A.java", before)).toBe(after);
    }
    expect(redact("a.html", '<meta name="author" content="Zoe Quast"><p>Zoe')).toBe(
      '<meta name="author" content="Person2"><p>Zoe',
    );
    expect(redact("a.html", "<meta content='Zoe Quast' name='author'>")).toBe(
      "<meta content='Person2' name='author'>",
    );
    for (const harmless of [
      "// Schüler: wird ausgegeben",
      "// Von: Montag",
      "// Gruppe: Rot",
      "// by default",
      '"<meta name=\'description\' content=\'Zoe Quast\'>"',
      "// Name: Name des Tieres",
      "// name: wird ausgegeben",
      "// der Vorname: String",
      "String name = \"Name: Hund\";",
    ]) {
      expect(redact("A.java", harmless)).toBe(harmless);
    }
  });

  it("renames files together with the class they declare", () => {
    const [solution, main] = redactAll([
      {
        path: "Anna_A_Loesung_mit_Ben.java",
        content: "class Anna_A_Loesung_mit_Ben { } // Anna_A_Loesung_mit_Ben",
      },
      { path: "src/Main.java", content: "new Anna_A_Loesung_mit_Ben(); new Anna();" },
    ]);
    expect(solution!.path).toBe("Person1_Loesung_mit_Person2.java");
    expect(solution!.content).toBe(
      "class Person1_Loesung_mit_Person2 { } // Person1_Loesung_mit_Person2",
    );
    expect(main).toMatchObject({
      path: "src/Main.java",
      content: "new Person1_Loesung_mit_Person2(); new Person1();",
      redacted: true,
    });
    const paths = ["AnnaLoesung.java", "loesungAnna2.py", "ben/Anna.txt", "ben/anna.txt", "Hannah.java"];
    expect(redactAll(paths.map((path) => ({ path, content: "" }))).map((file) => file.path)).toEqual([
      "Person1Loesung.java",
      "loesungPerson1_2.py",
      "person2/Person1.txt",
      "person2/person1.txt",
      "Hannah.java",
    ]);
  });

  it("leaves words alone that only look like the name of a renamed file", () => {
    const people = [
      person(1, "Maximilian", "Quer", { username: "max" }),
      person(2, "Tim", "List"),
    ];
    const python = 'm = max(3, 4) # sucht max\nd = {"max": m}';
    expect(redactAll([{ path: "max.py", content: python }], 1, people)[0]).toMatchObject({
      path: "max.py",
      content: python,
      redacted: false,
    });
    expect(redactAll([{ path: "a.py", content: "# Max" }], 1, people)[0]!.content).toBe("# Person1");

    const library = "import java.util.List;\nclass Main { List<String> namen; }";
    const own = "class Main { List namen; }";
    const contents = (list: string) =>
      redactAll(
        [
          { path: "List.java", content: list },
          { path: "Main.java", content: library },
          { path: "Eigene.java", content: own },
        ],
        2,
        people,
      ).map((file) => file.content);
    expect(contents("class Liste { }")).toEqual(["class Liste { }", library, own]);
    // A type every program uses is no name on its own.
    expect(contents("class List { } // Tim List")).toEqual([
      "class List { } // Person1 Nachname1",
      library,
      own,
    ]);
  });

  it("keeps imports of renamed Python files and Java packages working", () => {
    const files = redactAll([
      { path: "ben.py", content: "def f(): pass" },
      { path: "main.py", content: "from ben import f\nimport os, ben as b\nben.f()" },
      { path: "anna/Main.java", content: "package anna;" },
      { path: "Start.java", content: "import anna.Main;" },
    ]);
    expect(files.map((file) => [file.path, file.content])).toEqual([
      ["person2.py", "def f(): pass"],
      ["main.py", "from person2 import f\nimport os, person2 as b\nperson2.f()"],
      ["person1/Main.java", "package person1;"],
      ["Start.java", "import person1.Main;"],
    ]);
  });

  it("keeps links to renamed files working", () => {
    const files = redactAll([
      { path: "ben-seite.html", content: "" },
      { path: "bilder/Ben Bild.svg", content: "" },
      { path: "stil.css", content: "a { background: url(bilder/Ben%20Bild.svg) } .Ben { }" },
      {
        path: "index.html",
        content:
          '<a href="ben-seite.html">Ben</a><img src="./bilder/Ben%20Bild.svg"><!-- Ben Bild.svg, alte-ben-seite.html -->',
      },
      { path: "a.js", content: 'open("ben-seite.html"); ben.html' },
    ]);
    expect(files.map((file) => [file.path, file.content])).toEqual([
      ["person2-seite.html", ""],
      ["bilder/Person2 Bild.svg", ""],
      ["stil.css", "a { background: url(bilder/Person2%20Bild.svg) } .Person2 { }"],
      [
        "index.html",
        '<a href="person2-seite.html">Person2</a><img src="./bilder/Person2%20Bild.svg"><!-- Person2 Bild.svg, alte-person2-seite.html -->',
      ],
      ["a.js", 'open("person2-seite.html"); person2.html'],
    ]);
  });

  it("finds addresses behind other text", () => {
    expect(
      redact("a.txt", `_anna@preview.local ${"x".repeat(80)}_anna@preview.local a@b.example_zoe@web.example`),
    ).not.toMatch(/anna|zoe|web/);
  });

  it("leaves hashes and colours alone", () => {
    const people = [person(1, "Ada", "Quer"), person(2, "Tim", "Roth")];
    const show = (content: string) =>
      redactAll([{ path: "a.txt", content }], 1, people)[0]!.content;
    for (const id of ["7f1ada20c9", "ada20c9f", "#ada5b0", "#5ADA", "Qx7Tim3k"]) {
      expect(show(id)).toBe(id);
    }
    expect(show("Ada2 ada2008 2Tim Ada20c")).toBe("Person1_2 person1_2008 2Person2 Ada20c");
  });

  it("keeps the names of assignment files", () => {
    const file = { path: "Bauer.java", content: "class Bauer { }", keepPath: true };
    expect(redactAll([file])[0]).toMatchObject({
      path: "Bauer.java",
      content: "class Bauer { }",
      redacted: false,
    });
  });

  it("numbers per submission, so two submissions cannot be linked", () => {
    expect(redact("A.java", "// Ben", 2)).toBe("// Person1");
    expect(redact("A.java", "// Ben", 1)).toBe("// Person2");
    expect(redact("A.java", "// Ben", 3)).toBe("// Person2");
  });

  it("keeps lines and maps columns back to the stored text", () => {
    const content = "// Ben\r\nx = \"Anna A\" + \"Ben B\" + y;\r\n\r\n// Ende";
    const file = redactAll([{ path: "A.java", content }])[0]!;
    const shown = file.content.split("\n");
    const stored = content.split("\n");
    expect(shown).toHaveLength(stored.length);
    expect(shown[1]).toBe('x = "Person1" + "Person2" + y;\r');

    const column = (line: string, needle: string) => line.indexOf(needle) + 1;
    expect(file.toOriginalColumn(2, 1, "start")).toBe(1);
    expect(file.toOriginalColumn(2, column(shown[1]!, "y;"), "start")).toBe(
      column(stored[1]!, "y;"),
    );
    // Inside a placeholder: the whole name.
    const inside = column(shown[1]!, "son2");
    expect(file.toOriginalColumn(2, inside, "start")).toBe(column(stored[1]!, "Ben B"));
    expect(file.toOriginalColumn(2, inside, "end")).toBe(column(stored[1]!, "Ben B") + 5);
    // The end column is exclusive: a range up to a placeholder does not contain it.
    const ofPlaceholder = column(shown[1]!, "Person2");
    expect(file.toOriginalColumn(2, ofPlaceholder, "end")).toBe(column(stored[1]!, "Ben B"));
    expect(file.toOriginalColumn(2, ofPlaceholder + "Person2".length, "end")).toBe(
      column(stored[1]!, "Ben B") + 5,
    );
    expect(file.toOriginalColumn(4, 4, "start")).toBe(4);
    expect(file.toOriginalColumn(99, 7, "start")).toBe(7);
  });

  it("gives every file its own name, whatever the names look like", () => {
    for (const [paths, expected] of [
      [["Jürgen/...", "Juergen/..."], ["Person2/...", "Person2/_2..."]],
      [["Jürgen/", "Juergen/"], ["Person2/", "Person2/_2"]],
      [["Jürgen/.env", "Juergen/.env"], ["Person2/.env", "Person2/_2.env"]],
      [["Jürgen", "Juergen", "Jurgen"], ["Person2", "Person2_2", "Person2_3"]],
      // Learners who number their variables get another placeholder.
      [["person1.py", "anna.py"], ["person1.py", "pseudonym1.py"]],
    ] as const) {
      const content = "void f(String... args) { int x = 1; } // wait ...";
      const files = redactAll(paths.map((path) => ({ path, content })));
      expect(files.map((file) => file.path)).toEqual(expected);
      expect(files.map((file) => file.content)).toEqual(paths.map(() => content));
    }
    // Only the folder has the name of a person: "Main" and "Main.java" mean every such file.
    const start = "class Main { void f() { new Main(); } }";
    expect(
      redactAll([
        { path: "Anna/Main.java", content: "class Main { }" },
        { path: "anna/Main.java", content: "class Main { } // Main.java, anna/Main.java" },
        { path: "Main.java", content: start, keepPath: true },
      ]).map((file) => [file.path, file.content]),
    ).toEqual([
      ["Person1/Main.java", "class Main { }"],
      ["person1/Main.java", "class Main { } // Main.java, person1/Main.java"],
      ["Main.java", start],
    ]);
  });

  it("finds names inside the names of files that are not part of the submission", () => {
    expect(redact("A.java", "// siehe LoesungBen.java und Annahme.java, src/annaTest.py")).toBe(
      "// siehe LoesungPerson2.java und Annahme.java, src/person1Test.py",
    );
    expect(
      redact("A.java", "// LoesungBen.JAVA, LoesungBen.blocks.json, BenProjekt.web.json, xBen.test.js"),
    ).toBe(
      "// LoesungPerson2.JAVA, LoesungPerson2.blocks.json, Person2Projekt.web.json, xPerson2.test.js",
    );
    expect(redact("A.java", 'lies("LoesungBen.java"); LoesungBen.java')).toBe(
      'lies("LoesungPerson2.java"); LoesungPerson2.java',
    );
  });

  it("finds surnames in lower-case file names, but not everyday words", () => {
    const people = [
      person(1, "Jürgen", "Müller", { username: "j.mueller" }),
      person(2, "Anna", "Schmidt"),
      person(3, "Tim", "Lang"),
      person(4, "Max", "I."),
    ];
    const paths = ["mueller.py", "schmidt_abgabe.html", "web/muller.css", "lang.py", "max_i.py"];
    expect(
      redactAll(paths.map((path) => ({ path, content: "" })), 1, people).map((file) => file.path),
    ).toEqual(["nachname1.py", "nachname2_abgabe.html", "web/nachname1.css", "lang.py", "max_i.py"]);
    expect(
      redactAll([{ path: "a.py", content: "# schmidt, siehe schmidt.py" }], 1, people)[0]!.content,
    ).toBe("# nachname2, siehe nachname2.py");
  });

  it("keeps the extension of files that are called like an address", () => {
    const [known, unknown] = redactAll([
      { path: "anna@preview.local.java", content: "// anna@preview.local.java, anna@preview.local" },
      { path: "zoe@web.example", content: "" },
    ]);
    expect(known).toMatchObject({
      path: "person1@example.invalid.java",
      content: "// person1@example.invalid.java, person1@example.invalid",
    });
    expect(unknown!.path).toBe("person2@example.invalid");
  });

  it("does not leave a name behind where replacements overlap", () => {
    for (const [path, content] of [
      ["LoesungBen x.txt", "// LoesungBen x.txt.anna@preview.local"],
      ["LoesungBen x.txt", "// LoesungBen x.txt.y@LoesungBen x.txt.anna@preview.local"],
      ["LoesungAnna x.txt", "// LoesungAnna x.txt.foo@example.com"],
    ] as const) {
      const shown = redactAll([{ path, content: "" }, { path: "A.java", content }])[1]!.content;
      expect(shown).not.toMatch(/ben|anna|foo/i);
    }
  });

  it("tells escape sequences from names behind a backslash", () => {
    const people = ["Ben", "Tim", "Nina", "Felix", "Rita"].map((name, index) =>
      person(index + 2, name, ""),
    );
    people.push(person(1, "Anna", "Bauer"));
    const show = (path: string, content: string) =>
      redactAll([{ path, content }], 1, people)[0]!.content;
    // No escape sequences: raw strings, HTML and SQL.
    for (const [path, content] of [
      ["a.py", 'p = r"C:\\ben\\tim\\nina\\felix\\rita\\t.py"'],
      ["a.html", "<p>C:\\ben\\tim\\nina\\felix\\rita</p>"],
      ["a.sql", "SELECT 'C:\\ben\\tim\\nina\\felix\\rita'"],
      ["a.js", "String.raw`C:\\ben\\tim\\nina\\felix\\rita`"],
    ] as const) {
      const shown = show(path, content);
      expect(shown, path).not.toMatch(/ben|tim|nina|felix|rita/i);
      expect(shown.match(/person\d/g), path).toHaveLength(5);
    }
    // The sequence between two names stays.
    expect(show("A.java", 'a = "Anna\\nBauer"; b = "Anna\\"Bauer"; c = "Anna Bauer";')).toBe(
      'a = "Person1\\nNachname1"; b = "Person1\\"Nachname1"; c = "Person1 Nachname1";',
    );
    expect(show("a.js", 's = "<meta name=\\"author\\" content=\\"Zoe Quast\\">"')).toBe(
      's = "<meta name=\\"author\\" content=\\"Person2\\">"',
    );
  });

  it("reads the files inside of a web project like single files", () => {
    const inner = (path: string, content: string) => ({ path, content });
    const project = (files: readonly { path: string; content: string }[]) =>
      JSON.stringify({ schema: "oide.web.v1", files }, null, 2);
    const before = project([
      inner(
        "index.html",
        '<meta name="author" content="Zoe Quast">\n<!-- @author Zoe Fremd -->\n<img src="ben.svg">',
      ),
      inner("app.js", '// @author Kim Quast\nlet Ben = 1; alert("Hallo\\nAnna"); log("Partner:\\tBen");'),
      inner("style.css", ".Ben { background: url(ben.svg) } /* C:\\ben */"),
      inner("ben.svg", "<svg></svg>"),
    ]);
    const [file] = redactAll([{ path: "project.web.json", content: before }]);
    expect((JSON.parse(file!.content) as { files: unknown }).files).toEqual([
      inner(
        "index.html",
        '<meta name="author" content="Person3">\n<!-- @author Person4 -->\n<img src="person2.svg">',
      ),
      inner(
        "app.js",
        '// @author Person5\nlet Person2 = 1; alert("Hallo\\nPerson1"); log("Partner:\\tPerson2");',
      ),
      inner("style.css", ".Person2 { background: url(person2.svg) } /* C:\\person2 */"),
      inner("person2.svg", "<svg></svg>"),
    ]);
    // Columns still lead back to the stored text.
    const line = file!.content.split("\n").findIndex((text) => text.includes("Hallo"));
    const shown = file!.content.split("\n")[line]!;
    const stored = before.split("\n")[line]!;
    expect(file!.toOriginalColumn(line + 1, shown.indexOf("log(") + 1, "start")).toBe(
      stored.indexOf("log(") + 1,
    );
    expect(redact("d.json", '{"text":"J\\u00fcrgen sagt \\"ja\\""}')).toBe(
      '{"text":"Person2 sagt \\"ja\\""}',
    );
  });

  it("replaces a whole name even if a class is called like its first part", () => {
    const people = [person(1, "Anna", "Li"), person(2, "Ben", "B.")];
    const show = (path: string, content: string) =>
      redactAll([{ path, content }], 1, people)[0]!.content;
    expect(show("Anna.java", "class Anna {} // Anna Li, Li Anna, Anna")).toBe(
      "class Person1 {} // Person1 Nachname1, Nachname1 Person1, Person1",
    );
    expect(show("Ben.java", "class Ben {} // Ben B")).toBe("class Person2 {} // Person2");
  });

  it("completes accounts that only have one half of the name", () => {
    const people = [
      person(1, "Anna", "", { display_name: "Anna Müller" }),
      person(2, "", "Schmidt", { display_name: "Ben Schmidt" }),
    ];
    const show = (path: string, content: string) => {
      const [file] = redactAll([{ path, content }], 1, people);
      return [file!.path, file!.content];
    };
    expect(show("annamueller.py", "# Anna Müller; Müller; Anna M")).toEqual([
      "person1.py",
      "# Person1 Nachname1; Nachname1; Person1",
    ]);
    expect(show("benschmidt.py", "# Ben Schmidt, Ben, Ben S")).toEqual([
      "person2.py",
      "# Person2 Nachname2, Person2, Person2",
    ]);
  });

  it("prefers the author where a first name is also a surname", () => {
    const people = [person(1, "Anna", "Martin"), person(2, "Martin", "Bauer")];
    expect(
      redactAll([{ path: "a.txt", content: "Martin Bauer, Martin, martin" }], 2, people)[0]!
        .content,
    ).toBe("Person1 Nachname1, Person1, person1");
  });

  it("does not take an initial in an account name for a word", () => {
    const people = [
      person(1, "Anna", "A.", { username: "anna.a" }),
      person(2, "Max", "I.", { username: "max.i", email: "max.i@schule.example" }),
    ];
    const show = (content: string) =>
      redactAll([{ path: "A.java", content }], 1, people)[0]!.content;
    expect(show("// Anna as parameter, max i ist 5, Max is cool")).toBe(
      "// Person1 as parameter, max i ist 5, Person2 is cool",
    );
    expect(show("// anna.a, max.i, max_i, Max I., Anna A")).toBe(
      "// person1, person2, max_i, Person2., Person1",
    );
  });

  it("does not insert two replacements for the same place", () => {
    expect(
      redact(
        "Anna_Loesung.java",
        'class Anna_Loesung {} // siehe Anna_Loesung.java\nString f = "Anna_Loesung.java";',
      ),
    ).toBe(
      'class Person1_Loesung {} // siehe Person1_Loesung.java\nString f = "Person1_Loesung.java";',
    );
    expect(
      redactAll([
        { path: "ben.py", content: "" },
        { path: "main.py", content: 'import ben\nopen("ben.py")' },
      ])[1]!.content,
    ).toBe('import person2\nopen("person2.py")');
    expect(redact("A.java", "// Max bauer@schule.example")).toBe(
      "// Person3 person2@example.invalid",
    );
    expect(redact("A.java", "// @author Max bauer@schule.example, Zoe Fremd")).toBe(
      "// @author Person3 person2@example.invalid, Person4",
    );
    expect(redactAll([{ path: "Max.txt", content: "Bauer Max.txt" }])[0]!.content).toBe(
      "Nachname2 Person2.txt",
    );
    expect(redact("A.java", '"\\nanna@preview.local"')).toBe('"\\nperson1@example.invalid"');
  });

  it("names classes in reports the way the files do", () => {
    const pseudonymizer = new SubmissionPseudonymizer(new NameIndex(PEOPLE), 1);
    pseudonymizer.redactFiles([
      { path: "AnnaLoesung.java", content: "class AnnaLoesung { MaxHeap heap; }" },
    ]);
    expect(redactReport(pseudonymizer, "AnnaLoesung.test1: 'MaxHeap' fehlt")).toBe(
      "Person1Loesung.test1: 'MaxHeap' fehlt",
    );
    expect(pseudonymizer.redactText("Siehe AnnaLoesung")).toBe("Siehe Person1Loesung");
    // The file of this class has been deleted since. "max" alone may be anything.
    expect(redactReport(pseudonymizer, "BenLoesung.test1: max, Anna, AnnaLoesung.java")).toBe(
      "Person2Loesung.test1: max, Person1, Person1Loesung.java",
    );
  });

  it("hides a class in reports that the files only mention in replaced form", () => {
    const pseudonymizer = new SubmissionPseudonymizer(new NameIndex(PEOPLE), 1);
    const [main] = pseudonymizer.redactFiles([
      { path: "Main.java", content: "// vorher in AnnaLoesung.java\nclass Main {}" },
    ]);
    expect(main!.content).toContain("Person1Loesung.java");
    expect(redactReport(pseudonymizer, "AnnaLoesung.test1")).toBe("Person1Loesung.test1");
  });

  it("knows a deleted file in every part of a report, whatever comes first", () => {
    const filter = new SubmissionPseudonymizer(new NameIndex(PEOPLE), 1).createReportFilter(
      ["package bauer", "package mueller", "in mueller/Stack.java"],
      ["bauer/Queue.java"],
    );
    expect(filter.text("package bauer")).toBe("package nachname2");
    expect(filter.text("package mueller")).toBe("package nachname3");
    expect(filter.path("bauer/Queue.java")).toBe("nachname2/Queue.java");
  });

  it("hides deleted classes that begin with a name in capitals", () => {
    const pseudonymizer = new SubmissionPseudonymizer(new NameIndex(PEOPLE), 1);
    expect(redactReport(pseudonymizer, "BAUERLoesung.test1")).toBe("NACHNAME2Loesung.test1");
  });

  it("hides deleted classes whose name is written with escapes", () => {
    for (const name of ["Müller", "M\\u00fcller", "M&uuml;ller"]) {
      const pseudonymizer = new SubmissionPseudonymizer(new NameIndex(PEOPLE), 1);
      expect(redactReport(pseudonymizer, `expected ${name}Loesung`)).toBe(
        "expected Nachname2Loesung",
      );
    }
  });

  it("stays fast on long reports about long files", () => {
    for (const [content, words] of [
      ["a".repeat(500_000), () => "aB"],
      ["int wertA = 1; ".repeat(33_000), (index: number) => `wertX${index}`],
      ["a".repeat(500_000), (index: number) => `BenX${index}`],
    ] as const) {
      const pseudonymizer = new SubmissionPseudonymizer(new NameIndex(PEOPLE), 1);
      pseudonymizer.redactFiles([{ path: "Main.java", content }]);
      const start = performance.now();
      // The limits of a stored check: 200 tests with name and message, 50 diagnostics.
      const texts = Array.from({ length: 450 }, (_, part) =>
        Array.from({ length: 330 }, (_, word) => words(part * 330 + word)).join(" ").slice(0, 1000),
      );
      texts.map(pseudonymizer.createReportFilter(texts, []).text);
      expect(performance.now() - start).toBeLessThan(5_000);
    }
  }, 30_000);

  it("names files in reports the way the list does, and hides those that are gone", () => {
    const pseudonymizer = new SubmissionPseudonymizer(new NameIndex(PEOPLE), 1);
    const paths = ["Anna/Main.java", "anna/Main.java", "Queue.java"];
    const files = pseudonymizer.redactFiles([
      ...paths.map((path) => ({ path, content: "" })),
      { path: "mueller/MaxHeap.java", content: "", keepPath: true },
    ]);
    expect(paths.map((path) => redactReportPath(pseudonymizer, path))).toEqual(
      files.slice(0, 3).map((file) => file.path),
    );
    expect(redactReportPath(pseudonymizer, "mueller/MaxHeap.java")).toBe("mueller/MaxHeap.java");
    expect(redactReportPath(pseudonymizer, "bauer/Queue.java")).toBe("nachname2/Queue.java");
    // Classes that have been deleted.
    expect(redactReport(pseudonymizer, "BauerLoesung.test1, MaxLoesung.test1, MaxHeap")).toBe(
      "Nachname2Loesung.test1, Person2Loesung.test1, MaxHeap",
    );
  });

  it("knows a surname in the spelling of everybody who has it", () => {
    const people = [person(1, "Tom", "Mcdonald"), person(2, "Tim", "McDonald")];
    for (const spelling of ["Mcdonald", "McDonald", "MCDONALD"]) {
      expect(
        redactAll([{ path: "A.java", content: `// ${spelling}` }], 1, people)[0]!.content,
      ).toMatch(/^\/\/ nachname1$/i);
    }
  });

  it("keeps surnames apart that only differ in an s", () => {
    for (const [first, second] of [["Peters", "Peter"], ["Peter", "Peters"]] as const) {
      const people = [person(1, "Tim", first), person(2, "Tim", second)];
      const [shown] = redactAll(
        [{ path: "a.txt", content: `Tim ${first}; Tim ${second}; ${second}` }],
        2,
        people,
      );
      expect(shown!.content).toBe("Person2 Nachname2; Person1 Nachname1; Nachname1");
    }
  });

  it("recognises authors in every usual way to write them", () => {
    for (const [before, after] of [
      ["// @author anna und zoe fremd", "// @author person1 und Person2"],
      ["// @author anna@preview.local, zoe fremd", "// @author person1@example.invalid, Person2"],
      ["// @author zoe fremd, kim quast", "// @author Person2, Person3"],
      ['// Autor: "Zoe Fremd", \'Kim\'', '// Autor: "Person2", \'Person3\''],
      ["// @author Zoe von Berg", "// @author Person3 von Nachname2"],
      ["// @author Zoe van Dam", "// @author Person2"],
      ["// Autor:in: Zoe", "// Autor:in: Person2"],
      ["// Autor/in: Zoe", "// Autor/in: Person2"],
      ["// Autor: Lang", "// Autor: Person2"],
      ["/*\n * Autor: zoe\n*/", "/*\n * Autor: Person2\n*/"],
      ["// @author Zoe Fremd hat das geschrieben", "// @author Person2 hat das geschrieben"],
    ] as const) {
      expect(redact("A.java", before)).toBe(after);
    }
  });

  it("recognises labels in the first line of files in a web project and in HTML comments", () => {
    for (const [path, content, shown] of [
      ["app.js", "// Name: Zoe Fremd\nlet x = 1;", "// Name: Person2\nlet x = 1;"],
      ["style.css", "/* Schüler: Kim Quast */\nbody {}", "/* Schüler: Person2 */\nbody {}"],
      ["index.html", "<!-- Name: Lea Muster -->\n<p>Hi</p>", "<!-- Name: Person2 -->\n<p>Hi</p>"],
      ["index.html", "<!-- Von: Lea Muster -->", "<!-- Von: Person2 -->"],
      ["a.js", "// @author Zoe", "// @author Person2"],
    ] as const) {
      expect(redact(path, content)).toBe(shown);
      // Without any line breaks, and the path behind the content.
      const project = JSON.stringify({ files: [{ content, path }] });
      expect(redact("project.web.json", project)).toBe(
        JSON.stringify({ files: [{ content: shown, path }] }),
      );
    }
    expect(redact("a.js", 'const h = "// Autor: Zoe"; const greeting = "Hallo";')).toBe(
      'const h = "// Autor: Person2"; const greeting = "Hallo";',
    );
    expect(redact("a.js", "let a = \"x\"; // autor: 'zoe'")).toBe(
      "let a = \"x\"; // autor: 'Person2'",
    );
  });

  it("replaces account names that are also the surname or a second name", () => {
    const people = [
      person(1, "Tim", "Schmidt", { username: "schmidt" }),
      person(2, "Jürgen", "Müller", { email: "mueller@schule.example" }),
      person(3, "Anna", "Bauer", { username: "maria", display_name: "Anna Maria Bauer" }),
    ];
    expect(
      redactAll([{ path: "a.py", content: "# von schmidt, mueller und Maria, maria" }], 1, people)[0]!
        .content,
    ).toBe("# von person1, person2 und Person3, person3");
  });

  it("finds names in longer words behind a backslash", () => {
    const people = ["Anna", "Ben", "Nina", "Tim", "Felix"].map((name, index) =>
      person(index + 1, name, "Bauer"),
    );
    const path = "C:\\annaLoesung\\benTest\\ninaAbgabe\\timProjekt\\felixCode.py";
    for (const content of [`p = r"${path}"`, `p = ${JSON.stringify(path)}`, '"\\nBauer \\nbenTest"']) {
      for (const [file, stored] of [
        ["A.java", content],
        ["project.web.json", JSON.stringify({ files: [{ content }] })],
      ] as const) {
        expect(redactAll([{ path: file, content: stored }], 1, people)[0]!.content).not.toMatch(
          /anna|ben|nina|tim|felix|bauer/i,
        );
      }
    }
  });

  it("keeps lists of people apart from names with an initial", () => {
    const people = [person(1, "Anna", "Bauer"), person(2, "Lou", "O'Neill")];
    for (const [before, after] of [
      ["Bauer, A.", "Nachname1."],
      ["Anna, B", "Person1, B"],
      ["Anna BTest", "Person1 BTest"],
      ["A. Bauer", "Nachname1"],
      ["AnnaB", "Person1"],
      ["Neill, ONeill, oneill.py", "Nachname2, Nachname2, nachname2.py"],
    ] as const) {
      expect(redactAll([{ path: "A.java", content: before }], 1, people)[0]!.content).toBe(after);
    }
    expect(
      redactAll([{ path: "a.html", content: "Garc&iacute;a, Fran&ccedil;ois&nbsp;G" }], 1, [
        person(1, "François", "García"),
      ])[0]!.content,
    ).toBe("Nachname1, Person1");
  });

  it("finds names with two letters next to the other half of the name", () => {
    const people = [person(1, "Bo", "Schmidt"), person(2, "Anna", "Li"), person(3, "Bo", "So")];
    for (const [path, shown] of [
      ["bo_schmidt.py", "person1_nachname1.py"],
      ["anna_li.py", "person2_nachname2.py"],
      ["bo-so.py", "person2-nachname2.py"],
    ] as const) {
      expect(redactAll([{ path, content: "" }], 1, people)[0]!.path).toBe(shown);
    }
    expect(
      redactAll(
        [{ path: "a.py", content: "# bo schmidt, Bo schmidt; anna Li; bo Schmidt; bo so wie Li" }],
        1,
        people,
      )[0]!.content,
    ).toBe("# person1 nachname1, Person1 nachname1; person2 Nachname2; person1 Nachname1; bo so wie Li");
    expect(
      redactAll([{ path: "a.py", content: "for x in anna: pass" }], 1, [person(1, "Anna", "In")])[0]!
        .content,
    ).toBe("for x in person1: pass");
  });

  it("replaces addresses in Python comments, whatever follows", () => {
    expect(redact("a.py", "# maxbauer@web.example(10a) und zoe@gmail.example(10b)")).toBe(
      "# person2@example.invalid(10a) und person3@example.invalid(10b)",
    );
  });

  it("reads escaped names in reports and file names as well", () => {
    const pseudonymizer = new SubmissionPseudonymizer(new NameIndex(PEOPLE), 4);
    expect(
      pseudonymizer.redactText("at https://ide.example/J%C3%BCrgen/app.js:1:1 (J&uuml;rgen, J\\u00fcrgen)"),
    ).toBe("at https://ide.example/Person1/app.js:1:1 (Person1, Person1)");
    expect(pseudonymizer.redactPath("J%C3%BCrgen_Loesung.java")).toBe("Person1_Loesung.java");
    // macOS stores the umlaut as two characters.
    expect(
      redactAll([
        { path: "main.py", content: "import müller" },
        { path: "mu\u0308ller.py", content: "# müller" },
      ]).map((file) => [file.path, file.content]),
    ).toEqual([
      ["main.py", "import nachname2"],
      ["nachname2.py", "# nachname2"],
    ]);
  });

  it("knows account names in every spelling", () => {
    for (const username of ["j.mueller", "j.müller"]) {
      const people = [person(1, "Jürgen", "Müller", { username })];
      expect(
        redactAll([{ path: "a.py", content: "# j.müller, j.muller, j.mueller, j.mu\u0308ller" }], 1, people)[0]!
          .content,
      ).toBe("# person1, person1, person1, person1");
    }
  });

  it("keeps escape sequences in front of a capital letter", () => {
    const people = [person(1, "Tim", "A"), person(2, "Nina", "B"), person(3, "Ina", "C")];
    expect(
      redactAll([{ path: "A.java", content: '"Wert\\tIm Mittel\\nIna"' }], 1, people)[0]!.content,
    ).toBe('"Wert\\tIm Mittel\\nPerson2"');
  });

  it("recognises authors behind a title and behind quotes", () => {
    for (const [before, after] of [
      ["// Autor: Frau Zoe Fremd", "// Autor: Frau Person2"],
      ["// Erstellt von Herrn Dr. Kim Quast", "// Erstellt von Herrn Dr. Person2"],
      ["// Gruppe: Team Lea Muster", "// Gruppe: Team Person2"],
      ['// Datei "a.java", Autor: "Zoe Fremd"', '// Datei "a.java", Autor: "Person2"'],
      ['// Don\'t touch! Autor: "Zoe Fremd"', '// Don\'t touch! Autor: "Person2"'],
    ] as const) {
      expect(redact("A.java", before)).toBe(after);
    }
  });

  it("tells people with the same first name or surname apart by the initial", () => {
    const people = [
      person(1, "Anna", "Albers"),
      person(2, "Anna", "Müller"),
      person(3, "Ben", "Müller"),
      person(4, "Max", "Albers"),
    ];
    const show = (path: string, content: string) => redactAll([{ path, content }], 1, people)[0]!;
    expect(show("Anna_M.java", "").path).toBe("Person2.java");
    expect(show("a.txt", "Anna M., Anna A., B. Müller, Müller, B., M. Albers").content).toBe(
      "Person2., Person1., Nachname3, Nachname3., Nachname4",
    );
    expect(show("A.java", "// Autor: Anna M.").content).toBe("// Autor: Person2.");
  });

  it("finds addresses whose umlauts are stored as two characters", () => {
    const people = [person(1, "Jürgen", "Müller", { email: "jürgen@müller.example" })];
    expect(
      redactAll(
        [
          {
            path: "a.txt",
            content: "jürgen@müller.example zoe@müller.example zoe@schule.münchen.example".normalize("NFD"),
          },
        ],
        1,
        people,
      )[0]!.content,
    ).toBe("person1@example.invalid person2@example.invalid person3@example.invalid");
  });

  it("finds surnames in the folders of Windows paths", () => {
    for (const [content, shown] of [
      ['r"C:\\Users\\müller\\Desktop\\aufgabe.py"', 'r"C:\\Users\\nachname2\\Desktop\\aufgabe.py"'],
      ['"C:\\\\mueller\\\\loesung.java"', '"C:\\\\nachname2\\\\loesung.java"'],
    ] as const) {
      expect(redact("a.py", content)).toBe(shown);
    }
  });

  it("knows first names and surnames of several words written together", () => {
    const [file] = redactAll([{ path: "annalena.py", content: "# Annalena annalena annaberg annalenaberg" }], 5);
    expect([file!.path, file!.content]).toEqual(["person1.py", "# Person1 person1 person1 person1"]);
    expect(redact("a.html", "<p>Max&NBSP;Bauer</p>")).toBe("<p>Person2&NBSP;Nachname2</p>");
  });

  it("recognises labels inside of long comments", () => {
    for (const [path, open, close] of [
      ["A.java", "/*", "*/"],
      ["a.py", '"""', '"""'],
      ["a.html", "<!--", "-->"],
    ] as const) {
      expect(
        redact(
          path,
          `${open}\nAufgabe 1\nGruppe: Zoe Fremd, Kim\nVon: Lea Muster\nAutor: Ada M.\nautor: Tim Quast\n${close}\nautor: str\nname: Hund`,
        ),
      ).toBe(
        `${open}\nAufgabe 1\nGruppe: Person2, Person3\nVon: Person4\nAutor: Person5.\nautor: Person6\n${close}\nautor: str\nname: Hund`,
      );
    }
  });

  it("recognises authors in the texts of a program", () => {
    for (const [content, shown] of [
      ['print("Autor: Zoe")', 'print("Autor: Person2")'],
      ['print(\'He said "Hi"\', "Autor: Zoe Fremd, Kim")', 'print(\'He said "Hi"\', "Autor: Person2, Person3")'],
      ["<p>Autor: Zoe</p>", "<p>Autor: Person2</p>"],
      ["let x = 'a'; // it's by \"me\", autor: Zoe Fremd", "let x = 'a'; // it's by \"me\", autor: Person2"],
      ['x = "a" # Autor: zoe, Partner: kim', 'x = "a" # Autor: Person2, Partner: Person3'],
      ["#Autor: Zoe\n/*Autor: Kim*/", "#Autor: Person2\n/*Autor: Person3*/"],
      ['x = "@author Zoe" and y', 'x = "@author Person2" and y'],
      ['x = "// Autor: Zoe" & y', 'x = "// Autor: Person2" & y'],
      ["SELECT 'It''s' -- Autor: zoe", "SELECT 'It''s' -- Autor: Person2"],
    ] as const) {
      expect(redact("a.py", content)).toBe(shown);
    }
  });

  it("keeps the attributes next to an author in HTML", () => {
    for (const [content, shown] of [
      ['<meta name="author" content="zoe" lang="de">', '<meta name="author" content="Person2" lang="de">'],
      ['<meta content="zoe" id="a" name="author">', '<meta content="Person2" id="a" name="author">'],
      ["<meta name=author content='zoe fremd, Kim' lang=de>", "<meta name=author content='Person2, Person3' lang=de>"],
    ] as const) {
      expect(redact("a.html", content)).toBe(shown);
      expect(redact("project.web.json", JSON.stringify([{ path: "a.html", content }]))).toBe(
        JSON.stringify([{ path: "a.html", content: shown }]),
      );
    }
  });

  it("knows people whose name is an ordinary word next to the other half of the name", () => {
    const people = [
      person(1, "Tim", "Schüler"),
      person(2, "Anna", "Gast"),
      person(3, "Lukas", "Herr"),
      person(4, "Dev", "Patel"),
      person(5, "Schüler", "1", { username: "schueler1" }),
    ];
    const [file] = redactAll(
      [
        {
          path: "Tim_Schueler.java",
          content:
            "class Tim_Schueler {} // Tim Schüler, Anna Gast, Herr, Lukas; Dev Patel\n// Autor: Anna Gast und Tim Schüler\n// Ein Schüler, Herr Gast: dev, schueler1",
        },
      ],
      1,
      people,
    );
    expect(file!.path).toBe("Person1_Nachname1.java");
    expect(file!.content).toBe(
      "class Person1_Nachname1 {} // Person1 Nachname1, Person2 Nachname2, Nachname3, Person3; Person4 Nachname4\n// Autor: Person2 Nachname2 und Person1 Nachname1\n// Ein Schüler, Herr Gast: dev, schueler1",
    );
  });

  it("never leaves the string around an author", () => {
    for (const [path, content] of [
      ["a.js", `const h = "// Autor: 'Zoe'"; const greeting = "Hallo";`],
      ["a.js", `const s = "// Autor: 'Zoe'", msg = "Hallo";`],
      ["a.js", `if ("// Autor: 'Zoe'" == Expected) {}`],
      ["A.java", `assertEquals("// Autor: 'Zoe'", expected);`],
      ["A.java", `assertEquals("@author 'Zoe'", "Hallo");`],
      ["a.js", `log("// Autor: 'Zoe' " + "Hallo", '// Autor: "Zoe"' + titel);`],
      ["a.py", `x = """Autor: 'Zoe'"""; y = 2`],
      ["a.sql", `SELECT '/* Autor: "Zoe"', titel FROM buecher;`],
    ] as const) {
      const shown = content.replaceAll("Zoe", "Person2");
      expect(redact(path, content)).toBe(shown);
      expect(redact("project.web.json", JSON.stringify([{ path, content }]))).toBe(
        JSON.stringify([{ path, content: shown }]),
      );
    }
    expect(redact("A.java", "// Autor: 'Zoe Fremd' und \"Kim\", 'Lia'")).toBe(
      "// Autor: 'Person2' und \"Person3\", 'Person4'",
    );
  });

  it("keeps the comment mark in front of an address", () => {
    const people = [
      person(1, "Anna", "A", { email: "anna@preview.local" }),
      person(2, "Anna", "B", { email: "anna.b@preview.local" }),
    ];
    for (const [content, shown] of [
      ["--anna.b@preview.local\nSELECT 1;", "--person2@example.invalid\nSELECT 1;"],
      ["<!--anna@preview.local-->", "<!--person1@example.invalid-->"],
      ["...zoe-marie@web.example", "...person2@example.invalid"],
    ] as const) {
      expect(redactAll([{ path: "a.html", content }], 1, people)[0]!.content).toBe(shown);
    }
  });

  it("knows people by a display name that contains an ordinary word", () => {
    const named = (id: number, display_name: string, first = "") =>
      person(id, first, "", { username: `lti-${id}`, display_name });
    const people = [
      named(1, "Tim Schüler"),
      named(2, "Anna Maria Gast"),
      named(3, "Lukas Herr", "Lukas"),
      named(4, "Dev Patel"),
      named(5, "Frau Klein"),
      named(6, "Zoe Quast (Lernende)"),
      named(7, "Demo Student"),
      named(8, "Dev Gast"),
    ];
    const names = ["Tim Schüler", "Anna Maria Gast", "Lukas Herr", "Dev Patel", "Tim_Schueler", "devpatel", "Zoe Quast", "Dev Gast"];
    for (const name of names) {
      expect(redactAll([{ path: "a.txt", content: name }], 1, people)[0]!.content).toMatch(
        /^(?:(?:person|nachname)\d[ _]?)+$/i,
      );
    }
    const words = "Ein Schüler, ein Gast, der Herr und die Lernende; dev, klein, Demo; Student, demo, Frau";
    expect(redactAll([{ path: "a.txt", content: words }], 1, people)[0]!.content).toBe(words);
  });

  it("tells first name and surname apart in a display name with an ordinary word", () => {
    const shown = (display_name: string, content: string) =>
      redactAll([{ path: "a.txt", content }], 1, [
        person(1, "", "", { username: "lti-1", display_name }),
      ])[0]!.content;
    for (const display_name of ["Dev Klein", "Lehrkraft Klein", "Schüler Klein"]) {
      // A surname is often a noun, so an identifier never means the person.
      const code = "boolean istKlein = klein < 5; class FeldKlein {} def ist_klein(wert): pass";
      expect(shown(display_name, code)).toBe(code);
      expect(shown(display_name, `${display_name}, Klein`)).toBe("Person1 Nachname1, Nachname1");
    }
    expect(shown("Dev Klein", "D. Klein")).toBe("Nachname1");
    // "Test S." is no reason to rename every `tests`.
    for (const display_name of ["Test S.", "User S."]) {
      const code = "List<Test> tests = runTests(); SELECT * FROM users";
      expect(shown(display_name, code)).toBe(code);
    }
    expect(
      redactAll([{ path: "a.txt", content: "Frau Informatik" }], 1, [person(1, "Frau", "Informatik")])[0]!
        .content,
    ).toBe("Person1 Nachname1");
    expect(shown("Anna Maria Gast", "Anna Maria Gast, maria, istMaria, ein Gast")).toBe(
      "Person1 Person1 Nachname1, person1, istPerson1, ein Gast",
    );
  });

  it("finds surnames with an apostrophe", () => {
    const people = [person(1, "Dev", "O'Neil"), person(2, "Lia", "D’Angelo")];
    expect(
      redactAll(
        [{ path: "a.txt", content: "Dev O'Neil, dev o'neil, Lia D'Angelo, lia d’angelo, d = o" }],
        1,
        people,
      )[0]!.content,
    ).toBe("Person1'Nachname1, person1 o'nachname1, Person2'Nachname2, person2 d’nachname2, d = o");
  });

  it("takes the letter of an escape sequence for a name only in a path", () => {
    const people = [person(1, "Tim", "Albers"), person(2, "Nina", "Kern", { username: "nina.kern" })];
    for (const [content, shown] of [
      ['"Hallo\\nina.kern"', '"Hallo\\nina.kern"'],
      ['"Hallo\\nnina.kern"', '"Hallo\\nperson2"'],
      ['r"C:\\nina.kern\\a.py"', 'r"C:\\person2\\a.py"'],
      ['"Wert:\\tim Bereich"', '"Wert:\\tim Bereich"'],
      ['"Warte...\\tim Bereich"', '"Warte...\\tim Bereich"'],
      ['r"..\\tim\\a.py"', 'r"..\\person1\\a.py"'],
      ['"Hallo\\ntim@web.example"', '"Hallo\\nperson1@example.invalid"'],
      ['r"C:\\Users\\tim@web.example\\a.py"', 'r"C:\\Users\\person1@example.invalid\\a.py"'],
      ['r"\\\\server\\home\\nina.kern@web.example\\a.py"', 'r"\\\\server\\home\\person2@example.invalid\\a.py"'],
      ['"Zeile 1\\nWert:\\tim Bereich \\ttim"', '"Zeile 1\\nWert:\\tim Bereich \\tperson1"'],
      ['r"C:\\Meine Dateien\\tim\\nina.txt"', 'r"C:\\Meine Dateien\\person1\\person2.txt"'],
      ['"daten\\\\tim\\\\nina"', '"daten\\\\person1\\\\person2"'],
      ["\\\\schule-fs01\\home\\nina.kern\\abgabe.txt", "\\\\schule-fs01\\home\\person2\\abgabe.txt"],
      ['r"\\\\server\\share\\nina.kern\\a.py"', 'r"\\\\server\\share\\person2\\a.py"'],
      ['r"\\\\server\\Klasse 8\\tim\\a.py"', 'r"\\\\server\\Klasse 8\\person1\\a.py"'],
      ['r"\\Users\\nina.kern\\Desktop\\a.py"', 'r"\\Users\\person2\\Desktop\\a.py"'],
      ['r"\\Benutzer\\tim\\a.py"', 'r"\\Benutzer\\person1\\a.py"'],
    ] as const) {
      expect(redactAll([{ path: "a.py", content }], 1, people)[0]!.content).toBe(shown);
    }
  });

  it("finds authors in a docstring below a comment that mentions docstrings", () => {
    expect(
      redact("a.py", '# Hinweis: """ hier\n"""\nVon: Lea Muster\nAutor: Zoe Fremd\n"""\ndef f(autor: str):'),
    ).toBe('# Hinweis: """ hier\n"""\nVon: Person2\nAutor: Person3\n"""\ndef f(autor: str):');
  });

  it("finds names of two parts behind an escape sequence", () => {
    const people = [person(1, "Anna", "Schmidt"), person(2, "Ben", "Bauer"), person(3, "Nina", "Kern")];
    for (const [content, shown] of [
      ['"\\nannaSchmidt"', '"\\nPerson1"'],
      ['"\\nannaBen \\tbenBauer"', '"\\nperson1Person2 \\tPerson2"'],
      ["C:\\ninaKern\\ninaTest", "C:\\Person2\\person2Test"],
    ] as const) {
      expect(redactAll([{ path: "A.java", content }], 1, people)[0]!.content).toBe(shown);
    }
  });

  it("finds surnames in the folder of an account, however long the path is", () => {
    for (const [content, shown] of [
      ['r"C:\\Users\\mueller\\Meine Dateien\\aufgabe.py"', 'r"C:\\Users\\nachname2\\Meine Dateien\\aufgabe.py"'],
      ['"/home/mueller/a/b/c/d/e/f/g/main.py"', '"/home/nachname2/a/b/c/d/e/f/g/main.py"'],
      ['"C:\\\\Benutzer\\\\müller\\\\projekt"', '"C:\\\\Benutzer\\\\nachname2\\\\projekt"'],
    ] as const) {
      expect(redact("a.py", content)).toBe(shown);
    }
  });

  it("does not take the particle of a surname for a name", () => {
    const people = [person(1, "Anna", "Albers"), person(2, "Lara", "zur Heide")];
    expect(
      redactAll([{ path: "A.java", content: "// Zur Aufgabe von Lara zur Heide\nclass Zur {}" }], 1, people)[0]!.content,
    ).toBe("// Zur Aufgabe von Person2 nachname2 Nachname2\nclass Zur {}");
  });

  it("does not take code for the name of an author", () => {
    for (const [path, code] of [
      ["a.py", "def f(autor: str, partner: Person = None):\n    autor: Autor"],
      ["a.js", 'const buch = {\n  autor: buch.autor,\n  name: Hund,\n  "partner": player\n};'],
      ["A.java", 'System.out.println("Autor: " + buch.autor);'],
      ["a.js", "zeige(`Autor: ${buch.autor}`);"],
      ["a.sql", "SELECT * FROM t ORDER\nBY Titel, Jahr"],
      // What looks like the beginning of a comment, but is none.
      ["a.sql", "-- /*\nSELECT * FROM t ORDER\nBY Titel DESC"],
      [
        "a.html",
        '<input accept="image/*">\n<script>\nconst buch = {\n  autor: buch.autor,\n  name: Hund,\n};\nlog("Autor: " + buch.titel);\n</script>',
      ],
      ["a.js", 'const s = "/* Autor: " + buch.titel;'],
      ["A.java", '/* Hinweis */ System.out.println("Autor: " + titel);'],
      ["A.java", 'int n = x--; System.out.println("Autor: " + titel);'],
      ["a.html", '<!-- Kopf --><script>alert("Autor: " + titel);</script>'],
      ["a.js", "const o = { /* kommentar */ autor: buch.autor, name: Hund };"],
      ["a.js", 'this.#n++; log("Autor: " + titel);'],
      ["a.js", 'class A {\n  #n = "Autor: " + titel;\n  #partner: Spieler;\n}'],
      ["a.css", 'p { color: #111; content: "Autor: " attr(title); }'],
      ["a.js", 'log("// Autor: " + titel, \'Autor: \' + Buch, "Autor:", "Titel");'],
      // Operators and names that look like comments or elements.
      ["a.py", 'def f(a=10//2, autor: str = "x", partner: Buch = None): return autor'],
      ["a.css", ".card { --autor: var(--fg); --partner: blue; }"],
      ["A.java", "for (int i = n; --i >= 0;) x = c ? autor : wert;"],
      ["a.py", "def f(\n  *args, autor: str\n): pass\ndef g(\n  *partner: Buch\n): pass"],
      ["a.ts", "class C {\n  *m(autor: Buch) {}\n  #autor: Buch;\n}"],
      ["A.java", "return a <b && c>d ? autor : Buch;"],
      ["a.py", "if a <b and c>0: autor: Buch = None"],
      ["a.js", 'const r = /"/; const o = { autor: Buch };'],
      ["a.js", 'const url = "ftp://autor:Geheim@host";'],
      // Types, values and jump labels.
      ["a.ts", "const f = (a: Map<string, Tier>, partner: Buch, b: List<string>, autor: Buch) => 1;"],
      ["a.js", 'const x = {\n  name: "Rote Kugel",\n  von: "Halle Nord",\n};'],
      ["a.py", "def add(autor: AutorInfo = None, partner: Spieler = None): pass"],
      ["a.py", "def f(autor: Optional[Buch] = None): pass"],
      ["a.py", 'class Buch:\n    Autor: str = ""\n    Name: Titel\n    Partner: Breite-Hoehe'],
      ["a.js", "const x = { autor: Foo(Bar), partner: Buch.Default, Autor: buch.autor };"],
      ["a.js", "const x = {\n  Name: Tier.Standard,\n  Autor: Titel,\n};"],
      ["A.java", "switch (s) {\n  case Autor: return zeile;\n  case Partner: Buch Neu = finde();\n}"],
      ["a.js", 'const buch = { farbe: "#fff", autor: value };\nconst t = {\n  Von: Tag.Montag };'],
      ["a.py", 'files = glob("data/*")\ndef zeige(autor: str, name: Buch):\n    x = """Autor: """ + Buch'],
    ] as const) {
      expect(redact(path, code)).toBe(code);
    }
  });

  it("leaves names of the assignment alone, but not the people in the same words", () => {
    const files = redactAll([
      { path: "Bauer.java", content: "class Bauer { }", keepPath: true },
      { path: "Main.java", content: "new Bauer(); // Max Bauer, @author Bauer" },
    ]);
    expect(files.map((file) => file.content)).toEqual([
      "class Bauer { }",
      "new Bauer(); // Person2 Nachname2, @author Person2",
    ]);
  });

  it("finds the stored form of an id", () => {
    const content = '{"states":[{"id":"Ben","label":"\\"Anna\\""},{"id":"q1"}]}';
    const [file] = redactAll([{ path: "a.json", content }]);
    expect(file!.content).toBe('{"states":[{"id":"Person2","label":"\\"Person1\\""},{"id":"q1"}]}');
    const titled = '{"meta":{"title":"Anna A"},"states":[{"id":"Anna"},{"id":"Juergen"}],"to":"Jürgen"}';
    const [other] = redactAll([{ path: "a.json", content: titled }]);
    expect(["Person1", "Person2"].map((id) => other!.toOriginalId(id))).toEqual(["Anna", "Juergen"]);
    expect(["Person2", "q1", '"Person1"', "fehlt"].map((id) => file!.toOriginalId(id))).toEqual([
      "Ben",
      "q1",
      '"Anna"',
      "fehlt",
    ]);
  });

  it("does not leave a name behind, whatever stands around it", () => {
    const people = [
      person(1, "Zeynep", "Yıldırım", { username: "zeynep.yildirim" }),
      person(2, "Jürgen", "Mühlbauer", { username: "jmuehlbauer" }),
      person(3, "Tim", "Peters", { username: "s123456", email: "tim@web.example" }),
    ];
    const written = [
      "Zeynep", "zeynep", "ZEYNEP", "Yıldırım", "Yildirim", "zeynep.yildirim", "Jürgen", "juergen",
      "Mühlbauer", "MUEHLBAUER", "jmuehlbauer", "Tim", "tim", "Peters", "s123456", "tim@web.example",
      "TimPeters", "peterstim", "Tim Peters", "tim peters", "P. Tim", "Zeyneps",
    ];
    const around: readonly (readonly [string, string])[] = [
      ["// ", ""], ["/* ", " */"], ['"', '"'], ["'", "'"], ["`${`", "`}`"], ['"""a\\"""" + "', '"'],
      ['"Hallo\\n', '"'], ['s = """Hallo\\n', '\\t"""'], ['r = /"/; a = "', '";'], ['"x \\\n', '"'],
      ["zoe@familie.example_", ".java"], ["zoe@familie.example ", ".txt"], ["Loesung_", ".java"],
      ["<b>", "</b>"], ["<!-- ", ""], ["(", ")"], ["{", "}"], ["$", ";"], ["_", "_"], ["x = ", " + 1"],
      ["", "2 = 3"], ["bilder/", "/a.png"], ["C:\\Users\\", "\\a"], ["@", ""], ["#", " {}"], ["[REDACTED_USER]", ""],
    ];
    const paths = ["A.java", "a.py", "a.js", "a.sql", "a.css", "a.html", "a.txt", "a.json", "a.blocks.json"];
    const leak = /zeynep|y[ıi]ld[ıi]r[ıi]m|j[üu]e?rgen|m[üu]e?hlbauer|tim|peters|123456|web\.example/iu;
    for (const path of paths) {
      for (const [before, after] of around) {
        // "s1234562" is another account than "s123456", and so is "tim@web.example2".
        for (const name of written.filter((own) => !(/^\d/.test(after) && /\d|@/.test(own)))) {
          if (path.endsWith(".json") && before.endsWith("\\") && /^[bfnrt]/.test(name)) {
            continue; // In JSON "\tim" is a tab and "im".
          }
          const content = `a\n${before}${name}${after}\nb`;
          const shown = redactAll([{ path, content }], 1, people)[0]!.content;
          expect(shown, `${path}: ${content}`).not.toMatch(leak);
          expect(shown.split("\n"), content).toHaveLength(content.split("\n").length);
        }
      }
    }
    // The same in a web project, whatever the order of the keys.
    for (const name of written) {
      for (const file of [
        { path: `${name}/index.html`, content: `<img src="${name}.png">` },
        { content: `// @author Zoe Fremd\nlet x = "${name}";`, path: `Loesung_${name}.js` },
      ]) {
        const content = JSON.stringify({ entryHtml: `${name}/index.html`, files: [file] }, null, 2);
        const shown = redactAll([{ path: "project.web.json", content }], 1, people)[0]!.content;
        expect(shown).not.toMatch(leak);
        expect(shown).not.toContain("Zoe");
        const project = JSON.parse(shown) as { entryHtml: string; files: [{ path: string }] };
        if (file.path.endsWith("index.html")) {
          expect(project.files[0].path).toBe(project.entryHtml);
        }
      }
    }
  });

  it("stays fast on hostile input", () => {
    const people = Array.from({ length: 200 }, (_, index) =>
      person(index + 1, `Vor${"abcdefghij"[index % 10]}${"klmnopqrst"[index % 7]}`, `Nach${index}`),
    );
    people.push(person(201, "Ben", "B."));
    const size = 400_000;
    for (const [path, unit, start = ""] of [
      ["a.html", '"",', "<script>"],
      ["a.html", "/**/", "<style>"],
      ["a.txt", "Ben "],
      ["a.html", "<meta name=author "],
      ["A.java", "Aa", "import java."],
      ["a.py", "import "],
      ["a.txt", "Vorak a a "],
      ["a.html", "<script"],
      ["a.html", "<!--"],
      ["A.java", "@author Zoe Fremd,\n"],
      ["A.java", '"\\'],
      ["A.java", "/*"],
      ["a.txt", " "],
      ["a.txt", "a@a."],
      ["a.txt", "autor:   \n"],
      ["a.py", "Autor: "],
      ["a.txt", "a."],
      ["a.txt", "Vorak von von von "],
      ["a.txt", "Vorak "],
      ["a.json", '"Vorak",', "["],
      ["a.json", '"\\\\'],
      ["a.json", '{"path":"a.js","content":"\\"Vorak\\";//"},'],
      ["a.json", '\\"path\\":\\"b.json\\",\\"content\\":\\"', '{"path":"a.json","content":"'],
      ["a.js", '"\\nVorak.a.a.js",'],
    ] as const satisfies readonly (readonly [string, string, string?])[]) {
      const content = start + unit.repeat(size / unit.length);
      // Files that get another name are searched for in the content.
      const named = Array.from({ length: 31 }, (_, index) => ({
        path: `${"Vorak a a ".repeat(10)}${index}.html`,
        content: "",
      }));
      const startedAt = performance.now();
      redactAll([{ path, content }, ...named], 1, people);
      expect(performance.now() - startedAt, `${path} ${unit}`).toBeLessThan(5_000);
    }
  }, 60_000);
});

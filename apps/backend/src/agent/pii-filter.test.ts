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

describe("pseudonymising submissions", () => {
  it("replaces names, account names and addresses of the course", () => {
    expect(
      redact("A.java", "/** @author Anna A. (anna@preview.local), Partner: Ben B. */"),
    ).toBe("/** @author Person 1. (person1@example.invalid), Partner: Person 2. */");
    expect(redact("A.java", "// Anna und Ben B., Max Bauer")).toBe(
      "// Person 1 und Person 2., Person 3",
    );
    expect(redact("a.py", "# von max.bauer, BAUER, Max und maxbauer@web.example")).toBe(
      "# von Person 3, Person 3 und person2@example.invalid",
    );
    expect(redact("A.java", "// Zeynep hat geholfen")).toBe("// Person 2 hat geholfen");
  });

  it("knows other spellings, initials and the genitive", () => {
    for (const spelling of ["Jürgen Müller", "Juergen Mueller", "Müller, Jürgen", "Jurgen", "JÜRGEN", "Jürgen M", "Ju\u0308rgen"]) {
      expect(redact("A.java", `// ${spelling}!`, 4)).toBe("// Person 1!");
    }
    expect(redact("A.java", "// Annas Idee, Bens Klasse")).toBe(
      "// Person 1s Idee, Person 2s Klasse",
    );
    expect(redact("A.java", "// Anna-Lena von Berg und Lena", 5)).toBe(
      "// Person 1 und Person 1",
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
        ).toBe("// Person 1!");
      }
    }
    expect(show("Isil_Yilmaz.java", "class Isil_Yilmaz{}\n// Lukasz Walesa, Soren Dordevic")).toMatchObject({
      path: "Person1.java",
      content: "class Person1{}\n// Person 2, Person 3",
      redacted: true,
    });
    for (const path of ["isilyilmaz.py", "IŞIL_YILMAZ.py", "YilmazIsil.py", "isil-yilmaz.py"]) {
      expect(show(path, "").path).toBe("Person1.py");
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
      path: "Person1.py",
      content: "# Person 1 Person 1 Person 1, also",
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

  it("leaves code and everyday words alone", () => {
    const code = [
      "int max = Math.max(a, b); // sucht max, der Bauernhof ist lang",
      "Anna anna = new Anna(); char c = '\"'; int ben = 3;",
      'String s = "max: " + max; // Annahme',
    ].join("\n");
    expect(redact("A.java", code)).toBe(code);
    expect(redact("A.java", 'print("Max Bauer"); // Bauer')).toBe(
      'print("Person 2"); // Person 2',
    );
  });

  it.each([
    ["a.py", "x = 'Ben' # Ben\n\"\"\"Ben\nBen\"\"\"\nBen = 1", "x = 'Person 2' # Person 2\n\"\"\"Person 2\nPerson 2\"\"\"\nBen = 1"],
    ["a.sql", "-- Ben\nSELECT ben FROM t WHERE n = 'Ben' /* Ben */", "-- Person 2\nSELECT ben FROM t WHERE n = 'Person 2' /* Person 2 */"],
    ["a.css", "/* Ben */ .Ben { content: 'Ben' }", "/* Person 2 */ .Ben { content: 'Person 2' }"],
    ["a.js", "let Ben = `Hallo\nBen`; // Ben", "let Ben = `Hallo\nPerson 2`; // Person 2"],
    [
      "a.html",
      "<!-- Ben --><h1>Ben</h1><script>let Ben = Math.max(1); // Ben</script><p>Ben",
      "<!-- Person 2 --><h1>Person 2</h1><script>let Ben = Math.max(1); // Person 2</script><p>Person 2",
    ],
    ["a.txt", "Ben war hier", "Person 2 war hier"],
    ["A.java", 'print("Autor:\\nBen"); """\nBen\n"""', 'print("Autor:\\nPerson 2"); """\nPerson 2\n"""'],
    ["A.java", 'print("offen\nBen b; // Ben', 'print("offen\nBen b; // Person 2'],
    ["d.json", '{"id":"Ben","text":"Ben sagt \\"ja\\""}', '{"id":"Ben","text":"Person 2 sagt \\"ja\\""}'],
  ])("tells comments and strings from code in %s", (path, before, after) => {
    expect(redact(path, before)).toBe(after);
  });

  it("replaces unknown names behind an author label", () => {
    expect(redact("A.java", "/**\n * @author Zoe Fremd, Klasse 10b\n * @version 1\n */")).toBe(
      "/**\n * @author Person 2, Klasse 10b\n * @version 1\n */",
    );
    expect(redact("A.java", "// Name: Zoe Fremd und Ben")).toBe("// Name: Person 3 und Person 2");
    expect(redact("a.py", "# autor: zoe\n# Partnerin: Lia-Marie K.\n# Erstellt von Kim am 3.4.")).toBe(
      "# autor: Person 2\n# Partnerin: Person 3.\n# Erstellt von Person 4 am 3.4.",
    );
    for (const [before, after] of [
      ["// Schüler: Zoe Quast", "// Schüler: Person 2"],
      ["// Schuelerin: Zoe", "// Schuelerin: Person 2"],
      ["// Vorname: Zoe, Nachname: Quast", "// Vorname: Person 2, Nachname: Person 3"],
      ["// Von: Zoe Quast", "// Von: Person 2"],
      ["// Gruppe: Zoe Quast, Ben und Tim", "// Gruppe: Person 3, Person 2 und Person 4"],
      ["// by Zoe Quast", "// by Person 2"],
    ] as const) {
      expect(redact("A.java", before)).toBe(after);
    }
    expect(redact("a.html", '<meta name="author" content="Zoe Quast"><p>Zoe')).toBe(
      '<meta name="author" content="Person 2"><p>Zoe',
    );
    expect(redact("a.html", "<meta content='Zoe Quast' name='author'>")).toBe(
      "<meta content='Person 2' name='author'>",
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
      content: "new Person1_Loesung_mit_Person2(); new Anna();",
      redacted: true,
    });
    const paths = ["AnnaLoesung.java", "loesungAnna2.py", "ben/Anna.txt", "ben/anna.txt", "Hannah.java"];
    expect(redactAll(paths.map((path) => ({ path, content: "" }))).map((file) => file.path)).toEqual([
      "Person1Loesung.java",
      "loesungPerson1_2.py",
      "Person2/Person1.txt",
      "Person2/Person1_2.txt",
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
    expect(redactAll([{ path: "a.py", content: "# Max" }], 1, people)[0]!.content).toBe("# Person 1");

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
    expect(contents("class List { }")).toEqual([
      "class Person1 { }",
      library,
      "class Main { Person1 namen; }",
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
      ["Person2.py", "def f(): pass"],
      ["main.py", "from Person2 import f\nimport os, Person2 as b\nPerson2.f()"],
      ["Person1/Main.java", "package Person1;"],
      ["Start.java", "import Person1.Main;"],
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
      ["Person2-seite.html", ""],
      ["bilder/Person2 Bild.svg", ""],
      ["stil.css", "a { background: url(bilder/Person2%20Bild.svg) } .Ben { }"],
      [
        "index.html",
        '<a href="Person2-seite.html">Person 2</a><img src="./bilder/Person2%20Bild.svg"><!-- Person2 Bild.svg, alte-Person2-seite.html -->',
      ],
      ["a.js", 'open("Person2-seite.html"); ben.html'],
    ]);
  });

  it("leaves hashes and colours alone", () => {
    const people = [person(1, "Ada", "Quer"), person(2, "Tim", "Roth")];
    const show = (content: string) =>
      redactAll([{ path: "a.txt", content }], 1, people)[0]!.content;
    for (const id of ["7f1ada20c9", "ada20c9f", "#ada5b0", "#5ADA", "Qx7Tim3k"]) {
      expect(show(id)).toBe(id);
    }
    expect(show("Ada2 ada2008 2Tim Ada20c")).toBe("Person 1_2 Person 1_2008 2Person 2 Ada20c");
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
    expect(redact("A.java", "// Ben", 2)).toBe("// Person 1");
    expect(redact("A.java", "// Ben", 1)).toBe("// Person 2");
    expect(redact("A.java", "// Ben", 3)).toBe("// Person 2");
  });

  it("keeps lines and maps columns back to the stored text", () => {
    const content = "// Ben\r\nx = \"Anna A\" + \"Ben B\" + y;\r\n\r\n// Ende";
    const file = redactAll([{ path: "A.java", content }])[0]!;
    const shown = file.content.split("\n");
    const stored = content.split("\n");
    expect(shown).toHaveLength(stored.length);
    expect(shown[1]).toBe('x = "Person 1" + "Person 2" + y;\r');

    const column = (line: string, needle: string) => line.indexOf(needle) + 1;
    expect(file.toOriginalColumn(2, 1, "start")).toBe(1);
    expect(file.toOriginalColumn(2, column(shown[1]!, "y;"), "start")).toBe(
      column(stored[1]!, "y;"),
    );
    // Inside a placeholder: the whole name.
    const inside = column(shown[1]!, "son 2");
    expect(file.toOriginalColumn(2, inside, "start")).toBe(column(stored[1]!, "Ben B"));
    expect(file.toOriginalColumn(2, inside, "end")).toBe(column(stored[1]!, "Ben B") + 5);
    // The end column is exclusive: a range up to a placeholder does not contain it.
    const ofPlaceholder = column(shown[1]!, "Person 2");
    expect(file.toOriginalColumn(2, ofPlaceholder, "end")).toBe(column(stored[1]!, "Ben B"));
    expect(file.toOriginalColumn(2, ofPlaceholder + "Person 2".length, "end")).toBe(
      column(stored[1]!, "Ben B") + 5,
    );
    expect(file.toOriginalColumn(4, 4, "start")).toBe(4);
    expect(file.toOriginalColumn(99, 7, "start")).toBe(7);
  });

  it("gives every file its own name, whatever the names look like", () => {
    for (const [paths, expected] of [
      [["Person1/...", "Anna/..."], ["Person1/...", "Person1/_2..."]],
      [["Person1/", "Anna/"], ["Person1/", "Person1/_2"]],
      [["Person1/.env", "Anna/.env"], ["Person1/.env", "Person1/_2.env"]],
      [["Person1", "Anna", "anna"], ["Person1", "Person1_2", "Person1_3"]],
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
      ["Person1/Main_2.java", "class Main { } // Main.java, Person1/Main_2.java"],
      ["Main.java", start],
    ]);
  });

  it("finds names inside the names of files that are not part of the submission", () => {
    expect(redact("A.java", "// siehe LoesungBen.java und Annahme.java, src/annaTest.py")).toBe(
      "// siehe LoesungPerson2.java und Annahme.java, src/Person1Test.py",
    );
    expect(
      redact("A.java", "// LoesungBen.JAVA, LoesungBen.blocks.json, BenProjekt.web.json, xBen.test.js"),
    ).toBe(
      "// LoesungPerson2.JAVA, LoesungPerson2.blocks.json, Person2Projekt.web.json, xPerson2.test.js",
    );
    expect(redact("A.java", 'lies("LoesungBen.java"); LoesungBen.java')).toBe(
      'lies("LoesungPerson2.java"); LoesungBen.java',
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
    ).toEqual(["Person1.py", "Person2_abgabe.html", "web/Person1.css", "lang.py", "max_i.py"]);
    expect(
      redactAll([{ path: "a.py", content: "# schmidt, siehe schmidt.py" }], 1, people)[0]!.content,
    ).toBe("# schmidt, siehe Person2.py");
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
      expect(shown.match(/Person \d/g), path).toHaveLength(5);
    }
    expect(show("a.py", 'print("a\\tim Kurs", fr"x")')).toBe('print("a\\tim Kurs", fr"x")');
    // The sequence between two names stays.
    expect(show("A.java", 'a = "Anna\\nBauer"; b = "Anna\\"Bauer"; c = "Anna Bauer";')).toBe(
      'a = "Person 1\\nPerson 1"; b = "Person 1\\"Person 1"; c = "Person 1";',
    );
    expect(show("a.js", 's = "<meta name=\\"author\\" content=\\"Zoe Quast\\">"')).toBe(
      's = "<meta name=\\"author\\" content=\\"Person 2\\">"',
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
        '<meta name="author" content="Person 2">\n<!-- @author Person 3 -->\n<img src="Person4.svg">',
      ),
      inner(
        "app.js",
        '// @author Person 5\nlet Ben = 1; alert("Hallo\\nPerson 1"); log("Partner:\\tPerson 4");',
      ),
      inner("style.css", ".Ben { background: url(Person4.svg) } /* C:\\Person 4 */"),
      inner("Person4.svg", "<svg></svg>"),
    ]);
    // Columns still lead back to the stored text.
    const line = file!.content.split("\n").findIndex((text) => text.includes("Hallo"));
    const shown = file!.content.split("\n")[line]!;
    const stored = before.split("\n")[line]!;
    expect(file!.toOriginalColumn(line + 1, shown.indexOf("log(") + 1, "start")).toBe(
      stored.indexOf("log(") + 1,
    );
    expect(redact("d.json", '{"text":"J\\u00fcrgen sagt \\"ja\\""}')).toBe(
      '{"text":"Person 2 sagt \\"ja\\""}',
    );
  });

  it("replaces a whole name even if a class is called like its first part", () => {
    const people = [person(1, "Anna", "Li"), person(2, "Ben", "B.")];
    const show = (path: string, content: string) =>
      redactAll([{ path, content }], 1, people)[0]!.content;
    expect(show("Anna.java", "class Anna {} // Anna Li, Li Anna, Anna")).toBe(
      "class Person1 {} // Person 1, Person 1, Person1",
    );
    expect(show("Ben.java", "class Ben {} // Ben B")).toBe("class Person2 {} // Person 2");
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
      "Person1.py",
      "# Person 1; Person 1; Person 1",
    ]);
    expect(show("benschmidt.py", "# Ben Schmidt, Ben, Ben S")).toEqual([
      "Person2.py",
      "# Person 2, Person 2, Person 2",
    ]);
  });

  it("prefers the author where a first name is also a surname", () => {
    const people = [person(1, "Anna", "Martin"), person(2, "Martin", "Bauer")];
    expect(
      redactAll([{ path: "a.txt", content: "Martin Bauer, Martin, martin" }], 2, people)[0]!
        .content,
    ).toBe("Person 1, Person 1, Person 1");
  });

  it("does not take an initial in an account name for a word", () => {
    const people = [
      person(1, "Anna", "A.", { username: "anna.a" }),
      person(2, "Max", "I.", { username: "max.i", email: "max.i@schule.example" }),
    ];
    const show = (content: string) =>
      redactAll([{ path: "A.java", content }], 1, people)[0]!.content;
    expect(show("// Anna as parameter, max i ist 5, Max is cool")).toBe(
      "// Person 1 as parameter, max i ist 5, Person 2 is cool",
    );
    expect(show("// anna.a, max.i, max_i, Max I., Anna A")).toBe(
      "// Person 1, Person 2, Person 2, Person 2., Person 1",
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
    ).toBe('import Person2\nopen("Person2.py")');
    expect(redact("A.java", "// Max bauer@schule.example")).toBe(
      "// Person 3 person2@example.invalid",
    );
    expect(redact("A.java", "// @author Max bauer@schule.example, Zoe Fremd")).toBe(
      "// @author Person 3 person2@example.invalid, Person 4",
    );
    expect(redactAll([{ path: "Max.txt", content: "Bauer Max.txt" }])[0]!.content).toBe(
      "Person 2 Person2.txt",
    );
    expect(redact("A.java", '"\\nanna@preview.local"')).toBe('"\\nperson1@example.invalid"');
  });

  it("names classes in reports the way the files do", () => {
    const pseudonymizer = new SubmissionPseudonymizer(new NameIndex(PEOPLE), 1);
    pseudonymizer.redactFiles([
      { path: "AnnaLoesung.java", content: "class AnnaLoesung { MaxHeap heap; }" },
    ]);
    expect(pseudonymizer.redactReport("AnnaLoesung.test1: 'MaxHeap' fehlt")).toBe(
      "Person1Loesung.test1: 'MaxHeap' fehlt",
    );
    expect(pseudonymizer.redactText("Siehe AnnaLoesung")).toBe("Siehe Person1Loesung");
    // The file of this class has been deleted since. "max" alone may be anything.
    expect(pseudonymizer.redactReport("BenLoesung.test1: max, Anna, AnnaLoesung.java")).toBe(
      "Person2Loesung.test1: max, Person 1, Person1Loesung.java",
    );
  });

  it("hides a class in reports that the files only mention in replaced form", () => {
    const pseudonymizer = new SubmissionPseudonymizer(new NameIndex(PEOPLE), 1);
    const [main] = pseudonymizer.redactFiles([
      { path: "Main.java", content: "// vorher in AnnaLoesung.java\nclass Main {}" },
    ]);
    expect(main!.content).toContain("Person1Loesung.java");
    expect(pseudonymizer.redactReport("AnnaLoesung.test1")).toBe("Person1Loesung.test1");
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
      for (let report = 0; report < 450; report += 1) {
        const text = Array.from({ length: 330 }, (_, word) => words(report * 330 + word)).join(" ");
        pseudonymizer.redactReport(text.slice(0, 1000));
      }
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
    expect(paths.map((path) => pseudonymizer.redactReportPath(path))).toEqual(
      files.slice(0, 3).map((file) => file.path),
    );
    expect(pseudonymizer.redactReportPath("mueller/MaxHeap.java")).toBe("mueller/MaxHeap.java");
    expect(pseudonymizer.redactReportPath("mueller/Queue.java")).toBe("Person2/Queue.java");
  });

  it("knows a surname in the spelling of everybody who has it", () => {
    const people = [person(1, "Tom", "Mcdonald"), person(2, "Tim", "McDonald")];
    for (const spelling of ["Mcdonald", "McDonald", "MCDONALD"]) {
      expect(
        redactAll([{ path: "A.java", content: `// ${spelling}` }], 1, people)[0]!.content,
      ).toBe("// Person 1");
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

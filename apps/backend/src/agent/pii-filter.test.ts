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
      ["Jürgen M.", "Person1."],
      ["Müller, J.", "Nachname1."],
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
      [1, ["Işıl Yılmaz", "Isil Yilmaz", "ISIL YILMAZ", "IŞIL YILMAZ", "isil yilmaz", "Yilmaz", "YILMAZ", "IsilYilmaz", "yilmazisil"]],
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
      "int max(int a) { return a; } char c = '\"'; boolean istBauer;",
      'String s = "max: " + max; // Annahme',
    ].join("\n");
    expect(redact("A.java", code)).toBe(code);
    expect(redact("A.java", 'print("Max Bauer"); // Bauer')).toBe(
      'print("Person2 Nachname2"); // Nachname2',
    );
    // Only in lower case: what is written like a name is replaced everywhere.
    expect(redact("A.java", "int getMax() { return Integer.MAX_VALUE; } // MAX BAUER")).toBe(
      "int getPerson2() { return Integer.PERSON2_VALUE; } // PERSON2 NACHNAME2",
    );
    const people = [person(1, "Meta", "Link"), person(2, "Else", "Liste"), person(3, "Max", "Lang")];
    for (const [path, content] of [
      ["a.html", '<meta charset="utf-8"><link rel="stylesheet" href="a.css"><p lang="de">'],
      ["d.json", '{"schema":"oide.web.v1","meta":{"title":"Test"},"files":[]}'],
      ["A.java", "import java.util.List;\nif (a) { List<String> l; } else { }"],
      ["a.py", "max, lang = 1, 2"],
    ] as const) {
      expect(redactAll([{ path, content }], 1, people)[0]!.content).toBe(content);
    }
    expect(
      redactAll([{ path: "A.java", content: "// Meta, Else Liste, max lang" }], 1, people)[0]!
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

  it("replaces course members behind a label and keeps people outside the course", () => {
    const authors: readonly (readonly [path: string, content: string])[] = [
      ["A.java", "/**\n * @author Zoe Fremd, Klasse 10b\n * @version 1\n */"],
      ["A.java", "// @author Zoe"],
      ["A.java", "// @author zoe fremd, kim quast"],
      ["A.java", "// @author Zoe von Quast"],
      ["A.java", "// @author Zoe Fremd hat das geschrieben"],
      ["A.java", "// Name: Zoe Fremd und Kim"],
      ["A.java", "// Autor: \"Zoe Fremd\", 'Kim'"],
      ["A.java", "// Autor: 'Zoe Fremd' und \"Kim\", 'Lea'"],
      ["A.java", "// Autor:in: Zoe, Autor/in: Kim"],
      ["A.java", "// Autor: Frau Zoe Fremd, Erstellt von Herrn Dr. Kim Quast"],
      ["A.java", "// Schüler: Zoe Quast\n// Vorname: Zoe, Nachname: Quast\n// by Zoe Quast"],
      ["A.java", "// Gruppe: Team Lea Muster, Zoe Quast und Kim"],
      ["A.java", "/*\n * Autor: zoe\n*/"],
      ["A.java", "/*\nAufgabe 1\nGruppe: Zoe Fremd, Kim\nVon: Lea Muster\n*/\nautor: str"],
      ["A.java", `assertEquals("@author 'Zoe'", "Hallo");`],
      ["A.java", `assertEquals("// Autor: 'Zoe'", expected);`],
      ["a.py", "# autor: zoe\n# Partnerin: Lea-Kim\n# Erstellt von Kim am 3.4."],
      ["a.py", '# Hinweis: """ hier\n"""\nVon: Lea Muster\nAutor: Zoe Fremd\n"""\ndef f(autor: str):'],
      ["a.py", `x = """Autor: 'Zoe'"""; y = 2`],
      ["a.py", 'print(\'He said "Hi"\', "Autor: Zoe Fremd, Kim")'],
      ["a.py", "#Autor: Zoe\n/*Autor: Kim*/"],
      ["a.js", `const h = "// Autor: 'Zoe'"; const greeting = "Hallo";`],
      ["a.js", `log("// Autor: 'Zoe' " + "Hallo", '// Autor: "Zoe"' + titel);`],
      ["a.js", "let x = 'a'; // it's by \"me\", autor: Zoe Fremd"],
      ["a.css", "/* Schüler: Kim Quast */\nbody {}"],
      ["a.sql", `SELECT '/* Autor: "Zoe"', titel FROM buecher; -- Autor: zoe`],
      ["a.html", "<!-- Name: Lea Muster -->\n<p>Autor: Zoe</p>"],
      ["a.html", '<meta name="author" content="zoe" lang="de">'],
      ["a.html", "<meta content='Zoe Quast' id=\"a\" name='author'>"],
      ["a.txt", "Autor: Zoe Fremd\nPartner: Kim"],
    ];
    const members = [
      ...PEOPLE,
      person(7, "Zoe", "Fremd"),
      person(8, "Kim", "Quast"),
      person(9, "Lea", "Muster"),
    ];
    for (const [path, content] of authors) {
      // As a single file and inside of a web project, without line breaks and the path last.
      for (const file of [
        { path, content },
        { path: "project.web.json", content: JSON.stringify({ files: [{ content, path }] }) },
      ]) {
        expect(redactAll([file])[0]!.content).toBe(file.content);
        const numbers = new Map<string, number>();
        const shown = redactAll([file], 1, members)[0]!.content;
        expect(shown).not.toMatch(/zoe|fremd|kim|quast|lea|muster/i);
        // Nothing but the names has changed, and everybody has one number.
        const names = [
          ["zoe", "person"], ["kim", "person"], ["lea", "person"],
          ["fremd", "nachname"], ["quast", "nachname"], ["muster", "nachname"],
        ] as const;
        const pattern = new RegExp(`(?:${names.map(([name]) => name).join("|")})`, "gi");
        const placeholders = shown.match(/(?:person|nachname)\d/gi) ?? [];
        const written = file.content.match(pattern) ?? [];
        expect(placeholders).toHaveLength(written.length);
        let next = 0;
        expect(shown).toBe(file.content.replace(pattern, () => placeholders[next++]!));
        for (const [index, name] of written.entries()) {
          const [, label] = names.find(([own]) => own === name.toLowerCase())!;
          const placeholder = placeholders[index]!;
          expect(placeholder.toLowerCase().startsWith(label)).toBe(true);
          expect(/^\p{Lu}/u.test(placeholder)).toBe(/^\p{Lu}/u.test(name));
          const number = Number(placeholder.at(-1));
          expect(numbers.get(name.toLowerCase()) ?? number).toBe(number);
          numbers.set(name.toLowerCase(), number);
        }
      }
    }
    expect(redact("A.java", "// @author Anna A., Zoe Fremd (zoe@web.example), Partner: Ben")).toBe(
      "// @author Person1., Zoe Fremd (person2@example.invalid), Partner: Person3",
    );
  });

  it("renames files together with the class they declare", () => {
    const [solution, main] = redactAll([
      {
        path: "Anna_Loesung_mit_Ben.java",
        content: "class Anna_Loesung_mit_Ben { } // Anna_Loesung_mit_Ben",
      },
      { path: "src/Main.java", content: "new Anna_Loesung_mit_Ben(); new Anna();" },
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

    // A type is no exception, but it is replaced everywhere.
    expect(
      redactAll([{ path: "A.java", content: "List<String> list; // Tim List" }], 2, people)[0]!.content,
    ).toBe("Nachname1<String> list; // Person1 Nachname1");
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
    const content = "// Ben\r\nx = \"Anna A.\" + \"Ben B.\" + y;\r\n\r\n// Ende";
    const file = redactAll([{ path: "A.java", content }])[0]!;
    const shown = file.content.split("\n");
    const stored = content.split("\n");
    expect(shown).toHaveLength(stored.length);
    expect(shown[1]).toBe('x = "Person1." + "Person2." + y;\r');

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
    expect(show("a.js", 's = "<meta name=\\"author\\" content=\\"Anna Bauer\\">"')).toBe(
      's = "<meta name=\\"author\\" content=\\"Person1 Nachname1\\">"',
    );
  });

  it("reads the files inside of a web project like single files", () => {
    const inner = (path: string, content: string) => ({ path, content });
    const project = (files: readonly { path: string; content: string }[]) =>
      JSON.stringify({ schema: "oide.web.v1", files }, null, 2);
    const before = project([
      inner(
        "index.html",
        '<meta name="author" content="Zoe Quast">\n<!-- @author Ben B. -->\n<img src="ben.svg">',
      ),
      inner("app.js", '// @author Max Bauer\nlet Ben = 1; alert("Hallo\\nAnna"); log("Partner:\\tBen");'),
      inner("style.css", ".Ben { background: url(ben.svg) } /* C:\\ben */"),
      inner("ben.svg", "<svg></svg>"),
    ]);
    const [file] = redactAll([{ path: "project.web.json", content: before }]);
    expect((JSON.parse(file!.content) as { files: unknown }).files).toEqual([
      inner(
        "index.html",
        '<meta name="author" content="Zoe Quast">\n<!-- @author Person2. -->\n<img src="person2.svg">',
      ),
      inner(
        "app.js",
        '// @author Person3 Nachname3\nlet Person2 = 1; alert("Hallo\\nPerson1"); log("Partner:\\tPerson2");',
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
    expect(show("Ben.java", "class Ben {} // Ben B.")).toBe("class Person2 {} // Person2.");
  });

  it("only reads the display name of accounts without any other name", () => {
    const people = [person(1, "Anna", "", { display_name: "Anna Quast (Q1)" })];
    expect(redactAll([{ path: "a.txt", content: "Anna Quast" }], 1, people)[0]!.content).toBe("Person1 Quast");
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
    expect(show("// anna.a, max.i, max_i, Max I., Anna A.")).toBe(
      "// person1, person2, max_i, Person2., Person1.",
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
      "// @author Person3 person2@example.invalid, Zoe Fremd",
    );
    expect(redactAll([{ path: "Max.txt", content: "Bauer Max.txt" }])[0]!.content).toBe(
      "Nachname2 Person2.txt",
    );
    expect(redact("A.java", '"\\nanna@preview.local"')).toBe('"\\nperson1@example.invalid"');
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
      ["Anna, C.", "Person1."],
      ["A., Bauer", "Nachname1"],
      ["X. Bauer", "Nachname1"],
      ["10A. Bauer", "10A. Nachname1"],
      ["Anna BTest", "Person1 BTest"],
      ["A. Bauer", "Nachname1"],
      ["AnnaB", "Person1B"],
      ["Neill, ONeill, oneill.py", "Nachname2, Nachname2, nachname2.py"],
    ] as const) {
      expect(redactAll([{ path: "A.java", content: before }], 1, people)[0]!.content).toBe(after);
    }
    expect(
      redactAll([{ path: "a.html", content: "Garc&iacute;a, Fran&ccedil;ois&nbsp;G." }], 1, [
        person(1, "François", "García"),
      ])[0]!.content,
    ).toBe("Nachname1, Person1.");
  });

  it("finds names with two letters next to the other half of the name", () => {
    const people = [person(1, "Bo", "Schmidt"), person(2, "Anna", "Li"), person(3, "Bo", "So")];
    for (const [path, shown] of [
      ["bo_schmidt.py", "person1_nachname1.py"],
      ["anna_li.py", "person2_nachname2.py"],
      ["Bo-So.py", "Person2-Nachname2.py"],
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
        redactAll([{ path: "a.py", content: "# j.müller, J.MÜLLER, j.mueller, j.mu\u0308ller" }], 1, people)[0]!
          .content,
      ).toBe("# person1, PERSON1, person1, person1");
    }
  });

  it("knows account names with ß and ss", () => {
    for (const [username, content] of [
      ["m.weiss", "m.weiss, m.weiß"],
      ["j.muessig", "j.muessig, j.müßig, j.müssig"],
      ["müßig_1", "müßig_1, müssig_1"],
    ] as const) {
      expect(redactAll([{ path: "a.py", content }], 1, [person(1, "Kim", "Lee", { username })])[0]!.content).toMatch(
        /^person1(?:, person1)+$/,
      );
    }
  });

  it("keeps escape sequences in front of a capital letter", () => {
    const people = [person(1, "Tim", "A"), person(2, "Nina", "B"), person(3, "Ina", "C")];
    expect(
      redactAll([{ path: "A.java", content: '"Wert\\tIm Mittel\\nIna"' }], 1, people)[0]!.content,
    ).toBe('"Wert\\tIm Mittel\\nPerson2"');
  });

  it("replaces an initial without asking whose it is", () => {
    const people = [
      person(1, "Anna", "Albers"),
      person(2, "Anna", "Müller"),
      person(3, "Ben", "Müller"),
      person(4, "Max", "Albers"),
    ];
    const show = (path: string, content: string) => redactAll([{ path, content }], 1, people)[0]!;
    expect(show("Anna_M.java", "").path).toBe("Person1.java");
    expect(show("a.txt", "Anna M., Anna A., B. Müller, Müller, B., M. Albers").content).toBe(
      "Person1., Person1., Nachname2, Nachname2., Nachname1",
    );
    expect(show("A.java", "// Autor: Anna Müller").content).toBe("// Autor: Person2 Nachname2");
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
            "class Tim_Schueler {} // Tim Schüler, Anna Gast, Herr, Lukas; Dev Patel\n// Autor: Anna Gast und Tim Schüler\n// Ein schüler, ein gast: dev, schueler1; Ein Schüler",
        },
      ],
      1,
      people,
    );
    expect(file!.path).toBe("Person1_Nachname1.java");
    expect(file!.content).toBe(
      "class Person1_Nachname1 {} // Person1 Nachname1, Person2 Nachname2, Nachname3, Person3; Person4 Nachname4\n// Autor: Person2 Nachname2 und Person1 Nachname1\n// Ein schüler, ein gast: dev, schueler1; Ein Nachname1",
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

  it("takes every word of a display name for a name if there is nothing else", () => {
    const shown = (display_name: string, content: string) =>
      redactAll([{ path: "a.txt", content }], 1, [
        person(1, "", "", { username: "lti-1", display_name }),
      ])[0]!.content;
    // Neither the order nor a comma means anything.
    for (const display_name of ["Anna Klein-Schmidt", "Klein-Schmidt, Anna", "Schmidt Klein (Anna)", "KLEIN-SCHMIDT, ANNA".normalize("NFD")]) {
      expect(shown(display_name, "Anna, anna, Klein, klein, istKlein, SCHMIDT, annaschmidt, KleinAnna; A. Klein, Anna S."), display_name).toBe(
        "Person1, person1, Person1, person1, istPerson1, PERSON1, person1, Person1; Person1, Person1.",
      );
    }
    for (const name of ["Tim Schüler", "Anna Maria Gast", "Dev Patel", "Müller, Jürgen", "García López, Tim"]) {
      expect(shown(name, name)).toMatch(/^(?:Person1[ ,]*)+$/);
    }
    for (const [display_name, content, expected] of [
      ["Frau Klein", "Frau Klein, Klasse", "Frau Person1, Klasse"],
      ["Lea von Berg", "Lea von Berg, Von mir", "Person1 von Person1, Von mir"],
      ["Bauer, Anna, Klasse 10b", "Anna Bauer, Klasse 10b", "Person1 Person1, Klasse 10b"],
      // A word too many is better than a readable name.
      ["Bauer, Anna, Oberstufe", "Oberstufe", "Person1"],
      ["Zeynep Li", "Zeynep Li; Li", "Person1 Person1; Li"],
      // Nothing but ordinary words: one of them must be the name.
      ["Herr Kurs", "Herr Kurs, herr, kurs", "Person1 Person1, herr, kurs"],
    ] as const) {
      expect(shown(display_name, content), display_name).toBe(expected);
    }
  });

  it("finds surnames with an apostrophe", () => {
    const people = [person(1, "Dev", "O'Neil"), person(2, "Lia", "D’Angelo")];
    expect(
      redactAll(
        [{ path: "a.txt", content: "Dev O'Neil, dev o'neil, Lia D'Angelo, lia d’angelo, d = o" }],
        1,
        people,
      )[0]!.content,
    ).toBe("Person1 O'Nachname1, person1 o'nachname1, Person2 D'Nachname2, person2 d’nachname2, d = o");
  });

  it("takes the letter of an escape sequence for a name only in a path", () => {
    const people = [person(1, "Tim", "Albers"), person(2, "Nina", "Kern", { username: "nina.kern" })];
    for (const [content, shown] of [
      ['"Hallo\\nina.kern"', '"Hallo\\nina.kern"'],
      ['"Hallo\\nnina.kern"', '"Hallo\\nperson2"'],
      ['r"C:\\nina.kern\\a.py"', 'r"C:\\person2\\a.py"'],
      ['"Wert:\\tim Bereich"', '"Wert:\\tim Bereich"'],
      ['"Warte...\\tim Bereich"', '"Warte...\\tim Bereich"'],
      ['"x:\\tim Bereich" "a:\\nina"', '"x:\\tim Bereich" "a:\\nina"'],
      ['r"c:\\tim\\a.py"', 'r"c:\\tim\\a.py"'],
      ['r"..\\tim\\a.py"', 'r"..\\tim\\a.py"'],
      ['"Team A:\\ntim, B:\\nnina.kern@web.example"', '"Team A:\\nperson1, B:\\nperson2@example.invalid"'],
      ['"Hallo\\ntim@web.example"', '"Hallo\\nperson1@example.invalid"'],
      ['r"C:\\Users\\tim@web.example\\a.py"', 'r"C:\\Users\\person1@example.invalid\\a.py"'],
      ['r"\\\\server\\home\\nina.kern@web.example\\a.py"', 'r"\\\\server\\home\\person2@example.invalid\\a.py"'],
      ['"Zeile 1\\nWert:\\tim Bereich \\ttim"', '"Zeile 1\\nWert:\\tim Bereich \\tperson1"'],
      ['r"C:\\Meine Dateien\\tim\\nina.txt"', 'r"C:\\Meine Dateien\\person1\\person2.txt"'],
      ['"daten\\\\tim\\\\nina"', '"daten\\\\person1\\\\person2"'],
      ["\\\\schule-fs01\\home\\nina.kern\\abgabe.txt", "\\\\schule-fs01\\home\\person2\\abgabe.txt"],
      ['r"\\\\server\\share\\nina.kern\\a.py"', 'r"\\\\server\\share\\person2\\a.py"'],
      ['r"\\\\server\\Klasse 8\\tim\\a.py"', 'r"\\\\server\\Klasse 8\\person1\\a.py"'],
    ] as const) {
      expect(redactAll([{ path: "a.py", content }], 1, people)[0]!.content).toBe(shown);
    }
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

  it("finds surnames in the folders of a file", () => {
    for (const [content, shown] of [
      ['r"C:\\Users\\mueller\\projekt\\aufgabe.py"', 'r"C:\\Users\\nachname2\\projekt\\aufgabe.py"'],
      ['"/home/mueller/a/b/c/d/main.py"', '"/home/nachname2/a/b/c/d/main.py"'],
    ] as const) {
      expect(redact("a.py", content)).toBe(shown);
    }
  });

  it("does not take the particle of a surname for a name", () => {
    const people = [person(1, "Anna", "Albers"), person(2, "Lara", "zur Heide")];
    expect(
      redactAll([{ path: "A.java", content: "// Zur Aufgabe von Lara zur Heide\nclass Zur {}" }], 1, people)[0]!.content,
    ).toBe("// Zur Aufgabe von Person2 zur Nachname2\nclass Zur {}");
  });

  it("leaves the particle of a surname alone next to the first name", () => {
    const people = [
      person(1, "Lara", "zur Heide"),
      person(2, "Tim", "de Vries"),
      person(3, "Max", "zu Guttenberg"),
      person(4, "Al", "Amin"),
      person(5, "Mai", "Le"),
    ];
    for (const [content, shown] of [
      ["Lösung von Lara zur Aufgabe 1. Tim de facto. Max. Zu Aufgabe 2", "Lösung von Person1 zur Aufgabe 1. Person2 de facto. Person3. Zu Aufgabe 2"],
      ["Lara zur Heide, Tim de Vries, Max zu Guttenberg, timdevries", "Person1 zur Nachname1, Person2 de Nachname2, Person3 zu Nachname3, person2"],
      ["Al Amin, Mai Le", "Person2 Nachname2, Person3 Nachname3"],
      ["T. de Vries, Al A., A. Amin", "T. de Nachname2, Person3., Nachname3"],
    ] as const) {
      expect(redactAll([{ path: "a.txt", content }], 1, people)[0]!.content).toBe(shown);
    }
  });

  it("reads a backslash in front of a, b, f, n, r, t or v as an escape sequence", () => {
    const people = [person(1, "Anna", "Bauer", { username: "anna.bauer" }), person(2, "Ben", "B."), person(3, "Nina", "Kern", { username: "nina.kern" }), person(4, "Tim", "Albers")];
    for (const [path, content, shown] of [
      ["A.java", '"\\nAnna\\tBen\\tanna.bauer"', '"\\nPerson1\\tPerson2\\tperson1"'],
      ["A.java", "// abgabe\\anna\\Main.java, abgabe\\Anna\\Main.java", "// abgabe\\anna\\Main.java, abgabe\\Person1\\Main.java"],
      ["a.py", '"Hallo\\nanna.txt Wert:\\tim Bereich"', '"Hallo\\nperson1.txt Wert:\\tim Bereich"'],
      // Every second backslash is a letter itself.
      ["a.py", '"a\\\\tim b\\\\\\tim"', '"a\\\\person2 b\\\\\\tim"'],
    ] as const) {
      expect(redactAll([{ path, content }], 1, people)[0]!.content).toBe(shown);
    }
    // In the path of a file it always separates folders.
    const pseudonymizer = new SubmissionPseudonymizer(new NameIndex(people), 1);
    expect(["abgabe\\anna.java", "src\\ben\\Main.java", "tim\\nina.kern"].map((path) => pseudonymizer.redactPath(path))).toEqual([
      "abgabe\\person1.java",
      "src\\person2\\Main.java",
      "person3\\person4",
    ]);
  });

  it("takes the other half of the name for a hint whom a word means", () => {
    const show = (content: string, owner: number, ...names: readonly (readonly [string, string])[]) =>
      redactAll([{ path: "a.txt", content }], owner, names.map(([first, last], index) => person(index + 1, first, last)))[0]!.content;
    expect(show("Ben Bauer; Anna Bauer; Bauer", 1, ["Anna", "Bauer"], ["Ben", "Bauer"])).toBe(
      "Person2 Nachname2; Person1 Nachname1; Nachname1",
    );
    expect(show("Bauer, Ben", 1, ["Anna", "Bauer"], ["Ben", "Bauer"])).toBe("Nachname2, Person2");
    expect(show("Anna Albers, Anna Müller", 2, ["Anna", "Albers"], ["Anna", "Müller"])).toBe(
      "Person2 Nachname2, Person1 Nachname1",
    );
    expect(show("Anna-Lena Bauer; Anna-Lena von Li", 1, ["Anna-Lena", "Bauer"], ["Anna-Lena", "von Li"])).toBe(
      "Person1-Person1 Nachname1; Person2-Person2 von Nachname2",
    );
    // The initial belongs to the name in front of it, whatever follows.
    expect(show("Bauer, A. Schmidt", 1, ["Anna", "Bauer"], ["Anton", "Schmidt"])).toBe("Nachname1. Nachname2");
  });

  it("takes the initial behind a comma", () => {
    const people = [person(1, "Anna", "Bauer"), person(2, "Ben", "Schmidt"), person(3, "Bo", "Li"), person(4, "Alex", "Klein"), person(5, "Bö", "Will")];
    for (const [content, shown] of [
      ["Bauer, A. von 10a", "Nachname1. von 10a"],
      ["Bauer, A. der Beste", "Nachname1. der Beste"],
      ["Bauer, A. Ben", "Nachname1. Person2"],
      ["Bauer, A. klein geschrieben", "Nachname1. klein geschrieben"],
      ["Li, B., Li, B.", "Nachname2., Nachname2."],
      ["Bo\u0308 W.", "Person2."],
    ] as const) {
      expect(redactAll([{ path: "a.txt", content }], 1, people)[0]!.content).toBe(shown);
    }
  });

  it("knows every part of double names", () => {
    const people = [person(1, "Anna-Lena", "Bauer"), person(2, "Tom", "Müller-Schmidt")];
    for (const [content, shown] of [
      ["lenabauer annabauer annalenabauer bauerlena", "person1 person1 person1 person1"],
      ["L. Bauer; A. Bauer", "Nachname1; Nachname1"],
      ["tomschmidt tommueller MuellerSchmidtTom", "person2 person2 Person2"],
    ] as const) {
      expect(redactAll([{ path: "a.txt", content }], 1, people)[0]!.content).toBe(shown);
    }
  });

  it("keeps escape sequences in front of an annotation and classes such as 10A", () => {
    const people = [person(1, "Anna", "Bauer"), person(2, "Ina", "Kern", { username: "ina.kern" }), person(3, "Tina", "Kern", { username: "tina" })];
    for (const [content, shown] of [
      ['s = "a\\n@app.route()"', 's = "a\\n@app.route()"'],
      ['String s = "a\\t@media.print";', 'String s = "a\\t@media.print";'],
      ["// 10A Bauer, Anna B2", "// 10A Nachname1, Person1 B2"],
      ['r"C:\\tina.kern\\a.py"', 'r"C:\\person2.nachname2\\a.py"'],
      ['"Hallo\\nina.kern"', '"Hallo\\nperson2"'],
      ['"Hallo\\nina.kern@web.example"', '"Hallo\\nperson2@example.invalid"'],
    ] as const) {
      expect(redactAll([{ path: "a.py", content }], 1, people)[0]!.content).toBe(shown);
    }
    const project = JSON.stringify({ files: [{ path: "a.js", content: 'const s = "a\\n@media.print";' }] });
    expect(redactAll([{ path: "project.web.json", content: project }], 1, people)[0]!.content).toBe(project);
  });

  it("finds names in other scripts", () => {
    const people = [person(1, "Анна", "Иванова"), person(2, "يوسف", "حداد")];
    expect(
      redactAll([{ path: "a.txt", content: "Анна Иванова, Иванова, يوسف حداد, حداد" }], 1, people)[0]!.content,
    ).toMatch(/^Person1 Nachname1, Nachname1, person2 nachname2, nachname2$/);
  });

  it("treats letters stored as two characters like one", () => {
    const people = [person(1, "Anna", "A.", { username: "anna.a" }), person(2, "Jürgen", "Müller", { username: "j.müller" })];
    const content = "ANNAÜbung anna.äb üanna.a üj.müller j.müller JÜRGENÄnderung";
    const shown = "PERSON1Übung person1.äb üanna.a üj.nachname2 person2 PERSON2Änderung";
    expect(redactAll([{ path: "a.txt", content }], 1, people)[0]!.content).toBe(shown);
    expect(redactAll([{ path: "a.txt", content: content.normalize("NFD") }], 1, people)[0]!.content.normalize("NFC")).toBe(shown);
  });

  it("keeps code that looks like the label of an author", () => {
    for (const [path, code] of [
      ["a.py", "@author.setter\ndef author(self, wert):\n    self.x = a@author.shape"],
      ["a.py", "if x // autor: return 1"],
      ["a.css", "#Autor:hover { color: red } #Partner:Focus {}"],
      ["A.java", "return x > autor : Buch;"],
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
      "new Bauer(); // Person2 Nachname2, @author Bauer",
    ]);
  });

  it("does not rename types because of a variable that looks like an initial", () => {
    const people = [person(1, "Max", "Bauer")];
    const code = "Bauer M = new Bauer(); Bauer I = null; // A Bauer";
    expect(
      redactAll([{ path: "Bauer.java", content: "", keepPath: true }, { path: "A.java", content: code }], 1, people)[1]!.content,
    ).toBe(code);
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
        const project = JSON.parse(shown) as { entryHtml: string; files: [{ path: string }] };
        if (file.path.endsWith("index.html")) {
          expect(project.files[0].path).toBe(project.entryHtml);
        }
      }
    }
  }, 30_000);

  it("leaves accents without a letter of their own where they are", () => {
    const people = [person(1, "Anna", "Bauer", { username: "anna.bauer" })];
    for (const [path, content, shown] of [
      ["a.json", '{"a":"\u0308Anna"}', '{"a":"\u0308Person1"}'],
      ["a.json", '{"a": "\\u0308Anna"}', '{"a": "\\u0308Person1"}'],
      ["a.json", '{"a": "&#776;Anna"}', '{"a": "&#776;Person1"}'],
      ["a.json", '{"a":"\u0301anna.bauer"}', '{"a":"\u0301person1"}'],
      ["A.java", "int a = 1;\n\u0308Anna;\nint b = 2;", "int a = 1;\n\u0308Person1;\nint b = 2;"],
    ] as const) {
      expect(redactAll([{ path, content }], 1, people)[0]!.content).toBe(shown);
    }
    expect(new SubmissionPseudonymizer(new NameIndex(people), 1).redactPath("src/\u0308Anna.java")).toBe(
      "src/\u0308Person1.java",
    );
  });

  it("tells addresses in Windows paths from escape sequences", () => {
    for (const [content, shown] of [
      ['"Option A:\\n@app.route"', '"Option A:\\n@app.route"'],
      ['"Fall B:\\t@media.print"', '"Fall B:\\t@media.print"'],
      ['"Team A:\\nzoe@web.example"', '"Team A:\\nperson2@example.invalid"'],
      ['r"C:\\Users\\tSmith@web.example\\a.py"', 'r"C:\\Users\\person2@example.invalid\\a.py"'],
      ['r"C:\\Users\\aBauer@web.example\\a.py"', 'r"C:\\Users\\person2@example.invalid\\a.py"'],
      ['r"\\\\server\\tSmith@web.example\\a.py"', 'r"\\\\server\\person2@example.invalid\\a.py"'],
      ['r"C:\\Users\\a@web.example\\a.py"', 'r"C:\\Users\\person2@example.invalid\\a.py"'],
      ['r"\\\\server\\n@schule.example\\x.py"', 'r"\\\\server\\person2@example.invalid\\x.py"'],
      // Doubled backslashes separate the folders here, so a single one begins an escape sequence.
      ['"C:\\\\Users\\\\a.txt\\nzoe@web.example"', '"C:\\\\Users\\\\a.txt\\nperson2@example.invalid"'],
      ['"C:\\\\Users\\\\ben\\\\a.txt\\tim Ordner\\nA. Bauer"', '"C:\\\\Users\\\\person2\\\\a.txt\\tim Ordner\\nNachname3"'],
    ] as const) {
      expect(redact("a.py", content)).toBe(shown);
    }
  });

  it("finds every name in a Windows path and leaves the text behind it alone", () => {
    const people = [
      person(1, "Tim", "Müller"),
      person(2, "Anna", "Klein"),
      person(3, "Max", "Nina"),
      person(4, "Ina", "Kern", { email: "ina@web.example" }),
    ];
    for (const [content, shown] of [
      ["C:\\Users\\mueller\\t_tim\\a.py", "C:\\Users\\nachname1\\t_person1\\a.py"],
      ["C:\\Users\\mueller\\n_anna\\a.py", "C:\\Users\\nachname1\\n_person2\\a.py"],
      ["C:\\Users\\mueller\\tAnna\\a.py", "C:\\Users\\nachname1\\tPerson2\\a.py"],
      ["C:\\Users\\mueller\\n_max\\a.py", "C:\\Users\\nachname1\\n_max\\a.py"],
      ["\\\\server\\mueller\\t_tim\\a.py", "\\\\server\\nachname1\\t_person1\\a.py"],
      ["C:\\Users\\mueller\\Meine Dateien\\tim\\a.py", "C:\\Users\\nachname1\\Meine Dateien\\person1\\a.py"],
      ["C:\\Meine Dateien\\mueller\\a.py", "C:\\Meine Dateien\\nachname1\\a.py"],
      ["C:\\Daten\\a.txt ist klein", "C:\\Daten\\a.txt ist klein"],
      ["C:\\Daten\\a.txt \\n@app.route", "C:\\Daten\\a.txt \\n@app.route"],
      ["C:\\Ordner\\demo.py und \\t@media.print", "C:\\Ordner\\demo.py und \\t@media.print"],
      ["\\\\server\\share\\a.txt und \\n@app.route", "\\\\server\\share\\a.txt und \\n@app.route"],
      ["C:\\Daten\\a.txt\\r\\n@app.route", "C:\\Daten\\a.txt\\r\\n@app.route"],
      ["C:\\Daten\\A.TXT\\n@app.route", "C:\\Daten\\A.TXT\\n@app.route"],
      ["Option A:\\nina@web.example", "Option A:\\nperson2@example.invalid"],
      ["Option A:\\tim@web.example", "Option A:\\tperson2@example.invalid"],
    ] as const) {
      expect(redactAll([{ path: "a.py", content: `s = "${content}"` }], 1, people)[0]!.content).toBe(`s = "${shown}"`);
    }
  });

  it("knows where a Windows path ends", () => {
    const people = [person(1, "Tim", "Müller"), person(2, "Anna", "Klein"), person(3, "Nina", "Kern")];
    for (const [content, shown] of [
      // More than one path in a line.
      ["// C:\\Daten\\a.txt und C:\\Users\\a@web.example\\a.py", "// C:\\Daten\\a.txt und C:\\Users\\person2@example.invalid\\a.py"],
      ["// Team A:\\nText mit C:\\Users\\a@web.example\\a.py", "// Team A:\\nText mit C:\\Users\\person2@example.invalid\\a.py"],
      ["// C:\\Daten\\a.txt und \\\\server\\t_mueller\\a.py", "// C:\\Daten\\a.txt und \\\\server\\t_nachname1\\a.py"],
      ["// C:\\Daten\\a.txt C:\\Users\\tSmith@web.example\\a.py", "// C:\\Daten\\a.txt C:\\Users\\person2@example.invalid\\a.py"],
      // Folders with a space, and folders that begin like an escape sequence.
      ["\\\\server\\Meine Dateien\\a@web.example\\a.py", "\\\\server\\Meine Dateien\\person2@example.invalid\\a.py"],
      ["C:\\temp\\a@web.example\\a.py", "C:\\temp\\person2@example.invalid\\a.py"],
      ["\\\\server\\Klasse 8\\nina@web.example\\a.py", "\\\\server\\Klasse 8\\person2@example.invalid\\a.py"],
      ["C:\\Users\\Meine Dateien\\t_mueller\\a.py", "C:\\Users\\Meine Dateien\\t_nachname1\\a.py"],
      ["C:\\temp\\t_mueller\\a.py", "C:\\temp\\t_nachname1\\a.py"],
      // The text behind a file, or without any path, is code like any other.
      ['f"C:\\Daten\\a.txt\\n{klein}"\nklein = 1', 'f"C:\\Daten\\a.txt\\n{klein}"\nklein = 1'],
      ['"C:\\Daten\\a.txt\\n(klein)"\nklein = 1', '"C:\\Daten\\a.txt\\n(klein)"\nklein = 1'],
      ['f"Team A:\\n{klein}"\nklein = 1', 'f"Team A:\\n{klein}"\nklein = 1'],
      ['"Team A:\\n(klein)"\nklein = 1', '"Team A:\\n(klein)"\nklein = 1'],
      ["C:\\Daten\\a.txt \\tim Bereich", "C:\\Daten\\a.txt \\tim Bereich"],
      ["C:\\Daten\\a.txt\\r\\tim Bereich", "C:\\Daten\\a.txt\\r\\tim Bereich"],
      ["\\\\server\\share\\a.txt \\tim Bereich", "\\\\server\\share\\a.txt \\tim Bereich"],
      ["C:\\Daten ist der Ordner\\n@app.route", "C:\\Daten ist der Ordner\\n@app.route"],
      ["C:\\Daten \\n@app.route\\nMain.java", "C:\\Daten \\n@app.route\\nMain.java"],
      ["C:\\Daten\\a.txt\\n@app.route\\nMain.java", "C:\\Daten\\a.txt\\n@app.route\\nMain.java"],
      // Whether this is a folder or a new line, the name is hidden.
      ["C:\\Daten\\ntim", "C:\\Daten\\nperson1"],
    ] as const) {
      expect(redactAll([{ path: "a.py", content }], 1, people)[0]!.content).toBe(shown);
    }
  });

  it("finds surnames in one word that begin with a small letter", () => {
    const people = [person(1, "Ina", "de Vries"), person(2, "Max", "von Berg")];
    expect(redactAll([{ path: "a.txt", content: "deVries, vonBerg, devries, istVonberg = max_von_berg" }], 1, people)[0]!.content).toBe(
      "Nachname1, Nachname2, devries, istVonberg = person2_von_nachname2",
    );
  });

  it("finds a name without capitals in front of a Latin word", () => {
    expect(
      redactAll([{ path: "يوسفLoesung.java", content: "class يوسفLoesung { Loesungيوسف x; }" }], 1, [
        person(1, "يوسف", "حداد"),
      ])[0],
    ).toMatchObject({ path: "person1Loesung.java", content: "class person1Loesung { Loesungperson1 x; }" });
  });

  it("treats an account like a name next to other names and initials", () => {
    const show = (content: string, first: string, last: string, more: Partial<PersonIdentity>) =>
      redactAll([{ path: "a.txt", content }], 1, [person(1, first, last, more)])[0]!.content;
    const annaLena = { email: "anna-lena@schule.example" };
    expect(show("Anna-Lena B.; B. Anna-Lena; Anna-Lena, B.", "Anna-Lena", "Bauer", annaLena)).toBe(
      "Person1.; Person1; Person1.",
    );
    expect(show("Anna-Lena Li; Li, Anna-Lena", "Anna-Lena", "Li", annaLena)).toBe("Person1 Nachname1; Nachname1, Person1");
    expect(show("A. Klein-Peters; max klein-peters", "Max", "Klein-Peters", { email: "klein-peters@schule.example" })).toBe(
      "Person1; person1 person1",
    );
    expect(show("A. anna.bauer; Anna.Bauer B.", "Anna", "Bauer", { username: "anna.bauer" })).toBe("person1; Person1.");
  });

  it("only takes a single letter for an initial", () => {
    const people = [person(1, "Anna", "Bauer")];
    for (const [content, shown] of [
      ["objAnnaX.Bauer; AnnaB. Bauer; AnnaA.Bauer", "objPerson1X.Nachname1; Person1B. Nachname1; Person1A.Nachname1"],
      ["Annas B., B. Annas", "Person1s., Person1s"],
      ["Anna B. Bauer", "Person1. Nachname1"],
    ] as const) {
      expect(redactAll([{ path: "a.txt", content }], 1, people)[0]!.content).toBe(shown);
    }
  });

  it("does not take a letter or an ordinary word for an account", () => {
    const code = "z. B. A und B. A.; int x = Math.max(a, b); List<String> list; // ab";
    for (const account of [{ email: "a@schule.example" }, { username: "max_" }, { username: "_list" }, { username: "..." }, { username: "" }]) {
      const people = [person(1, "Kim", "Quast", account)];
      const [file] = redactAll([{ path: "a.txt", content: code.replace("List", "Set") }], 1, people);
      expect(file!.content).toBe(code.replace("List", "Set"));
    }
  });

  it("knows names written together whose second part begins with an umlaut", () => {
    for (const last of ["Ünal", "Uenal"]) {
      const people = [person(1, "Anna", last), person(2, "Lea", "Ülger")];
      const [file] = redactAll([{ path: "annauenal.py", content: "# annauenal, annaünal, leauelger" }], 1, people);
      expect([file!.path, file!.content]).toEqual(["person1.py", "# person1, person1, person2"]);
    }
  });

  it("stays fast on hostile input", () => {
    const people = Array.from({ length: 200 }, (_, index) =>
      person(index + 1, `Vor${"abcdefghij"[index % 10]}${"klmnopqrst"[index % 7]}`, `Nach${index}`),
    );
    people.push(person(201, "Ben", "B.", { username: "a.".repeat(30) + "ben", email: "a.ben@schule.example" }));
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
      ["a.txt", "C:\\x a a a "],
      ["a.txt", "\\\\s\\a "],
      ["a.txt", "Vorak "],
      ["a.json", '"Vorak",', "["],
      ["a.json", '"\\\\'],
      ["a.json", '{"path":"a.js","content":"\\"Vorak\\";//"},'],
      ["a.json", '\\"path\\":\\"b.json\\",\\"content\\":\\"', '{"path":"a.json","content":"'],
      ["a.js", '"\\nVorak.a.a.js",'],
      ["a.txt", "\\n", "C:"],
      ["a.txt", "\\nVorak", "C:"],
      ["a.txt", "A:\\n"],
      ["a.txt", "\\\\a"],
      ["a.txt", "\u0308", "Vorak"],
      ["a.txt", "o\u0308"],
      ["a.txt", "Vorak A. "],
      ["a.txt", "a.ben "],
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

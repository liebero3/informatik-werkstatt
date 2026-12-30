import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gradeSqlEquivalence } from "@oide/sql-engine";
import { executeCourseSync, planCourseSync } from "../sync/course-sync.js";
import {
  verifyCourseDir,
  verifyPath,
  verifyTaskDir,
  type VerifyDiagnostic,
} from "./task-verifier.js";

const CURRICULUM_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../curriculum",
);

const BLOCKS = "kl6-blocks/buntes-sechseck";
const PYTHON = "diff9-python/turtle-bluete";
const JAVA = "q1-java/b2-queue-drucker";
const SQL = "q1-sql/instahub-top-user";
const AUTOMATA = "q2-automata/gerade-einsen";

function codes(diagnostics: readonly VerifyDiagnostic[], severity = "error"): string[] {
  return diagnostics.filter((d) => d.severity === severity).map((d) => d.code);
}

// Compiling the Java task takes a while on a busy machine.
const SLOW = { timeout: 30_000 };

describe("oide verify on damaged copies of the sample curriculum", SLOW, () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "oide-verify-damaged-"));
    cpSync(CURRICULUM_DIR, dir, { recursive: true });
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function write(relPath: string, content: string): void {
    const full = path.join(dir, relPath);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  function edit(relPath: string, from: string, to: string): void {
    const source = readFileSync(path.join(dir, relPath), "utf8");
    expect(source).toContain(from);
    write(relPath, source.replace(from, to));
  }
  function remove(relPath: string): void {
    rmSync(path.join(dir, relPath), { recursive: true });
  }
  function withoutJavaTests(): void {
    edit(`${JAVA}/oide.yaml`, "testing:", "x-testing:");
    edit(`${JAVA}/oide.yaml`, "    mainClass: DruckerWarteschlange\n", "");
  }
  const verifyTask = (task: string) => verifyTaskDir(path.join(dir, task));

  it("accepts the untouched copy and only names what was not checked", () => {
    const result = verifyCourseDir(dir);
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toMatchObject([
      { severity: "warning", code: "SOLUTION_RESULT_NOT_CHECKED", filePath: `${SQL}/solution` },
      {
        severity: "warning",
        code: "SOLUTION_NOT_EXECUTED",
        filePath: `${AUTOMATA}/solution/automaton.json`,
      },
    ]);
  });

  it("reports missing statement, test directory and course seed", () => {
    remove(`${BLOCKS}/aufgabe.md`);
    remove(`${JAVA}/tests`);
    edit("oide-course.yaml", "seed.sql", "sed.sql");
    const missing = verifyCourseDir(dir).diagnostics.filter(
      (d) => d.code === "DECLARED_PATH_MISSING",
    );
    expect(missing.map((d) => d.filePath)).toEqual([
      "./q1-sql/instahub-top-user/sed.sql",
      `${BLOCKS}/aufgabe.md`,
      `${JAVA}/tests`,
    ]);
  });

  it("rejects a file where a directory is expected and vice versa", () => {
    edit(`${JAVA}/oide.yaml`, "./aufgabe.md", "./tests");
    edit(`${JAVA}/oide.yaml`, "starterDir: ./starter", "starterDir: ./aufgabe.md");
    expect(codes(verifyTask(JAVA).diagnostics)).toEqual([
      "STARTER_DIR_MISSING",
      "DECLARED_PATH_MISSING",
    ]);
  });

  it("reports unknown continueFromSlug, database and test tier references", () => {
    edit("oide-course.yaml", "continueFromSlug: kl6-blocks/", "continueFromSlug: kl6-block/");
    edit(`${SQL}/oide.yaml`, "databaseSlug: instahub", "databaseSlug: instahubb");
    edit(
      `${JAVA}/oide.yaml`,
      "hints:",
      "  misconceptionChecks:\n    - dir: ./starter\n      mustFailTier: publik\nhints:",
    );
    expect(codes(verifyCourseDir(dir).diagnostics)).toEqual([
      "UNKNOWN_TEST_TIER",
      "UNKNOWN_DATABASE",
      "CONTINUE_FROM_UNKNOWN",
    ]);
  });

  it("reports a course seed that cannot be loaded", () => {
    write("broken.sql", "CREATE TABEL users (id INTEGER);");
    edit("oide-course.yaml", "./q1-sql/instahub-top-user/seed.sql", "./broken.sql");
    expect(codes(verifyCourseDir(dir).diagnostics)).toContain("SQL_SEED_INVALID");
  });

  it("reports unreadable blocks programs with file and position", () => {
    write(`${BLOCKS}/starter/program.blocks.json`, "{kaputt");
    edit(`${BLOCKS}/solution/program.blocks.json`, "turtle_forward", "turtle_forwrd");
    const { ok, diagnostics } = verifyTask(BLOCKS);
    expect(ok).toBe(false);
    expect(diagnostics).toMatchObject([
      { code: "STARTER_DOCUMENT_INVALID", filePath: "starter/program.blocks.json" },
      {
        code: "SOLUTION_DOCUMENT_INVALID",
        filePath: "solution/program.blocks.json",
        message: expect.stringContaining("$.fibers[0].blocks[2].body[0].kind"),
      },
    ]);
  });

  it("opens every .json file of a blocks task, as learners and the server do", async () => {
    const move = (part: string) =>
      renameSync(
        path.join(dir, BLOCKS, part, "program.blocks.json"),
        path.join(dir, BLOCKS, part, "sechseck.json"),
      );
    move("starter");
    move("solution");
    expect(verifyTask(BLOCKS).diagnostics).toEqual([]);
    write(`${BLOCKS}/starter/sechseck.json`, "{kaputt");
    expect(verifyTask(BLOCKS).diagnostics).toMatchObject([
      { code: "STARTER_DOCUMENT_INVALID", filePath: "starter/sechseck.json" },
    ]);
    expect(await executeCourseSync({ courseDir: dir, dryRun: true })).toMatchObject({ ok: false });
  });

  it("requires the blocks solution to finish and to respect maxBlocks", () => {
    edit(`${BLOCKS}/oide.yaml`, "maxBlocks: 12", "maxBlocks: 5");
    edit(`${BLOCKS}/solution/program.blocks.json`, '"value": 6 }', '"value": 100000 }');
    const { diagnostics } = verifyTask(BLOCKS);
    expect(codes(diagnostics)).toEqual(["MAX_BLOCKS_EXCEEDED", "SOLUTION_RUN_FAILED"]);
    expect(diagnostics[0]?.message).toContain("6 Blöcke");
  });

  it("counts blocks inside oide.blocks.v2 procedure bodies toward maxBlocks", () => {
    edit(`${BLOCKS}/oide.yaml`, "maxBlocks: 12", "maxBlocks: 4");
    write(
      `${BLOCKS}/solution/program.blocks.json`,
      JSON.stringify(
        {
          schema: "oide.blocks.v2",
          mode: "turtle",
          procedures: [
            {
              id: "proc-seite",
              name: "Seite",
              params: [{ id: "p-len", name: "len", type: "number" }],
              body: [
                {
                  id: "p-fwd",
                  kind: "turtle_forward",
                  steps: { kind: "param_ref", paramId: "p-len" },
                },
                { id: "p-left", kind: "turtle_turn_left", deg: { kind: "number", value: 60 } },
              ],
            },
          ],
          fibers: [
            {
              id: "main",
              trigger: "on_start",
              blocks: [
                {
                  id: "rep",
                  kind: "repeat",
                  times: { kind: "number", value: 6 },
                  body: [
                    {
                      id: "call-seite",
                      kind: "call_procedure",
                      procedureId: "proc-seite",
                      args: { "p-len": { kind: "number", value: 80 } },
                    },
                  ],
                },
                { id: "done", kind: "say", text: { kind: "string", value: "Sechseck fertig!" } },
              ],
            },
          ],
        },
        null,
        2,
      ),
    );
    const { diagnostics } = verifyTask(BLOCKS);
    // 3 blocks in fibers (repeat, call_procedure, say) + 2 blocks in procedure body = 5 > 4
    expect(codes(diagnostics)).toEqual(["MAX_BLOCKS_EXCEEDED"]);
    expect(diagnostics[0]?.message).toContain("5 Blöcke");
  });

  it("runs the JUnit tests against the Java solution", () => {
    const solution = `${JAVA}/solution/DruckerWarteschlange.java`;
    edit(solution, "this.auftraege.dequeue();", "");
    expect(codes(verifyTask(JAVA).diagnostics)).toContain("SOLUTION_TESTS_FAILED");

    edit(solution, "return dokument;", "return 7;");
    expect(verifyTask(JAVA).diagnostics).toMatchObject([
      { code: "SOLUTION_COMPILE_ERROR", filePath: "solution/DruckerWarteschlange.java" },
    ]);
  });

  it("reports a test tier without tests", () => {
    write(`${JAVA}/tests/DruckerWarteschlangeTest.java`, "public class LeererTest {}\n");
    expect(codes(verifyTask(JAVA).diagnostics)).toEqual(["TESTS_MISSING"]);
  });

  it("completes a partial Java solution with the untouched starter classes", () => {
    write(`${JAVA}/starter/Helfer.java`, "public class Helfer { static int eins() { return 1; } }\n");
    edit(
      `${JAVA}/solution/DruckerWarteschlange.java`,
      "this.anzahl + 1;",
      "this.anzahl + Helfer.eins();",
    );
    expect(verifyTask(JAVA).diagnostics).toEqual([]);
  });

  it("replaces starter files by solution files of the same name", () => {
    withoutJavaTests();
    remove(`${JAVA}/starter`);
    remove(`${JAVA}/solution`);
    const compact = (body: string) => `void main() {\n  ${body}\n}\n`;
    const classSource = 'public class Main { void main() { System.out.println("hi"); } }\n';

    write(`${JAVA}/starter/Main.java`, compact("// TODO"));
    write(`${JAVA}/solution/Main.java`, compact('System.out.println("hi");'));
    expect(verifyTask(JAVA).diagnostics).toEqual([]);

    // The implicitly declared class is named after its file.
    edit(`${JAVA}/oide.yaml`, "libraries:", "mainClass: Main\n    libraries:");
    expect(verifyTask(JAVA).diagnostics).toEqual([]);
    edit(`${JAVA}/oide.yaml`, "mainClass: Main", "mainClass: Haupt");
    expect(codes(verifyTask(JAVA).diagnostics)).toEqual(["ENTRY_FILE_MISSING"]);
    edit(`${JAVA}/oide.yaml`, "    mainClass: Haupt\n", "");

    write(`${JAVA}/solution/Main.java`, classSource);
    expect(verifyTask(JAVA).diagnostics).toEqual([]);

    // A compact starter declares no type, so a solution under another name cannot depend on it.
    remove(`${JAVA}/solution/Main.java`);
    write(`${JAVA}/solution/Loesung.java`, compact('System.out.println("hi");'));
    expect(verifyTask(JAVA).diagnostics).toEqual([]);

    write(`${JAVA}/solution/Loesung.java`, compact("int[] a = new int[1]; a[2] = 1;"));
    expect(codes(verifyTask(JAVA).diagnostics)).toEqual(["SOLUTION_RUN_FAILED"]);
  });

  it("requires misconception solutions to fail their test tier", () => {
    const source = readFileSync(path.join(dir, JAVA, "solution/DruckerWarteschlange.java"), "utf8");
    const wrong = `${JAVA}/falsch/DruckerWarteschlange.java`;
    edit(
      `${JAVA}/oide.yaml`,
      "hints:",
      "  misconceptionChecks:\n    - dir: ./falsch\n      mustFailTier: public\nhints:",
    );

    write(wrong, source.replace("this.auftraege.dequeue();", ""));
    expect(verifyTask(JAVA).diagnostics).toEqual([]);

    // A tier that covers the whole task directory must not pick up the wrong solution.
    edit(`${JAVA}/oide.yaml`, "dir: ./tests", "dir: .");
    expect(verifyTask(JAVA).diagnostics).toEqual([]);

    write(wrong, source);
    expect(verifyTask(JAVA).diagnostics).toMatchObject([
      { severity: "error", code: "MISCONCEPTION_NOT_DETECTED", filePath: "./falsch" },
    ]);

    write(wrong, "public class DruckerWarteschlange {");
    const broken = verifyTask(JAVA);
    expect(broken.ok).toBe(true);
    expect(codes(broken.diagnostics, "warning")).toEqual(["TESTS_NOT_EXECUTED"]);
  });

  it("checks what learners hand in: read-only tests replace copies, hidden ones must not be copied", () => {
    const test = readFileSync(path.join(dir, JAVA, "tests/DruckerWarteschlangeTest.java"), "utf8");
    const copy = `${JAVA}/starter/DruckerWarteschlangeTest.java`;
    // Learners only get the read-only file, however the copies look.
    write(copy, test.replace("Drei Auftraege", "3 Auftraege"));
    write(`${JAVA}/solution/DruckerWarteschlangeTest.java`, test);
    expect(verifyTask(JAVA)).toMatchObject({
      ok: true,
      diagnostics: [
        { code: "FILE_NOT_TRANSFERRED", filePath: "starter/DruckerWarteschlangeTest.java" },
      ],
    });
    remove(copy);

    // The copied tests must not count for another tier.
    write(`${JAVA}/geheim/LeererTest.java`, "public class LeererTest {}\n");
    const hiddenTier =
      "    - name: hidden\n      dir: ./geheim\n      visibleToStudents: false\n      weight: 0\n";
    edit(`${JAVA}/oide.yaml`, "hints:", `${hiddenTier}hints:`);
    expect(codes(verifyTask(JAVA).diagnostics)).toEqual(["TESTS_MISSING"]);
    edit(`${JAVA}/oide.yaml`, hiddenTier, "");

    // Under another name, the server refuses the class.
    write(`${JAVA}/starter/kopie/DruckerWarteschlangeTest.java`, test);
    expect(verifyTask(JAVA).diagnostics).toMatchObject([
      { code: "TEST_CLASS_CONFLICT", filePath: "starter/kopie/DruckerWarteschlangeTest.java" },
    ]);
    remove(`${JAVA}/starter/kopie`);

    edit(`${JAVA}/oide.yaml`, "visibleToStudents: true", "visibleToStudents: false");
    expect(verifyTask(JAVA).diagnostics).toMatchObject([
      { code: "TEST_CLASS_CONFLICT", filePath: "solution/DruckerWarteschlangeTest.java" },
    ]);
  });

  it("runs hidden tests next to the visible ones, like the server", () => {
    const hidden = (body: string) =>
      `class GeheimTest { @Test void t() { ${body} } }\n`;
    edit(
      `${JAVA}/oide.yaml`,
      "hints:",
      "    - name: hidden\n      dir: ./geheim\n      visibleToStudents: false\n      weight: 0\nhints:",
    );
    write(`${JAVA}/tests/Helfer.java`, "class Helfer { static int eins() { return 1; } }\n");
    write(`${JAVA}/geheim/GeheimTest.java`, hidden("Assertions.assertEquals(1, Helfer.eins());"));
    expect(verifyTask(JAVA).diagnostics).toEqual([]);

    // Compiled together, a second class of that name is an error.
    write(`${JAVA}/geheim/Helfer.java`, "class Helfer { static int eins() { return 1; } }\n");
    rmSync(path.join(dir, JAVA, "geheim/GeheimTest.java"));
    write(`${JAVA}/geheim/B.java`, "class DruckerWarteschlangeTest { @Test void t() {} }\n");
    expect(verifyTask(JAVA).ok).toBe(false);
  });

  it("refuses hidden tests the server cannot evaluate", () => {
    const hiddenTier = (task: string) =>
      edit(
        `${task}/oide.yaml`,
        "hints:",
        `${task === JAVA ? "" : "testing:\n  runner: stdin-stdout\n  tiers:\n"}    - name: hidden\n      dir: ./geheim\n      visibleToStudents: false\n      weight: 0\nhints:`,
      );
    hiddenTier(JAVA);
    write(`${JAVA}/geheim/GeheimTest.java`, "class GeheimTest { @Test void t() {} }\n");
    write(`${JAVA}/geheim/notiz.md`, "nur für mich\n");
    expect(verifyTask(JAVA).diagnostics).toMatchObject([
      { severity: "error", code: "HIDDEN_TEST_UNSUPPORTED", filePath: "geheim/notiz.md" },
    ]);
  });

  it("refuses starter files that leave learners nothing to edit", () => {
    remove(`${JAVA}/starter/DruckerWarteschlange.java`);
    write(`${JAVA}/starter/liesmich.txt`, "Hallo\n");
    write(`${JAVA}/tests/Main.java`, "public class Main {}\n");
    expect(codes(verifyTask(JAVA).diagnostics)).toContain("NO_EDITABLE_FILE");
  });

  it("judges a course like sync does, whatever its files look like", () => {
    const damages: readonly (readonly [code: string, damage: () => void])[] = [
      ["FILE_COUNT_LIMIT_EXCEEDED", () => {
        for (let i = 0; i < 31; i += 1) write(`${PYTHON}/starter/f${i}.py`, "");
      }],
      ["NOT_A_TEXT_FILE", () => write(`${PYTHON}/starter/bild.png`, "\0")],
      ["FILE_SIZE_LIMIT_EXCEEDED", () => write(`${PYTHON}/starter/x.csv`, "a".repeat(1024 * 1024 + 1))],
      ["STATEMENT_TOO_LONG", () => write(`${PYTHON}/aufgabe.md`, "a".repeat(100_001))],
      ["DUPLICATE_TASK_SLUG", () =>
        edit(`${PYTHON}/oide.yaml`, "slug: diff9-python/turtle-bluete", `slug: ${BLOCKS}`)],
      ["PATH_TRAVERSAL_FORBIDDEN", () =>
        edit(`${PYTHON}/oide.yaml`, "./solution", "./starter/../solution")],
      ["TASK_DIR_NOT_FOUND", () => remove(PYTHON)],
      ["PATH_TRAVERSAL_FORBIDDEN", () => {
        remove("oide-course.yaml");
        symlinkSync(path.join(CURRICULUM_DIR, "oide-course.yaml"), path.join(dir, "oide-course.yaml"));
      }],
    ];
    for (const [code, damage] of damages) {
      rmSync(dir, { recursive: true });
      cpSync(CURRICULUM_DIR, dir, { recursive: true });
      damage();
      const verified = verifyPath(dir);
      expect(codes(verified.diagnostics), code).toContain(code);
      expect(planCourseSync(dir).diagnostics, code).toEqual(verified.diagnostics);
    }
  });

  it("allows misconception solutions inside the solution directory", () => {
    const source = readFileSync(path.join(dir, JAVA, "solution/DruckerWarteschlange.java"), "utf8");
    edit(
      `${JAVA}/oide.yaml`,
      "hints:",
      "  misconceptionChecks:\n    - dir: ./solution/falsch\n      mustFailTier: public\nhints:",
    );
    write(
      `${JAVA}/solution/falsch/DruckerWarteschlange.java`,
      source.replace("this.auftraege.dequeue();", ""),
    );
    expect(verifyTask(JAVA).diagnostics).toEqual([]);
  });

  it("names the missing database when JUnit tests need one", () => {
    edit(
      `${JAVA}/solution/DruckerWarteschlange.java`,
      "this.anzahl + 1;",
      'this.anzahl + new DatabaseConnector("", 0, "", "", "").getErrorMessage().length();',
    );
    const [first] = verifyTask(JAVA).diagnostics;
    expect(first).toMatchObject({
      code: "SOLUTION_TESTS_FAILED",
      message: expect.stringContaining("ohne Datenbankverbindung"),
    });
  });

  it("keeps the exam variant B out of the test tiers", () => {
    const source = readFileSync(path.join(dir, JAVA, "solution/DruckerWarteschlange.java"), "utf8");
    write(`${JAVA}/variante-b/DruckerWarteschlange.java`, source);
    edit(`${JAVA}/oide.yaml`, "dir: ./tests", "dir: .");
    edit(`${JAVA}/oide.yaml`, "embed:\n  publish: true\n", "");
    edit(`${JAVA}/oide.yaml`, "visibility: embed_public", "visibility: department");
    edit(
      `${JAVA}/oide.yaml`,
      "hints:",
      "exam:\n  mode: test\n  durationMinutes: 45\n  variantBDir: ./variante-b\nhints:",
    );
    expect(verifyTask(JAVA).diagnostics).toEqual([]);
  });

  it("finds visible tests inside the starter directory", () => {
    const test = "DruckerWarteschlangeTest.java";
    mkdirSync(path.join(dir, JAVA, "starter/tests"));
    renameSync(path.join(dir, JAVA, "tests", test), path.join(dir, JAVA, "starter/tests", test));
    edit(`${JAVA}/oide.yaml`, "dir: ./tests", "dir: ./starter/tests");
    expect(verifyTask(JAVA).diagnostics).toEqual([]);

    edit(`${JAVA}/solution/DruckerWarteschlange.java`, "this.auftraege.dequeue();", "");
    expect(codes(verifyTask(JAVA).diagnostics)).toContain("SOLUTION_TESTS_FAILED");
  });

  it("does not pass a JUnit runner without tiers silently", () => {
    edit(
      `${JAVA}/oide.yaml`,
      "  tiers:\n    - name: public\n      dir: ./tests\n      visibleToStudents: true\n      weight: 1\n",
      "  tiers: []\n",
    );
    edit(`${JAVA}/oide.yaml`, "    mainClass: DruckerWarteschlange\n", "");
    write(`${JAVA}/solution/Main.java`, "public class Main { void main() {} }\n");
    expect(codes(verifyTask(JAVA).diagnostics, "warning")).toEqual(["TESTS_NOT_EXECUTED"]);
  });

  it("starts the declared mainClass and ignores text that only looks like a main method", () => {
    withoutJavaTests();
    write(
      `${JAVA}/solution/Notiz.java`,
      "// Beispiel: public static void main(String[] args), DatabaseConnector\n" +
        "public class Notiz { void main(int a, int b) {} }\n",
    );
    expect(codes(verifyTask(JAVA).diagnostics)).toEqual([]);
    expect(codes(verifyTask(JAVA).diagnostics, "warning")).toEqual(["SOLUTION_NOT_EXECUTED"]);

    // The engine prefers a class named `Main`, which the starter brings along here.
    write(`${JAVA}/starter/Main.java`, "public class Main { void main() {} }\n");
    edit(`${JAVA}/oide.yaml`, "libraries:", "mainClass: App\n    libraries:");
    for (const main of ["public static void main(String[] args)", "void main()"]) {
      const app = (body: string) => `public class App { ${main} { ${body} } }\n`;
      write(`${JAVA}/solution/App.java`, app("int[] a = new int[1]; a[1] = 1;"));
      expect(codes(verifyTask(JAVA).diagnostics), main).toEqual(["SOLUTION_RUN_FAILED"]);
      write(`${JAVA}/solution/App.java`, app("int[] a = new int[1]; a[0] = 1;"));
      expect(verifyTask(JAVA).diagnostics, main).toEqual([]);
    }
  });

  it("does not run another class when the declared mainClass has no main method", () => {
    withoutJavaTests();
    write(`${JAVA}/starter/Main.java`, "public class Main { void main() {} }\n");
    write(`${JAVA}/solution/App.java`, "public class App { void run() { int x = 1 / 0; } }\n");
    edit(`${JAVA}/oide.yaml`, "libraries:", "mainClass: App\n    libraries:");
    expect(verifyTask(JAVA).diagnostics).toMatchObject([
      { code: "SOLUTION_NOT_EXECUTED", message: expect.stringContaining("„App“") },
    ]);
  });

  it("only starts main methods that have a body", () => {
    withoutJavaTests();
    const declaration = `${JAVA}/solution/Ablauf.java`;
    for (const source of [
      "public interface Ablauf { void main(); }\n",
      "public abstract class Ablauf { abstract void main(); }\n",
    ]) {
      write(declaration, source);
      expect(codes(verifyTask(JAVA).diagnostics, "warning"), source).toEqual([
        "SOLUTION_NOT_EXECUTED",
      ]);
      write(`${JAVA}/solution/Zebra.java`, "public class Zebra { void main() { int x = 1 / 0; } }\n");
      expect(codes(verifyTask(JAVA).diagnostics), source).toEqual(["SOLUTION_RUN_FAILED"]);
      remove(`${JAVA}/solution/Zebra.java`);
    }
  });

  it("says why a Java program cannot be started", () => {
    withoutJavaTests();
    write(`${JAVA}/solution/App.java`, "public class App { App(int x) {} void main() {} }\n");
    const [first] = verifyTask(JAVA).diagnostics;
    expect(first).toMatchObject({ code: "SOLUTION_RUN_FAILED", filePath: "solution/App.java" });
    expect(first?.message).toMatch(/„App“ lässt sich nicht starten: .*\(int\)/);
  });

  it("does not count the tests of a nested tier for the outer one", () => {
    const test = readFileSync(path.join(dir, JAVA, "tests/DruckerWarteschlangeTest.java"), "utf8");
    const nested = `${JAVA}/tests/geheim/GeheimTest.java`;
    write(nested, test.replace("class DruckerWarteschlangeTest", "class GeheimTest"));
    edit(
      `${JAVA}/oide.yaml`,
      "hints:",
      "    - name: hidden\n      dir: ./tests/geheim\n      visibleToStudents: false\n      weight: 0\nhints:",
    );
    expect(verifyTask(JAVA).diagnostics).toEqual([]);
    remove(`${JAVA}/tests/DruckerWarteschlangeTest.java`);
    expect(verifyTask(JAVA).diagnostics).toMatchObject([
      { code: "TESTS_MISSING", filePath: "./tests" },
    ]);
  });

  it("runs a Java main program when there are no tests", () => {
    withoutJavaTests();
    const main = `${JAVA}/solution/Main.java`;
    const program = (body: string) =>
      `public class Main { public static void main(String[] args) { ${body} } }\n`;

    expect(codes(verifyTask(JAVA).diagnostics, "warning")).toEqual(["SOLUTION_NOT_EXECUTED"]);

    write(main, program("GridRobot r = new GridRobot(); while (r.isFrontClear()) { r.move(); }"));
    expect(verifyTask(JAVA).diagnostics).toEqual([]);

    write(main, program("int[] a = new int[1]; a[2] = 1;"));
    expect(codes(verifyTask(JAVA).diagnostics)).toEqual(["SOLUTION_RUN_FAILED"]);

    write(main, program("Scanner s = new Scanner(System.in); System.out.println(s.nextLine());"));
    const waiting = verifyTask(JAVA);
    expect(waiting.ok).toBe(true);
    expect(codes(waiting.diagnostics, "warning")).toEqual(["SOLUTION_NOT_EXECUTED"]);
  });

  it("parses and runs the Python solution", () => {
    const solution = `${PYTHON}/solution/main.py`;
    write(solution, "def (\n");
    expect(codes(verifyTask(PYTHON).diagnostics)).toEqual(["SOLUTION_COMPILE_ERROR"]);

    write(solution, "print(1)\nprint(1 // 0)\n");
    expect(verifyTask(PYTHON).diagnostics).toMatchObject([
      { code: "SOLUTION_RUN_FAILED", message: expect.stringContaining("Zeile 2") },
    ]);

    write(solution, 'name = input("Name? ")\nprint(name)\n');
    const waiting = verifyTask(PYTHON);
    expect(waiting.ok).toBe(true);
    expect(codes(waiting.diagnostics, "warning")).toEqual(["SOLUTION_NOT_EXECUTED"]);

    remove(solution);
    write(`${PYTHON}/solution/loesung.py`, "print(1)\n");
    expect(codes(verifyTask(PYTHON).diagnostics)).toEqual(["ENTRY_FILE_MISSING"]);
  });

  it("reports unreadable and formally invalid automata", () => {
    const solution = `${AUTOMATA}/solution/automaton.json`;
    edit(solution, '"to": "q1"', '"to": "q9"');
    expect(codes(verifyTask(AUTOMATA).diagnostics)).toEqual(["SOLUTION_DOCUMENT_INVALID"]);
    write(solution, "{");
    expect(codes(verifyTask(AUTOMATA).diagnostics)).toEqual(["SOLUTION_DOCUMENT_INVALID"]);
  });

  it("does not pass an incomplete automaton without a hint", () => {
    cpSync(
      path.join(dir, AUTOMATA, "starter/automaton.json"),
      path.join(dir, AUTOMATA, "solution/automaton.json"),
    );
    const { diagnostics } = verifyTask(AUTOMATA);
    expect(codes(diagnostics, "warning")).toEqual([
      "SOLUTION_DOCUMENT_WARNING",
      "SOLUTION_DOCUMENT_WARNING",
      "SOLUTION_DOCUMENT_WARNING",
      "SOLUTION_NOT_EXECUTED",
    ]);
    expect(diagnostics[0]?.message).toContain("q0");
  });

  it("checks every SQL solution file and uses the course database", () => {
    // The task has no seed of its own, so only the course knows the database.
    cpSync(path.join(dir, SQL, "seed.sql"), path.join(dir, "seed.sql"));
    remove(`${SQL}/seed.sql`);
    const sqlDiagnostics = () =>
      verifyCourseDir(dir).diagnostics.filter((d) => d.filePath?.startsWith(SQL));
    edit("oide-course.yaml", "./q1-sql/instahub-top-user/seed.sql", "./seed.sql");
    expect(sqlDiagnostics()).toMatchObject([{ code: "SOLUTION_RESULT_NOT_CHECKED" }]);
    expect(codes(verifyTask(SQL).diagnostics, "warning")).toEqual(["SOLUTION_NOT_EXECUTED"]);

    write(`${SQL}/solution/z-variante.sql`, "SELECT nope FROM users;\n");
    write(`${SQL}/solution/z-leer.sql`, "-- TODO\n");
    expect(
      verifyCourseDir(dir)
        .diagnostics.filter((d) => d.code === "SQL_SOLUTION_VERIFICATION_FAILED")
        .map((d) => path.basename(d.filePath ?? "")),
    ).toEqual(["z-leer.sql", "z-variante.sql"]);

    // Files are alternatives, not parts of one script; the message has to say so.
    remove(`${SQL}/solution/z-leer.sql`);
    write(`${SQL}/solution/z-variante.sql`, "SELECT * FROM other_file;\n");
    expect(sqlDiagnostics()).toMatchObject([
      { message: expect.stringContaining("für sich eine vollständige Lösung") },
    ]);
  });

  it("rejects every kind of symlink inside a task, because sync cannot transfer it", async () => {
    const cases: readonly (readonly [link: string, target: string, code: string])[] = [
      [`${PYTHON}/starter/parent`, "..", "SYMLINK_CYCLE_DETECTED"],
      [`${PYTHON}/starter/self`, "self", "BROKEN_SYMLINK"],
      [`${PYTHON}/starter/gone`, "gibt-es-nicht", "BROKEN_SYMLINK"],
      [`${PYTHON}/starter/copy.py`, "main.py", "SYMLINK_NOT_SUPPORTED"],
      [`${PYTHON}/starter/tasks`, "../solution", "SYMLINK_NOT_SUPPORTED"],
      [`${PYTHON}/oide.yml`, "oide.yaml", "SYMLINK_NOT_SUPPORTED"],
      [`${PYTHON}/notiz.md`, "/etc/hostname", "PATH_TRAVERSAL_FORBIDDEN"],
      [`${JAVA}/aufgabe.md`, "aufgabe.md", "BROKEN_SYMLINK"],
      [
        `${JAVA}/starter/DruckerWarteschlangeTest.java`,
        "../tests/DruckerWarteschlangeTest.java",
        "SYMLINK_NOT_SUPPORTED",
      ],
      [`${SQL}/tests`, "tests", "BROKEN_SYMLINK"],
    ];
    for (const [link, target, code] of cases) {
      const full = path.join(dir, link);
      const task = link.split("/").slice(0, 2).join("/");
      rmSync(full, { force: true });
      symlinkSync(target, full);
      expect(verifyTask(task).diagnostics, link).toMatchObject([
        { severity: "error", code, filePath: link.slice(task.length + 1) },
      ]);
      expect(await executeCourseSync({ courseDir: dir, dryRun: true }), link).toMatchObject({
        ok: false,
      });
      rmSync(full);
      if (link.endsWith("aufgabe.md")) write(link, "# Aufgabe\n");
    }
  });

  it("reports a course seed that is a circular symlink", () => {
    symlinkSync("kreis.sql", path.join(dir, "kreis.sql"));
    edit("oide-course.yaml", "./q1-sql/instahub-top-user/seed.sql", "./kreis.sql");
    expect(codes(verifyCourseDir(dir).diagnostics)).toEqual(["DECLARED_PATH_MISSING"]);
  });

  it("accepts web solutions that only change a stylesheet or script", () => {
    edit(`${PYTHON}/oide.yaml`, "module: python", "module: web");
    remove(`${PYTHON}/solution/main.py`);
    write(`${PYTHON}/solution/style.css`, "p { color: red; }\n");
    write(`${PYTHON}/starter/style.css`, "p { color: blue; }\n");
    expect(codes(verifyTask(PYTHON).diagnostics)).toEqual(["ENTRY_FILE_MISSING"]);
    // Data for a script is not a page.
    write(`${PYTHON}/starter/daten.json`, "[1, 2]\n");
    expect(codes(verifyTask(PYTHON).diagnostics)).toEqual(["ENTRY_FILE_MISSING"]);
    write(`${PYTHON}/starter/index.html`, "<p>Hallo</p>\n");
    expect(codes(verifyTask(PYTHON).diagnostics)).toEqual([]);
    edit(`${PYTHON}/oide.yaml`, "files:", "  web:\n    entryHtml: index.html\nfiles:");
    expect(codes(verifyTask(PYTHON).diagnostics)).toEqual([]);
  });

  it("finds the entry page of web projects regardless of the case of the file name", () => {
    edit(`${PYTHON}/oide.yaml`, "module: python", "module: web");
    edit(`${PYTHON}/oide.yaml`, "files:", "  web:\n    entryHtml: index.html\nfiles:");
    const project = JSON.stringify({
      schema: "oide.web.v1",
      entryHtml: "index.html",
      files: [{ path: "index.html", mimeType: "text/html", content: "<p>Hallo</p>" }],
    });
    remove(`${PYTHON}/solution/main.py`);
    write(`${PYTHON}/solution/PROJEKT.WEB.JSON`, project);
    write(`${PYTHON}/starter/PROJEKT.WEB.JSON`, project);
    expect(codes(verifyTask(PYTHON).diagnostics)).toEqual([]);

    remove(`${PYTHON}/solution/PROJEKT.WEB.JSON`);
    remove(`${PYTHON}/starter/PROJEKT.WEB.JSON`);
    write(`${PYTHON}/solution/seite.html`, "<p>Hallo</p>\n");
    expect(codes(verifyTask(PYTHON).diagnostics)).toEqual(["ENTRY_FILE_MISSING"]);
  });

  it("does not read seeds outside of the task directory", () => {
    const outside = mkdtempSync(path.join(os.tmpdir(), "oide-verify-outside-"));
    try {
      writeFileSync(path.join(outside, "geheim.txt"), "streng_geheim 42\n", "utf8");
      remove(`${SQL}/seed.sql`);
      symlinkSync(path.join(outside, "geheim.txt"), path.join(dir, SQL, "seed.sql"));
      const { diagnostics } = verifyTask(SQL);
      expect(codes(diagnostics)).toEqual(["PATH_TRAVERSAL_FORBIDDEN"]);
      expect(JSON.stringify(diagnostics)).not.toContain("streng_geheim");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("keeps a damaged course from being synced", async () => {
    const dryRun = () => executeCourseSync({ courseDir: dir, dryRun: true });
    expect(await dryRun()).toMatchObject({ ok: true, syncedTaskCount: 5 });

    remove(`${BLOCKS}/aufgabe.md`);
    write(`${PYTHON}/solution/main.py`, "def (\n");
    edit("oide-course.yaml", "seed.sql", "sed.sql");
    edit("oide-course.yaml", "continueFromSlug: kl6-blocks/", "continueFromSlug: kl6-block/");
    const result = await dryRun();
    expect(result).toMatchObject({ ok: false, errorCode: "SYNC_PLAN_FAILED" });
    expect(result.errorMessage).toContain("sed.sql");
    expect(codes(result.diagnostics)).toEqual([
      "DECLARED_PATH_MISSING",
      "DECLARED_PATH_MISSING",
      "SOLUTION_COMPILE_ERROR",
      "CONTINUE_FROM_UNKNOWN",
    ]);
  });

  it("reports a solution directory without matching files", () => {
    remove(`${BLOCKS}/solution/program.blocks.json`);
    write(`${BLOCKS}/solution/loesung.txt`, "siehe Tafel\n");
    expect(codes(verifyTask(BLOCKS).diagnostics)).toEqual(["SOLUTION_FILES_MISSING"]);
  });
});

describe("sample curriculum content", SLOW, () => {
  const read = (relPath: string) => readFileSync(path.join(CURRICULUM_DIR, relPath), "utf8");

  it("has a statement for every task and does not give the solution away", () => {
    const { taskResults } = verifyCourseDir(CURRICULUM_DIR);
    expect(taskResults.map((r) => r.manifest?.files.statement)).toEqual(
      Array.from({ length: 5 }, () => "./aufgabe.md"),
    );
    expect(read(`${BLOCKS}/starter/program.blocks.json`)).not.toMatch(/"value": 60\b/);
    expect(read(`${AUTOMATA}/starter/automaton.json`)).not.toMatch(/"isAccepting": true/);
  });

  it("uses SQL data on which sorting by the wrong column or direction is noticed", () => {
    // `ORDER BY post_count DESC` alone still passes: SQLite reads `users` through the unique
    // username index, so ties happen to come out alphabetically.
    // Only an order-sensitive comparison notices any of this. The grader compares without order by
    // default, and `oide.yaml` has no field to request it, so the task itself is not that strict yet.
    const solution = read(`${SQL}/solution/query.sql`);
    const passes = (orderBy: string): boolean =>
      gradeSqlEquivalence({
        referenceSql: solution,
        studentSql: solution.replace(/ORDER BY[^;]*/, orderBy),
        datasets: [{ name: "seed", seedSql: read(`${SQL}/seed.sql`) }],
        orderSensitive: true,
      }).passed;

    expect(passes("ORDER BY post_count DESC, u.username ASC")).toBe(true);
    for (const wrong of [
      "",
      "ORDER BY post_count DESC, u.username DESC",
      "ORDER BY post_count ASC, u.username ASC",
      "ORDER BY u.id",
      "ORDER BY u.id DESC",
      "ORDER BY u.username",
      "ORDER BY u.username DESC",
    ]) {
      expect(passes(wrong), wrong).toBe(false);
    }
  });
});

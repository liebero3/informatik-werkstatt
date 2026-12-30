import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { getAutomataPreset } from "@oide/edu-modules/automata";
import { getBlocksPreset } from "@oide/edu-modules/blocks/core";
import { createApp, type BackendApp, type CreateAppOverrides } from "../app.js";
import { loadConfigFromEnv } from "../config.js";
import {
  buildHardenedWorkerArgs,
  buildSanitizedWorkerEnv,
  resolveGraderDistPaths,
  UnifiedGraderService,
  WorkerSlotQueue,
} from "./index.js";
import type { PythonGradeRequest } from "./types.js";

function createTestBackend(
  overrides?: CreateAppOverrides,
): { readonly backend: BackendApp; readonly dir: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oide-grader-route-test-"));
  const config = loadConfigFromEnv({
    OIDE_DATA_DIR: dir,
    OIDE_IDE_HOST: "ide.school.test",
    OIDE_CONTROL_HOST: "control.school.test",
    OIDE_EMBED_HOST: "embed.school.test",
    OIDE_SANDBOX_HOST: "sandbox.school.test",
    OIDE_DEV_AUTH_ENABLED: "true",
    OIDE_LOG_LEVEL: "silent",
  });
  return { backend: createApp(config, overrides), dir };
}

/** Every step searches a long list, so the time limit ends this program before the step limit. */
const ENDLESS_PYTHON = "a = [1] * 9000\nwhile True:\n    b = 2 in a\n";
const ENDLESS_SQL =
  "WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r) SELECT max(n) FROM r;";

interface ProbeOutcome {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Spawns a real Node 26 child process using the EXACT `buildHardenedWorkerArgs()` flags
 * (replacing only the final worker entry path with `--input-type=module -e <script>`)
 * and `buildSanitizedWorkerEnv()`.
 */
function runHardenedNodeProbe(
  script: string,
  extraParentEnv?: Record<string, string>,
): Promise<ProbeOutcome> {
  const paths = resolveGraderDistPaths();
  const fullArgs = buildHardenedWorkerArgs(paths);
  // Strip only the trailing workerEntryPath so EVERY hardening flag is 100% identical
  const hardeningFlags = fullArgs.slice(0, -1);

  const prevValues = new Map<string, string | undefined>();
  if (extraParentEnv !== undefined) {
    for (const [k, v] of Object.entries(extraParentEnv)) {
      prevValues.set(k, process.env[k]);
      process.env[k] = v;
    }
  }

  const sanitizedEnv = buildSanitizedWorkerEnv();

  return new Promise<ProbeOutcome>((resolve) => {
    const child = spawn(
      process.execPath,
      [...hardeningFlags, "--input-type=module", "-e", script],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: sanitizedEnv,
      },
    );

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => out.push(c));
    child.stderr.on("data", (c: Buffer) => err.push(c));
    child.on("close", (code) => {
      for (const [k, prev] of prevValues.entries()) {
        if (prev === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = prev;
        }
      }
      resolve({
        exitCode: code,
        stdout: Buffer.concat(out).toString("utf8").trim(),
        stderr: Buffer.concat(err).toString("utf8").trim(),
      });
    });
  });
}

describe("1. Live Node-26 3-Ring Red-Team Security Probes", () => {
  it("blocks node:sqlite dynamic import, process.getBuiltinModule, eval, new Function, fs write, /etc/passwd read, and parent env secrets", async () => {
    const probeScript = `
      import fs from "node:fs";

      const report = {};

      // 1. Dynamic import("node:sqlite") must fail (--no-experimental-sqlite)
      try {
        await import("node:sqlite");
        report.sqliteImport = "ALLOWED";
      } catch (e) {
        report.sqliteImport = e?.code || e?.message || "BLOCKED";
      }

      // 2. process.getBuiltinModule("node:sqlite") must return undefined (--no-experimental-sqlite)
      report.sqliteBuiltin = typeof process.getBuiltinModule === "function"
        ? String(process.getBuiltinModule("node:sqlite"))
        : "NO_FN";

      // 3. eval("1+1") must fail (--disallow-code-generation-from-strings)
      try {
        eval("1+1");
        report.evalResult = "ALLOWED";
      } catch (e) {
        report.evalResult = e?.name || "BLOCKED";
      }

      // 4. new Function("return 1") must fail (--disallow-code-generation-from-strings)
      try {
        new Function("return 1")();
        report.newFunctionResult = "ALLOWED";
      } catch (e) {
        report.newFunctionResult = e?.name || "BLOCKED";
      }

      // 5. fs.writeFileSync("/tmp/pwned", "x") must fail (--permission, 0 --allow-fs-write)
      try {
        fs.writeFileSync("/tmp/pwned", "x");
        report.fsWrite = "ALLOWED";
      } catch (e) {
        report.fsWrite = e?.code || "BLOCKED";
      }

      // 6. fs.readFileSync("/etc/passwd") must fail (--permission, outside --allow-fs-read)
      try {
        fs.readFileSync("/etc/passwd", "utf8");
        report.fsReadEtcPasswd = "ALLOWED";
      } catch (e) {
        report.fsReadEtcPasswd = e?.code || "BLOCKED";
      }

      // 7. Parent secret env var must NOT be inherited
      report.secretEnv = process.env.OIDE_SECRET_TEST === undefined ? "UNDEFINED" : "LEAKED";

      console.log(JSON.stringify(report));
    `;

    const res = await runHardenedNodeProbe(probeScript, {
      OIDE_SECRET_TEST: "super-secret-master-key-do-not-leak",
    });

    expect(res.exitCode).toBe(0);
    const report = JSON.parse(res.stdout) as Record<string, string>;

    expect(report["sqliteImport"]).not.toBe("ALLOWED");
    expect(report["sqliteBuiltin"]).toBe("undefined");
    expect(report["evalResult"]).toBe("EvalError");
    expect(report["newFunctionResult"]).toBe("EvalError");
    expect(report["fsWrite"]).toBe("ERR_ACCESS_DENIED");
    expect(report["fsReadEtcPasswd"]).toBe("ERR_ACCESS_DENIED");
    expect(report["secretEnv"]).toBe("UNDEFINED");
  });
});

describe("2. UnifiedGraderService End-to-End Across All 5 Engines", () => {
  const grader = new UnifiedGraderService({ maxConcurrent: 4, defaultTimeoutMs: 4000 });

  it("Java + JUnit 5: passes NRW Queue solution 100% and terminates infinite loop cleanly", async () => {
    const passRes = await grader.grade({
      engine: "java",
      files: [
        {
          path: "QueueHelper.java",
          content: `
            public class QueueHelper {
              public static int countQueue(Queue<String> q) {
                Queue<String> tmp = new Queue<String>();
                int count = 0;
                while (!q.isEmpty()) {
                  tmp.enqueue(q.front());
                  q.dequeue();
                  count++;
                }
                while (!tmp.isEmpty()) {
                  q.enqueue(tmp.front());
                  tmp.dequeue();
                }
                return count;
              }
            }
          `,
        },
        {
          path: "QueueHelperTest.java",
          content: `
            public class QueueHelperTest {
              @Test
              public void countsAndPreservesQueue() {
                Queue<String> q = new Queue<String>();
                q.enqueue("Ada");
                q.enqueue("Alan");
                q.enqueue("Grace");
                Assertions.assertEquals(3, QueueHelper.countQueue(q));
                Assertions.assertEquals("Ada", q.front());
              }
            }
          `,
        },
      ],
    });

    expect(passRes.ok).toBe(true);
    expect(passRes.engine).toBe("java");
    expect(passRes.passed).toBe(true);
    expect(passRes.totalTests).toBe(1);
    expect(passRes.passedTests).toBe(1);
    expect(passRes.failedTests).toBe(0);

    // Infinite loop must terminate cleanly without hanging
    const loopRes = await grader.grade({
      engine: "java",
      maxSteps: 50_000,
      timeoutMs: 2500,
      files: [
        {
          path: "InfiniteTest.java",
          content: `
            public class InfiniteTest {
              @Test
              public void infiniteLoop() {
                while (true) {}
              }
            }
          `,
        },
      ],
    });

    expect(loopRes.engine).toBe("java");
    expect(loopRes.passed).toBe(false);
    // Either VM step limit fails the test or parent SIGKILL returns errorCode: "timeout"
    expect(loopRes.failedTests === 1 || loopRes.errorCode === "timeout").toBe(true);
  });

  it("Java + JUnit 5: grades exceptions, and a submission cannot catch the step limit", async () => {
    // Only the step limit may end these runs, not the clock on a busy machine.
    const patientGrader = new UnifiedGraderService({ maxConcurrent: 3, defaultTimeoutMs: 20_000, maxTimeoutMs: 20_000 });
    const grade = (loesung: string) =>
      patientGrader.grade({
        engine: "java",
        maxSteps: 50_000,
        files: [
          { path: "Konto.java", content: `public class Konto { void abheben(int betrag) { ${loesung} } }` },
          {
            path: "KontoTest.java",
            content: `
              import org.junit.jupiter.api.function.Executable;
              class ZuViel implements Executable {
                public void execute() { new Konto().abheben(100); }
              }
              public class KontoTest {
                @Test
                public void lehntAb() {
                  IllegalArgumentException e = Assertions.assertThrows(IllegalArgumentException.class, new ZuViel());
                  Assertions.assertEquals("Zu viel", e.getMessage());
                }
              }
            `,
          },
        ],
      });

    const [throwing, silent, stubborn] = await Promise.all([
      grade('throw new IllegalArgumentException("Zu viel");'),
      grade(""),
      grade("while (true) { try { while (true) { } } catch (Throwable t) { } finally { continue; } }"),
    ]);
    expect(throwing).toMatchObject({ passed: true, passedTests: 1 });
    expect(silent).toMatchObject({ passed: false, failedTests: 1 });
    expect(stubborn).toMatchObject({ passed: false });
  }, 30_000);

  it("Java: a solution with visible and hidden tests stays below the memory limit", async () => {
    const task = path.resolve(import.meta.dirname, "../../../../curriculum/q1-java/b2-queue-drucker");
    const read = (file: string) => readFileSync(path.join(task, file), "utf8");
    const test = read("tests/DruckerWarteschlangeTest.java");
    const patientGrader = new UnifiedGraderService({
      defaultTimeoutMs: 20_000,
      maxTimeoutMs: 20_000,
      // The real limit is 256 MiB.
      maxRssBytes: 240 * 1024 * 1024,
    });
    const res = await patientGrader.grade({
      engine: "java",
      files: [
        { path: "DruckerWarteschlange.java", content: read("solution/DruckerWarteschlange.java") },
        { path: "DruckerWarteschlangeTest.java", content: test },
        {
          path: "HiddenTest.java",
          content: test.replaceAll("DruckerWarteschlangeTest", "HiddenTest"),
          hidden: true,
        },
      ],
    });
    expect(res).toMatchObject({ ok: true, passed: true });
  }, 30_000);

  it("reports the memory limit when V8 ends the worker at its heap limit", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "oide-grader-heap-"));
    try {
      const workerEntryPath = path.join(dir, "fill-heap.mjs");
      writeFileSync(workerEntryPath, "process.stdout.write('\\n');\nconst kept = [];\nfor (;;) kept.push(new Array(10_000).fill(1.5));\n");
      const patientGrader = new UnifiedGraderService({
        workerEntryPath,
        defaultTimeoutMs: 20_000,
        maxTimeoutMs: 20_000,
        // Only the limit of V8 is left.
        maxRssBytes: 4 * 1024 * 1024 * 1024,
      });
      const res = await patientGrader.grade({
        engine: "java",
        files: [{ path: "Main.java", content: "class Main {}" }],
      });
      expect(res).toMatchObject({ ok: false, errorCode: "oom" });
      expect(res.errorMessage).toContain("V8");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("reports the memory limit even if the time runs out before V8 has ended the worker", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "oide-grader-heap-"));
    try {
      const workerEntryPath = path.join(dir, "slow-end.mjs");
      writeFileSync(
        workerEntryPath,
        'process.stdout.write("\\n");\nprocess.stderr.write("FATAL ERROR: JavaScript heap out of memory\\n");\nsetInterval(() => {}, 1000);\n',
      );
      const patientGrader = new UnifiedGraderService({
        workerEntryPath,
        defaultTimeoutMs: 4_000,
        maxTimeoutMs: 4_000,
      });
      const res = await patientGrader.grade({
        engine: "java",
        files: [{ path: "Main.java", content: "class Main {}" }],
      });
      expect(res).toMatchObject({ ok: false, errorCode: "oom" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("Java: keeps the server limit of 5 million steps per test (#185)", async () => {
    // Only the step limit may end these runs, not the 5 s that a request is allowed at most.
    const patientGrader = new UnifiedGraderService({
      maxConcurrent: 2,
      defaultTimeoutMs: 20_000,
      maxTimeoutMs: 20_000,
    });
    const countTo = (rounds: number) =>
      patientGrader.grade({
        engine: "java",
        files: [
          {
            path: "CountTest.java",
            content: `
              public class CountTest {
                @Test
                public void counts() {
                  long sum = 0;
                  for (int i = 0; i < ${rounds}; i++) { sum += i; }
                  Assertions.assertTrue(sum > 0);
                }
              }
            `,
          },
        ],
      });

    const [below, above] = await Promise.all([countTo(200_000), countTo(400_000)]);
    expect(below.passed).toBe(true);
    expect(above.passed).toBe(false);
    expect(above.tests[0]?.message).toContain("nach sehr vielen Schritten angehalten");
  }, 30_000);

  it("Python werkstatt: verifies hexagon Turtle script as closed polygon via HeadlessStage", async () => {
    const res = await grader.grade({
      engine: "python",
      source: `
from werkstatt import Turtle

t = Turtle()
for _ in range(6):
    t.forward(80)
    t.left(60)
print("HEXAGON_OK")
`,
      expectedStdout: "HEXAGON_OK",
      turtleAssertions: {
        exactSegments: 6,
        closedPolygon: true,
        minVertices: 6,
      },
    });

    expect(res.ok).toBe(true);
    expect(res.engine).toBe("python");
    expect(res.passed).toBe(true);
    expect(res.failedTests).toBe(0);
    expect(res.totalTests).toBeGreaterThanOrEqual(4);
  });

  it("Python: has the limits of the workbench and names the reason when one is reached", async () => {
    const patientGrader = new UnifiedGraderService({
      maxConcurrent: 2,
      defaultTimeoutMs: 20_000,
      maxTimeoutMs: 20_000,
    });
    const run = (source: string, checks: Partial<PythonGradeRequest> = {}) =>
      patientGrader.grade({ engine: "python", source, ...checks });
    const ordinaryProgram = `
def summe(n):
    if n == 0:
        return 0
    else:
        return n + summe(n - 1)
n = int(input())
s = 0
for i in range(1000000):
    s += i
print(summe(n), s)
`;

    const [ordinary, drawing, untested] = await Promise.all([
      run(ordinaryProgram, {
        hiddenAssertions: [
          { stdinLines: ["150"], expectedStdout: "11325 499999500000" },
          { stdinLines: ["3"], expectedStdout: "6 499999500000" },
        ],
      }),
      run(`
from werkstatt import Turtle
t = Turtle()
while True:
    t.forward(1)
`, { stdoutContains: ["fertig"] }),
      run(`
def f(n):
    return f(n + 1)
f(0)
`),
    ]);
    expect(ordinary).toMatchObject({ passed: true, totalTests: 3 });
    expect(drawing.passed).toBe(false);
    expect(drawing.tests[0]?.message).toContain("mehr als 250.000 Befehle für die Bühne");
    // Without tests a stopped program is still an error and not merely unchecked.
    expect(untested).toMatchObject({
      passed: false,
      totalTests: 0,
      diagnostics: [{ message: expect.stringContaining("Zu viele Funktionsaufrufe") as string }],
    });
    expect(untested.unchecked).toBeUndefined();
  }, 30_000);

  it("Python: several hidden inputs share the limits, and a stopped program reveals none", async () => {
    const patientGrader = new UnifiedGraderService({
      maxConcurrent: 2,
      defaultTimeoutMs: 20_000,
      maxTimeoutMs: 20_000,
      // Enough for this test to be steady, but not for all drawings of the first program together.
      maxRssBytes: 400 * 1024 * 1024,
    });
    const run = (source: string, inputs: number) =>
      patientGrader.grade({
        engine: "python",
        source,
        hiddenAssertions: Array.from({ length: inputs }, (_, index) => ({
          stdinLines: [`Uhu${index}`],
          stdoutContains: `Uhu${index}`,
        })),
      });

    const [drawing, endless] = await Promise.all([
      run(`
from werkstatt import Turtle
t = Turtle()
name = input()
for i in range(10000):
    t.forward(1)
print(name)
`, 40),
      run(`
name = input()
print(name)
while name != "Uhu0":
    name = name + ""
`, 2),
    ]);
    expect(drawing).toMatchObject({ passed: true, totalTests: 41 });
    expect(endless.tests.map((test) => test.passed)).toEqual([false, true, false]);
    expect(endless.diagnostics).toEqual([
      { severity: "error", message: expect.stringContaining("Endlosschleife?") as string },
    ]);
    expect(JSON.stringify(endless)).not.toMatch(/Uhu/);
  }, 30_000);

  it("Blocks AST-VM: verifies buntes-sechseck JSON draws 6 segments & closed polygon via HeadlessStage", async () => {
    const hexagonPreset = getBlocksPreset("hexagon");
    const res = await grader.grade({
      engine: "blocks",
      document: JSON.stringify(hexagonPreset.document),
      turtleAssertions: {
        exactSegments: 6,
        closedPolygon: true,
      },
      expectedStdout: "Sechseck fertig!",
    });

    expect(res.ok).toBe(true);
    expect(res.engine).toBe("blocks");
    expect(res.passed).toBe(true);
    expect(res.failedTests).toBe(0);
  });

  it("Blocks AST-VM: skips paused blocks, so a paused solution does not count", async () => {
    const { document } = getBlocksPreset("hexagon");
    const paused = {
      ...document,
      fibers: document.fibers.map((fiber) => ({
        ...fiber,
        blocks: fiber.blocks.map((block) =>
          block.kind === "repeat" ? { ...block, disabled: true } : block,
        ),
      })),
    };
    const res = await grader.grade({
      engine: "blocks",
      document: JSON.stringify(paused),
      turtleAssertions: { exactSegments: 6 },
      expectedStdout: "Sechseck fertig!",
    });
    expect(res.ok).toBe(true);
    expect(res.passed).toBe(false);
    expect(res.failedTests).toBe(1);
  });

  it.each([
    ["sets, checks and removes marks", false, "true\nfalse"],
    ["keeps its mark because removing it is paused", true, "true\ntrue"],
  ])("Blocks AST-VM: grades a robot program that %s", async (_name, disabled, expectedStdout) => {
    const isMarked = { kind: "sensor", sensor: "grid_is_marked" };
    const res = await grader.grade({
      engine: "blocks",
      document: JSON.stringify({
        schema: "oide.blocks.v1",
        mode: "grid",
        fibers: [
          {
            id: "main",
            trigger: "on_start",
            blocks: [
              { id: "mark", kind: "grid_mark" },
              { id: "yes", kind: "say", text: isMarked },
              { id: "unmark", kind: "grid_unmark", disabled },
              { id: "no", kind: "say", text: isMarked },
            ],
          },
        ],
      }),
      expectedStdout,
    });
    expect(res.ok).toBe(true);
    expect(res.passed).toBe(true);
  });

  it("Blocks AST-VM: enforces blocksPolicy (maxBlocks, allowedBlocks, quotas) server-side (#152)", async () => {
    const spiral = getBlocksPreset("spiral").document;
    const failed = await grader.grade({
      engine: "blocks",
      document: JSON.stringify(spiral),
      blocksPolicy: {
        toolboxProfile: "turtle-basic",
        maxBlocks: 5,
      },
    });
    expect(failed.ok).toBe(true);
    expect(failed.passed).toBe(false);
    expect(failed.tests.some((t) => t.name.includes("Werkzeugkasten") && !t.passed)).toBe(true);
    expect(failed.tests.find((t) => t.name.includes("Werkzeugkasten"))?.message).toContain(
      "7 von maximal 5",
    );

    const hexagon = getBlocksPreset("hexagon").document;
    const passed = await grader.grade({
      engine: "blocks",
      document: JSON.stringify(hexagon),
      blocksPolicy: {
        toolboxProfile: "turtle-basic",
        maxBlocks: 12,
      },
      turtleAssertions: { exactSegments: 6, closedPolygon: true },
    });
    expect(passed.ok).toBe(true);
    expect(passed.passed).toBe(true);
  });

  it("Blocks AST-VM: evaluates multi-map grid variants, overwrites tampered gridMap, and redacts hidden variants (#153 M4)", async () => {
    const canonicalGridMap = {
      schema: "oide.gridworld.v1",
      title: "Gerader Gang",
      cols: 5,
      rows: 3,
      theme: "clean",
      cells: ["#####", "#S.G#", "#####"],
      actors: [{ id: "bot", x: 1, y: 1, dir: "east", skin: "robot" }],
      variants: [
        {
          id: "geheim-labyrinth",
          title: "GEHEIM_ZEBRAFINK_KARTE",
          hidden: true,
          cols: 5,
          rows: 4,
          cells: ["#####", "#S.##", "##G##", "#####"],
          actors: [{ id: "bot", x: 1, y: 1, dir: "east", skin: "robot" }],
        },
      ],
    };

    // Student cheats by moving G next to S in their own JSON and only doing 2 steps forward
    const tamperedDoc = {
      schema: "oide.blocks.v1",
      mode: "grid",
      gridMap: {
        schema: "oide.gridworld.v1",
        title: "Geschummelt",
        cols: 3,
        rows: 1,
        theme: "clean",
        cells: ["SG."],
        actors: [{ id: "bot", x: 0, y: 0, dir: "east", skin: "robot" }],
      },
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            { id: "m1", kind: "grid_move" },
            { id: "m2", kind: "grid_move" },
          ],
        },
      ],
    };

    const cheatedRes = await grader.grade({
      engine: "blocks",
      document: JSON.stringify(tamperedDoc),
      gridMap: canonicalGridMap,
      gridGoalRequired: true,
      forbidCollisions: true,
      evaluateGridVariants: true,
    });
    expect(cheatedRes.ok).toBe(true);
    expect(cheatedRes.passed).toBe(false);
    // Visible primary map passed (2 moves east reaches G), hidden corner map FAILED & is redacted!
    const hiddenTest = cheatedRes.tests.find((t) => t.hidden);
    expect(hiddenTest).toEqual({
      name: "Versteckter Test #1",
      hidden: true,
      passed: false,
    });
    expect(JSON.stringify(cheatedRes)).not.toContain("GEHEIM_ZEBRAFINK_KARTE");

    // Switching mode to "turtle" also fails multi-map grading!
    const wrongModeRes = await grader.grade({
      engine: "blocks",
      document: JSON.stringify({ ...tamperedDoc, mode: "turtle" }),
      gridMap: canonicalGridMap,
      gridGoalRequired: true,
      forbidCollisions: true,
      evaluateGridVariants: true,
    });
    expect(wrongModeRes.ok).toBe(true);
    expect(wrongModeRes.passed).toBe(false);

    // General sensor program passes both primary and hidden variant!
    const generalDoc = {
      schema: "oide.blocks.v1",
      mode: "grid",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            {
              id: "loop",
              kind: "while_do",
              cond: { kind: "unary", op: "not", arg: { kind: "sensor", sensor: "grid_on_goal" } },
              body: [
                {
                  id: "if-front",
                  kind: "if_else",
                  cond: { kind: "sensor", sensor: "grid_front_clear" },
                  thenBody: [{ id: "move", kind: "grid_move" }],
                  elseBody: [{ id: "right", kind: "grid_turn_right" }],
                },
              ],
            },
          ],
        },
      ],
    };
    const generalRes = await grader.grade({
      engine: "blocks",
      document: JSON.stringify(generalDoc),
      gridMap: canonicalGridMap,
      gridGoalRequired: true,
      forbidCollisions: true,
      evaluateGridVariants: true,
    });
    expect(generalRes.ok).toBe(true);
    expect(generalRes.passed).toBe(true);
    expect(generalRes.tests.find((t) => t.hidden)).toEqual({
      name: "Versteckter Test #1",
      hidden: true,
      passed: true,
    });
  });

  it("Blocks AST-VM: respects forbidCollisions without requireGoal on multi-map variants (Finding 1)", async () => {
    const mapWithVariants = {
      schema: "oide.gridworld.v1",
      title: "Gang A",
      cols: 6,
      rows: 3,
      theme: "clean",
      cells: ["######", "#S..G#", "######"],
      actors: [{ id: "bot", x: 1, y: 1, dir: "east", skin: "robot" }],
      variants: [
        {
          id: "v-short",
          title: "Gang B",
          hidden: true,
          cols: 5,
          rows: 3,
          cells: ["#####", "#S.G#", "#####"],
          actors: [{ id: "bot", x: 1, y: 1, dir: "east", skin: "robot" }],
        },
      ],
    };
    const oneStepDoc = JSON.stringify({
      schema: "oide.blocks.v1",
      mode: "grid",
      fibers: [{ id: "main", trigger: "on_start", blocks: [{ id: "m1", kind: "grid_move" }] }],
    });
    const crashDoc = JSON.stringify({
      schema: "oide.blocks.v1",
      mode: "grid",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            { id: "m1", kind: "grid_move" },
            { id: "m2", kind: "grid_move" },
            { id: "m3", kind: "grid_move" },
          ],
        },
      ],
    });

    // Explicit gridGoalRequired: false + forbidCollisions: true -> 1 step passes without reaching goal
    const passExplicitFalse = await grader.grade({
      engine: "blocks",
      document: oneStepDoc,
      gridMap: mapWithVariants,
      gridGoalRequired: false,
      forbidCollisions: true,
      evaluateGridVariants: true,
    });
    expect(passExplicitFalse.ok).toBe(true);
    expect(passExplicitFalse.passed).toBe(true);

    // Omitted gridGoalRequired + forbidCollisions: true -> 1 step also passes without reaching goal
    const passOmittedGoal = await grader.grade({
      engine: "blocks",
      document: oneStepDoc,
      gridMap: mapWithVariants,
      forbidCollisions: true,
      evaluateGridVariants: true,
    });
    expect(passOmittedGoal.ok).toBe(true);
    expect(passOmittedGoal.passed).toBe(true);

    // Colliding on hidden variant fails
    const failOnCollision = await grader.grade({
      engine: "blocks",
      document: crashDoc,
      gridMap: mapWithVariants,
      gridGoalRequired: false,
      forbidCollisions: true,
      evaluateGridVariants: true,
    });
    expect(failOnCollision.ok).toBe(true);
    expect(failOnCollision.passed).toBe(false);
  });

  it("Blocks AST-VM: evaluates visible blocksPolicy and hiddenBlocksPolicy independently with redaction (Finding 4)", async () => {
    const doc = JSON.stringify({
      schema: "oide.blocks.v1",
      mode: "turtle",
      fibers: [
        {
          id: "main",
          trigger: "on_start",
          blocks: [
            { id: "b1", kind: "turtle_forward", steps: { kind: "number", value: 20 } },
            { id: "b2", kind: "turtle_forward", steps: { kind: "number", value: 20 } },
            { id: "b3", kind: "say", text: { kind: "string", value: "ok" } },
          ],
        },
      ],
    });

    // 1. Hidden blocksPolicy stays hidden & redacted even alongside expectedStdout
    const hiddenFail = await grader.grade({
      engine: "blocks",
      document: doc,
      expectedStdout: "ok",
      hiddenExpectations: true,
      blocksPolicy: { maxBlocks: 5 },
      hiddenBlocksPolicy: { blockQuotas: { turtle_forward: 1 } },
    });
    expect(hiddenFail.ok).toBe(true);
    expect(hiddenFail.passed).toBe(false);
    const hiddenTests = hiddenFail.tests.filter((t) => t.hidden);
    expect(hiddenTests).toHaveLength(2);
    expect(hiddenTests.some((t) => !t.passed)).toBe(true);
    expect(JSON.stringify(hiddenFail)).not.toContain("Kontingent");
    expect(JSON.stringify(hiddenFail)).not.toContain("Gehe vor");
    expect(JSON.stringify(hiddenFail)).not.toContain("turtle_forward");

    // 2. Looser hiddenBlocksPolicy never weakens stricter visible blocksPolicy
    const visibleFail = await grader.grade({
      engine: "blocks",
      document: doc,
      hiddenExpectations: true,
      blocksPolicy: { maxBlocks: 2 },
      hiddenBlocksPolicy: { maxBlocks: 10 },
    });
    expect(visibleFail.ok).toBe(true);
    expect(visibleFail.passed).toBe(false);
    expect(visibleFail.tests.find((t) => !t.hidden && !t.passed)?.message).toContain(
      "3 von maximal 2",
    );
  });

  it("Blocks AST-VM: treats inactive no-op blocksPolicy as unchecked instead of passing an empty program", async () => {
    const emptyDoc = JSON.stringify({
      schema: "oide.blocks.v1",
      mode: "turtle",
      fibers: [{ id: "main", trigger: "on_start", blocks: [] }],
    });

    for (const noOpPolicy of [{ toolboxProfile: "full" as const }, { allowExtraBlocksToggle: true }]) {
      const res = await grader.grade({
        engine: "blocks",
        document: emptyDoc,
        blocksPolicy: noOpPolicy,
      });
      expect(res.ok).toBe(true);
      expect(res.unchecked).toBe(true);
      expect(res.passed).toBe(false);
      expect(res.totalTests).toBe(0);
    }
  });

  it("Automata: passes equivalent DFA, returns shortest counterexample for wrong DFA, and redacts hidden word tests", async () => {
    const preset = getAutomataPreset("even-ones-dfa");

    const passRes = await grader.grade({
      engine: "automata",
      studentDoc: preset.document,
      referenceDoc: preset.referenceDocument,
      wordTests: [
        { word: "11", expected: true, hidden: false },
        { word: "10101", expected: false, hidden: true },
      ],
    });

    expect(passRes.ok).toBe(true);
    expect(passRes.engine).toBe("automata");
    expect(passRes.passed).toBe(true);
    expect(passRes.totalTests).toBe(3);

    // Wrong DFA: flip q0 accepting flag so empty word "" is rejected instead of accepted
    const wrongDoc = {
      ...preset.document,
      states: preset.document.states.map((s) =>
        s.id === "q0" ? { ...s, isAccepting: false } : { ...s, isAccepting: true },
      ),
    };

    const failRes = await grader.grade({
      engine: "automata",
      studentDoc: wrongDoc,
      referenceDoc: preset.referenceDocument,
      wordTests: [
        { word: "11", expected: true, hidden: false },
        { word: "SECRET_HIDDEN_WORD_101", expected: false, hidden: true },
      ],
    });

    expect(failRes.ok).toBe(true);
    expect(failRes.passed).toBe(false);
    expect(failRes.counterexample).toBe("");
    const hiddenTest = failRes.tests.find((t) => t.hidden);
    expect(hiddenTest).toBeDefined();
    expect(hiddenTest?.name).toBe("Versteckter Test #1");
    expect(hiddenTest?.message).toBeUndefined();
    expect(JSON.stringify(failRes)).not.toContain("SECRET_HIDDEN_WORD_101");
  });

  it("SQL: grades equivalence via @oide/sql-engine/grader-node and redacts hidden datasets", async () => {
    const visibleSeed = `
      CREATE TABLE scores (id INTEGER PRIMARY KEY, name TEXT, pts INTEGER);
      INSERT INTO scores VALUES (1, 'Ada', 90), (2, 'Alan', 75);
    `;
    const hiddenSeed = `
      CREATE TABLE scores (id INTEGER PRIMARY KEY, name TEXT, pts INTEGER);
      INSERT INTO scores VALUES (1, 'SECRET_STUDENT_XYZ', 100), (2, 'Other', 10);
    `;

    const passRes = await grader.grade({
      engine: "sql",
      studentSql: "SELECT name FROM scores WHERE pts >= 80 ORDER BY name ASC;",
      referenceSql: "SELECT name FROM scores WHERE pts >= 80 ORDER BY name ASC;",
      datasets: [
        { name: "Sichtbarer Datensatz", hidden: false, seedSql: visibleSeed },
        { name: "Geheimer Prüfdatensatz", hidden: true, seedSql: hiddenSeed },
      ],
      orderSensitive: true,
    });

    expect(passRes.ok).toBe(true);
    expect(passRes.engine).toBe("sql");
    expect(passRes.passed).toBe(true);
    expect(passRes.totalTests).toBe(2);

    // Wrong SQL fails hidden dataset, but MUST NOT leak hidden dataset name or rows
    const failRes = await grader.grade({
      engine: "sql",
      studentSql: "SELECT name FROM scores WHERE pts = 90;",
      referenceSql: "SELECT name FROM scores WHERE pts >= 80 ORDER BY name ASC;",
      datasets: [
        { name: "Sichtbarer Datensatz", hidden: false, seedSql: visibleSeed },
        { name: "Geheimer Prüfdatensatz", hidden: true, seedSql: hiddenSeed },
      ],
    });

    expect(failRes.ok).toBe(true);
    expect(failRes.passed).toBe(false);
    const hiddenTest = failRes.tests.find((t) => t.hidden);
    expect(hiddenTest).toEqual({
      name: "Versteckter Test #1",
      hidden: true,
      passed: false,
    });
    expect(JSON.stringify(failRes)).not.toContain("SECRET_STUDENT_XYZ");
    expect(JSON.stringify(failRes)).not.toContain("Geheimer Prüfdatensatz");
  });
});

describe("The time limit counts from the start signal of the worker", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oide-grader-start-test-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const writeWorker = (name: string, code: string): string => {
    const file = path.join(dir, name);
    writeFileSync(file, code);
    return file;
  };
  const request = { engine: "python", source: "print('hi')", expectedStdout: "hi" } as const;

  it("passes a correct program although starting the worker takes longer than the limit", async () => {
    const realEntry = pathToFileURL(resolveGraderDistPaths().workerEntryPath).href;
    const service = new UnifiedGraderService({
      defaultTimeoutMs: 3_000,
      startTimeoutMs: 60_000,
      workerEntryPath: writeWorker(
        "slow-start.mjs",
        `await new Promise((resolve) => setTimeout(resolve, 3_500));
         await import(${JSON.stringify(realEntry)});`,
      ),
    });
    const res = await service.grade(request);
    expect(res).toMatchObject({ ok: true, passed: true });
    expect(res.durationMs).toBeGreaterThan(3_000);

    const endless = await service.grade({ engine: "python", source: ENDLESS_PYTHON });
    expect(endless.errorCode).toBe("timeout");
  }, 60_000);

  it("does not let later output restart the clock", async () => {
    const service = new UnifiedGraderService({
      defaultTimeoutMs: 500,
      startTimeoutMs: 60_000,
      workerEntryPath: writeWorker(
        "chatty.mjs",
        `setInterval(() => process.stdout.write("\\n"), 20);`,
      ),
    });
    expect((await service.grade(request)).errorCode).toBe("timeout");
  }, 30_000);

  it("kills a worker that never reports and frees its slot", async () => {
    const service = new UnifiedGraderService({
      maxConcurrent: 1,
      startTimeoutMs: 300,
      workerEntryPath: writeWorker("silent.mjs", "setInterval(() => {}, 1_000);"),
    });
    const res = await service.grade(request);
    // Not a "timeout": the program of the learner is not to blame.
    expect(res.errorCode).toBe("crashed");
    expect(res.errorMessage).toContain("did not start within 300 ms");
    expect(service.activeWorkers).toBe(0);
  }, 30_000);
});

describe("Workers do not outlive the server", () => {
  it("ends running checks on close and reports them as busy", async () => {
    const service = new UnifiedGraderService({ defaultTimeoutMs: 60_000, maxTimeoutMs: 60_000 });
    const running = [
      service.grade({ engine: "python", source: ENDLESS_PYTHON }),
      service.grade({ engine: "sql", studentSql: ENDLESS_SQL }),
    ];
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(service.activeWorkers).toBe(2);
    service.close();
    expect((await Promise.all(running)).map((r) => r.errorCode)).toEqual([
      "grader_busy",
      "grader_busy",
    ]);
    expect(service.activeWorkers).toBe(0);
  }, 20_000);

  it.skipIf(process.platform === "win32").each([
    { engine: "python", source: ENDLESS_PYTHON },
    { engine: "sql", studentSql: ENDLESS_SQL },
  ])("lets the operating system end an endless $engine check after the server was killed", async (request) => {
    // The server kills itself as soon as its worker reports that it begins with the program. Its
    // own time limits are switched off, so a slow start of the worker does not matter.
    const program = `
      import childProcess from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      const { spawn } = childProcess;
      childProcess.spawn = (...args) => {
        const child = spawn(...args);
        child.stdout.once("data", () => {
          console.log(child.pid);
          process.kill(process.pid, "SIGKILL");
        });
        return child;
      };
      syncBuiltinESMExports();
      const [grader, request] = process.argv.slice(1);
      const { UnifiedGraderService } = await import(grader);
      globalThis.setTimeout = () => 0;
      const service = new UnifiedGraderService({ defaultTimeoutMs: 1_000, startTimeoutMs: 1_000 });
      void service.grade(JSON.parse(request));
    `;
    const grader = new URL("../../dist/grader/index.js", import.meta.url).href;
    const server = spawn(
      process.execPath,
      ["--input-type=module", "-e", program, grader, JSON.stringify(request)],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    let output = "";
    server.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    const signal = await new Promise((resolve) => server.on("close", (_code, sig) => resolve(sig)));
    const worker = Number(output);
    const isRunning = (): boolean => {
      try {
        process.kill(worker, 0);
        // In a container nobody may collect the ended process; it then stays listed as a zombie.
        return (
          process.platform !== "linux" ||
          !/^State:\s+Z/m.test(readFileSync(`/proc/${worker}/status`, "utf8"))
        );
      } catch {
        return false;
      }
    };
    expect(worker, `server ended with ${String(signal)}`).toBeGreaterThan(0);
    try {
      expect(signal).toBe("SIGKILL");
      // Longer than the time limit of the parent, which would have killed it by now.
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(isRunning(), "the worker must have been left behind").toBe(true);
      await vi.waitFor(() => expect(isRunning()).toBe(false), { timeout: 90_000, interval: 100 });
    } finally {
      if (isRunning()) {
        process.kill(worker, "SIGKILL");
      }
    }
  }, 120_000);
});

describe("3. HTTP Grading Route (POST /api/v2/workspaces/:wsId/grade)", () => {
  const cleanupDirs: string[] = [];
  const openApps: BackendApp[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (openApps.length > 0) {
      await openApps.pop()!.close();
    }
    while (cleanupDirs.length > 0) {
      rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function devLogin(
    backend: BackendApp,
    username: string,
    role: "student" | "teacher",
    mode: "bearer" | "cookie" = "bearer",
  ): Promise<{
    readonly accessToken: string;
    readonly cookieHeader: string;
    readonly csrfToken: string;
  }> {
    const res = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "ide.school.test" },
      payload: { username, role, mode },
    });
    expect(res.statusCode).toBe(200);
    const json = res.json() as { accessToken: string; csrfToken?: string };
    const setCookie = res.headers["set-cookie"];
    const rawCookie = Array.isArray(setCookie) ? setCookie[0]! : String(setCookie ?? "");
    const cookiePair = rawCookie.split(";")[0] ?? "";
    return {
      accessToken: json.accessToken,
      cookieHeader: cookiePair,
      csrfToken: json.csrfToken ?? "",
    };
  }

  async function createJavaWorkspaceWithHiddenTest(
    backend: BackendApp,
    token: string,
  ): Promise<string> {
    const createRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/workspaces",
      headers: {
        host: "ide.school.test",
        authorization: `Bearer ${token}`,
      },
      payload: {
        title: "Calculator Task",
        moduleKind: "java",
        files: [
          {
            path: "Calc.java",
            content: `
              public class Calc {
                public static int add(int a, int b) {
                  return a + b;
                }
                public static int secretOp(int x) {
                  return x; // intentionally wrong for hidden test
                }
              }
            `,
          },
          {
            path: "PublicTest.java",
            content: `
              public class PublicTest {
                @Test
                public void testAdd() {
                  Assertions.assertEquals(5, Calc.add(2, 3));
                }
              }
            `,
          },
        ],
      },
    });
    expect(createRes.statusCode).toBe(201);
    const wsId = (createRes.json() as { id: string }).id;

    // Insert a server-side hidden test file (`is_hidden_test = 1`) directly into SQLite
    const hiddenSource = `
      public class SecretHiddenGraderTest {
        @Test
        public void mustMatchSecretFormula424242() {
          Assertions.assertEquals(424242, Calc.secretOp(10), "TOP_SECRET_ASSERTION_HINT");
        }
      }
    `;
    backend.dbManager
      .getWriteDb()
      .prepare(
        `INSERT INTO workspace_files (
           workspace_id, path, name, content_text, content_sha256,
           size_bytes, is_locked, is_hidden_test, version, sorting_order
         ) VALUES (?, ?, ?, ?, ?, ?, 1, 1, 1, 99)`,
      )
      .run(
        Number(wsId),
        "SecretHiddenGraderTest.java",
        "SecretHiddenGraderTest.java",
        hiddenSource,
        "0".repeat(64),
        Buffer.byteLength(hiddenSource, "utf8"),
      );

    return wsId;
  }

  it("grades own workspace including is_hidden_test=1 server-side while strictly redacting hidden test details", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const student = await devLogin(backend, "ada-student", "student");
    const wsId = await createJavaWorkspaceWithHiddenTest(backend, student.accessToken);

    const res = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${wsId}/grade`,
      headers: {
        host: "ide.school.test",
        authorization: `Bearer ${student.accessToken}`,
      },
      payload: {},
    });

    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      ok: boolean;
      engine: string;
      passed: boolean;
      totalTests: number;
      passedTests: number;
      failedTests: number;
      tests: Array<{ name: string; hidden: boolean; passed: boolean; message?: string }>;
    };

    expect(body.ok).toBe(true);
    expect(body.engine).toBe("java");
    expect(body.passed).toBe(false);
    expect(body.totalTests).toBe(2);
    expect(body.passedTests).toBe(1);
    expect(body.failedTests).toBe(1);

    const visible = body.tests.find((t) => !t.hidden);
    const hidden = body.tests.find((t) => t.hidden);
    expect(visible?.name).toBe("PublicTest.testAdd");
    expect(visible?.passed).toBe(true);
    expect(hidden).toEqual({
      name: "Versteckter Test #1",
      hidden: true,
      passed: false,
    });

    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("SecretHiddenGraderTest");
    expect(serialized).not.toContain("mustMatchSecretFormula424242");
    expect(serialized).not.toContain("TOP_SECRET_ASSERTION_HINT");
    expect(serialized).not.toContain("424242");
  });

  it("returns 403 when another student tries to grade someone else's workspace", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const owner = await devLogin(backend, "owner-student", "student");
    const intruder = await devLogin(backend, "other-student", "student");
    const wsId = await createJavaWorkspaceWithHiddenTest(backend, owner.accessToken);

    const res = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${wsId}/grade`,
      headers: {
        host: "ide.school.test",
        authorization: `Bearer ${intruder.accessToken}`,
      },
      payload: {},
    });

    expect(res.statusCode).toBe(403);
  });

  it("returns 403 when cookie-authenticated grading request omits X-CSRF-Token", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const student = await devLogin(backend, "cookie-student", "student", "cookie");
    const wsId = await createJavaWorkspaceWithHiddenTest(backend, student.accessToken);

    // Without X-CSRF-Token -> 403
    const missingCsrf = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${wsId}/grade`,
      headers: {
        host: "ide.school.test",
        cookie: student.cookieHeader,
      },
      payload: {},
    });
    expect(missingCsrf.statusCode).toBe(403);

    // With valid X-CSRF-Token -> 200
    const validCsrf = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${wsId}/grade`,
      headers: {
        host: "ide.school.test",
        cookie: student.cookieHeader,
        "x-csrf-token": student.csrfToken,
      },
      payload: {},
    });
    expect(validCsrf.statusCode).toBe(200);
  });

  it("returns 400 when POST /workspaces/:wsId/grade receives an invalid blocksPolicy (unknown kinds or prototype keys)", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const student = await devLogin(backend, "bad-policy-student", "student");
    const wsRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/workspaces",
      headers: {
        host: "ide.school.test",
        authorization: `Bearer ${student.accessToken}`,
      },
      payload: {
        title: "Bad Policy Test",
        moduleKind: "blocks",
        files: [
          {
            path: "program.blocks.json",
            content: JSON.stringify({
              schema: "oide.blocks.v1",
              mode: "turtle",
              fibers: [{ id: "main", trigger: "on_start", blocks: [] }],
            }),
          },
        ],
      },
    });
    expect(wsRes.statusCode).toBe(201);
    const wsId = (wsRes.json() as { id: string }).id;

    for (const invalidPolicy of [
      { blockQuotas: { toString: 0 } },
      { blockQuotas: { constructor: 1 } },
      { allowedBlocks: ["turtle_fly"] },
      { allowedOperators: ["xor"] },
      { toolboxProfile: "turtel-basic" },
    ]) {
      const res = await backend.app.inject({
        method: "POST",
        url: `/api/v2/workspaces/${wsId}/grade`,
        headers: {
          host: "ide.school.test",
          authorization: `Bearer ${student.accessToken}`,
        },
        payload: { blocksPolicy: invalidPolicy },
      });
      expect(res.statusCode, JSON.stringify(invalidPolicy)).toBe(400);
    }
  });

  it("returns 503 with Retry-After: 1 when all worker slots and the queue are full", async () => {
    const { backend, dir } = createTestBackend({
      graderRoutes: {
        graderOptions: {
          maxConcurrent: 1,
          maxQueued: 0,
          defaultTimeoutMs: 3000,
        },
      },
    });
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const student = await devLogin(backend, "burst-student", "student");
    const wsId = await createJavaWorkspaceWithHiddenTest(backend, student.accessToken);

    // Fire 4 simultaneous grade requests against maxConcurrent: 1
    const responses = await Promise.all(
      Array.from({ length: 4 }, () =>
        backend.app.inject({
          method: "POST",
          url: `/api/v2/workspaces/${wsId}/grade`,
          headers: {
            host: "ide.school.test",
            authorization: `Bearer ${student.accessToken}`,
          },
          payload: {},
        }),
      ),
    );

    const busyResponses = responses.filter((r) => r.statusCode === 503);
    const okResponses = responses.filter((r) => r.statusCode === 200);

    expect(okResponses.length).toBeGreaterThanOrEqual(1);
    expect(busyResponses.length).toBeGreaterThanOrEqual(1);
    for (const busy of busyResponses) {
      expect(busy.headers["retry-after"]).toBe("1");
      expect((busy.json() as { code: string }).code).toBe("grader_busy");
    }
  });

  it("serves a whole class of 30 students pressing Prüfen at the same moment", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const student = await devLogin(backend, "class-student", "student");
    const wsId = await createJavaWorkspaceWithHiddenTest(backend, student.accessToken);
    // The per-user limit is not under test here, so grade through the shared service.
    const request = {
      engine: "python",
      source: "print('hi')",
      expectedStdout: "hi\n",
    } as const;
    const viaRoute = backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${wsId}/grade`,
      headers: { host: "ide.school.test", authorization: `Bearer ${student.accessToken}` },
      payload: {},
    });
    const results = await Promise.all(
      Array.from({ length: 29 }, () => backend.graderService.grade(request)),
    );

    expect((await viaRoute).statusCode).toBe(200);
    expect(results.map((r) => r.errorCode ?? "none")).toEqual(Array(29).fill("none"));
    expect(results.every((r) => r.passed)).toBe(true);
    expect(backend.graderService.activeWorkers).toBe(0);
  }, 30_000);

  it("frees the queue place of a client that disconnects while waiting", async () => {
    const { backend, dir } = createTestBackend({
      graderRoutes: { graderOptions: { maxConcurrent: 1, maxQueued: 1 } },
    });
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = backend.app.server.address() as AddressInfo;
    const student = await devLogin(backend, "leaving-student", "student");
    const wsId = await createJavaWorkspaceWithHiddenTest(backend, student.accessToken);
    const quick = { engine: "python", source: "print('hi')", expectedStdout: "hi\n" } as const;
    const acquire = vi.spyOn(WorkerSlotQueue.prototype, "acquire");

    const running = backend.graderService.grade({
      engine: "python",
      source: "while True:\n    pass",
      maxSteps: Number.MAX_SAFE_INTEGER,
      timeoutMs: 2_000,
    });
    const leaving = httpRequest({
      port,
      method: "POST",
      path: `/api/v2/workspaces/${wsId}/grade`,
      headers: {
        host: "ide.school.test",
        authorization: `Bearer ${student.accessToken}`,
        "content-type": "application/json",
      },
    });
    leaving.on("error", () => {});
    leaving.end("{}");
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(2));
    expect((await backend.graderService.grade(quick)).errorCode, "queue must be full").toBe(
      "grader_busy",
    );

    leaving.destroy();
    expect(await acquire.mock.results[1]?.value, "waiter must leave the queue").toBe(false);
    expect((await backend.graderService.grade(quick)).passed).toBe(true);
    expect((await running).errorCode, "slot must have been held until the kill").toBe("timeout");
  }, 15_000);

  it("shares the slots fairly and ignores the limits a learner asks for", async () => {
    const { backend, dir } = createTestBackend({
      graderRoutes: { graderOptions: { maxConcurrent: 2, defaultTimeoutMs: 4_000 } },
    });
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();
    const grade = vi.spyOn(backend.graderService, "grade");

    const press = async (username: string, role: "student" | "teacher", source: string, times = 1) => {
      const { accessToken } = await devLogin(backend, username, role);
      const headers = { host: "ide.school.test", authorization: `Bearer ${accessToken}` };
      const created = await backend.app.inject({
        method: "POST",
        url: "/api/v2/workspaces",
        headers,
        payload: { title: "Prüfen", moduleKind: "python", files: [{ path: "main.py", content: source }] },
      });
      const { id } = created.json() as { id: string };
      return Array.from({ length: times }, async () => {
        const res = await backend.app.inject({
          method: "POST",
          url: `/api/v2/workspaces/${id}/grade`,
          headers,
          payload: { timeoutMs: 5_000, maxSteps: 5_000_000 },
        });
        return { code: (res.json() as { code?: string }).code ?? "graded", at: performance.now() };
      });
    };

    const flood = await press("clara", "student", ENDLESS_PYTHON, 6);
    const [anna] = await press("anna", "student", "print('hi')");
    const annaDone = await anna!;
    const claraDone = await Promise.all(flood);

    expect(annaDone.code).toBe("graded");
    expect(claraDone.map((r) => r.code).sort()).toEqual([
      "graded",
      "graded",
      ...Array<string>(4).fill("grader_busy"),
    ]);
    const lastOfClara = Math.max(...claraDone.map((r) => r.at));
    expect(annaDone.at, "Anna must not wait for Clara's second check").toBeLessThan(lastOfClara);

    await (await press("lehrkraft", "teacher", "print('hi')"))[0];
    const limits = grade.mock.calls.map(([r]) => [r.timeoutMs, "maxSteps" in r ? r.maxSteps : undefined]);
    expect(limits).toEqual([...Array<unknown>(7).fill([undefined, undefined]), [5_000, 5_000_000]]);
  }, 30_000);
});

describe("4. Red-Team Audit Regression Tests (Exploit Prevention)", () => {
  const cleanupDirs: string[] = [];
  const openApps: BackendApp[] = [];

  afterEach(async () => {
    while (openApps.length > 0) {
      await openApps.pop()!.close();
    }
    while (cleanupDirs.length > 0) {
      rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function devLogin(
    backend: BackendApp,
    username: string,
    role: "student" | "teacher",
  ): Promise<{ readonly accessToken: string; readonly userId: number }> {
    const res = await backend.app.inject({
      method: "POST",
      url: "/api/v2/auth/dev-login",
      headers: { host: "ide.school.test" },
      payload: { username, role },
    });
    expect(res.statusCode).toBe(200);
    const json = res.json() as {
      accessToken: string;
      principal: { userId: string };
    };
    return {
      accessToken: json.accessToken,
      userId: Number(json.principal.userId),
    };
  }

  it("[CRITICAL #1] locks down server-side hidden SQL specs: ignores client datasets override and forces hidden: true on all hidden SQL datasets", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const student = await devLogin(backend, "sql-redteam-student", "student");

    const createRes = await backend.app.inject({
      method: "POST",
      url: "/api/v2/workspaces",
      headers: {
        host: "ide.school.test",
        authorization: `Bearer ${student.accessToken}`,
      },
      payload: {
        title: "SQL Exam Task",
        moduleKind: "sql",
        files: [
          {
            path: "query.sql",
            // Intentionally wrong query so hidden dataset fails
            content: "SELECT 1 AS wrong_col;",
          },
        ],
      },
    });
    expect(createRes.statusCode).toBe(201);
    const wsId = (createRes.json() as { id: string }).id;

    // Insert a server-side hidden SQL spec where the dataset intentionally OMITS `"hidden": true`!
    const hiddenSpecJson = JSON.stringify({
      referenceSql: "SELECT secret_name FROM secret_exam_table ORDER BY id ASC;",
      datasets: [
        {
          name: "SECRET_DATASET_NO_FLAG",
          seedSql: `
            CREATE TABLE secret_exam_table (id INTEGER PRIMARY KEY, secret_name TEXT);
            INSERT INTO secret_exam_table VALUES (1, 'TOP_SECRET_ROW_VALUE');
          `,
        },
      ],
    });
    backend.dbManager
      .getWriteDb()
      .prepare(
        `INSERT INTO workspace_files (
           workspace_id, path, name, content_text, content_sha256,
           size_bytes, is_locked, is_hidden_test, version, sorting_order
         ) VALUES (?, ?, ?, ?, ?, ?, 1, 1, 1, 99)`,
      )
      .run(
        Number(wsId),
        "hidden-spec.json",
        "hidden-spec.json",
        hiddenSpecJson,
        "1".repeat(64),
        Buffer.byteLength(hiddenSpecJson, "utf8"),
      );

    // Exploit attempt: student sends their own `datasets` trying to probe `referenceSql`
    // and/or make their wrong query pass via a forged dataset!
    const res = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${wsId}/grade`,
      headers: {
        host: "ide.school.test",
        authorization: `Bearer ${student.accessToken}`,
      },
      payload: {
        referenceSql: "SELECT 1 AS wrong_col;",
        datasets: [
          {
            name: "ATTACKER_PROBE_DATASET",
            hidden: false,
            seedSql: "CREATE TABLE t (x INT);",
          },
        ],
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      ok: boolean;
      passed: boolean;
      tests: Array<{ name: string; hidden: boolean; passed: boolean; message?: string }>;
    };

    // Must fail against the real server hidden spec (client override ignored!)
    expect(body.ok).toBe(true);
    expect(body.passed).toBe(false);
    expect(body.tests).toHaveLength(1);
    expect(body.tests[0]).toEqual({
      name: "Versteckter Test #1",
      hidden: true,
      passed: false,
    });

    // Zero leakage of dataset name, table name, column name, row value, or attacker probe
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("SECRET_DATASET_NO_FLAG");
    expect(serialized).not.toContain("secret_exam_table");
    expect(serialized).not.toContain("secret_name");
    expect(serialized).not.toContain("TOP_SECRET_ROW_VALUE");
    expect(serialized).not.toContain("ATTACKER_PROBE_DATASET");
  });

  it("lets a Python solution load its visible level file, but never a hidden one", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();
    const student = await devLogin(backend, "grid-student", "student");
    const headers = { host: "ide.school.test", authorization: `Bearer ${student.accessToken}` };
    const level = JSON.stringify({
      schema: "oide.gridworld.v1",
      cols: 2,
      rows: 1,
      cells: ["SG"],
      actors: [{ id: "bot", x: 0, y: 0, dir: "east" }],
    });

    const gradeProgram = async (levelName: string, dataFiles: Readonly<Record<string, string>> = {}) => {
      const created = await backend.app.inject({
        method: "POST",
        url: "/api/v2/workspaces",
        headers,
        payload: {
          title: "Roboter",
          moduleKind: "python",
          files: [
            {
              path: "main.py",
              content: `from werkstatt import GridWorld\nbot = GridWorld.load("${levelName}").robot()\nbot.move()\nprint(bot.is_on_goal())`,
            },
            { path: "level.grid.json", content: level },
          ],
        },
      });
      expect(created.statusCode).toBe(201);
      const wsId = (created.json() as { id: string }).id;
      const insertFile = backend.dbManager.getWriteDb().prepare(
        `INSERT INTO workspace_files (
           workspace_id, path, name, content_text, content_sha256,
           size_bytes, is_locked, is_hidden_test, version, sorting_order
         ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, 1, 99)`,
      );
      // The first one is a real hidden test. The second one lies in a folder for hidden tests, but
      // nobody marked it as hidden.
      const hiddenTest = JSON.stringify({ expectedStdout: "True\n" });
      const files = { "geheim.grid.json": hiddenTest, "hidden_tests/welt.json": level, ...dataFiles };
      for (const [path, content] of Object.entries(files)) {
        const isHidden = path === "geheim.grid.json" ? 1 : 0;
        insertFile.run(Number(wsId), path, path, content, "2".repeat(64), Buffer.byteLength(content, "utf8"), isHidden);
      }
      const res = await backend.app.inject({
        method: "POST",
        url: `/api/v2/workspaces/${wsId}/grade`,
        headers,
        payload: {},
      });
      expect(res.statusCode).toBe(200);
      return res.json() as { passed: boolean; stdout?: string; diagnostics?: { message: string }[] };
    };

    expect(await gradeProgram("level.grid.json")).toMatchObject({ passed: true, stdout: "True\n" });
    for (const path of ["geheim.grid.json", "hidden_tests/welt.json"]) {
      const hidden = await gradeProgram(path);
      expect(hidden.passed).toBe(false);
      expect(hidden.diagnostics?.[0]?.message).toBe(
        `Die Datei „${path}“ wurde nicht gefunden. Vorhanden: level.grid.json.`,
      );
    }

    // Data files that are no level do not count towards the size limit of a check.
    const bigFiles = Object.fromEntries(
      Array.from({ length: 5 }, (_, i) => [`messwerte${i}.json`, JSON.stringify("x".repeat(250_000))]),
    );
    expect(await gradeProgram("level.grid.json", bigFiles)).toMatchObject({ passed: true, stdout: "True\n" });
    expect((await gradeProgram("messwerte0.json", bigFiles)).diagnostics?.[0]?.message).toBe(
      "Die Datei „messwerte0.json“ enthält keine gültige Gitterwelt. Prüfe Größe, Felder und Startposition des Roboters.",
    );
  }, 30_000);

  it("[CRITICAL #2] blocks Java Assertions-shadowing bypass against failing hidden tests", async () => {
    const grader = new UnifiedGraderService({ maxConcurrent: 4, defaultTimeoutMs: 4000 });

    const res = await grader.grade({
      engine: "java",
      files: [
        {
          path: "Assertions.java",
          hidden: false,
          content: `
            public class Assertions {
              public static void assertEquals(int expected, int actual) {}
              public static void assertEquals(int expected, int actual, String msg) {}
              public static void assertEquals(Object expected, Object actual) {}
              public static void assertTrue(boolean c) {}
            }
          `,
        },
        {
          path: "Solution.java",
          hidden: false,
          content: `
            public class Solution {
              public static int answer() { return 0; }
            }
          `,
        },
        {
          path: "SecretTeacherTest.java",
          hidden: true,
          content: `
            public class SecretTeacherTest {
              @Test
              public void mustReturn42() {
                Assertions.assertEquals(42, Solution.answer());
              }
            }
          `,
        },
      ],
    });

    expect(res.ok).toBe(true);
    expect(res.passed).toBe(false);
    expect(res.failedTests).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(res)).not.toContain("SecretTeacherTest");
  });

  it("[HIGH #3] enforces exam isolation: 403 when check_allowed=0, 423 when frozen/submitted for students, 200 for course teacher", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const teacher = await devLogin(backend, "exam-teacher", "teacher");
    const student = await devLogin(backend, "exam-student", "student");

    const db = backend.dbManager.getWriteDb();
    const schoolRow = db.prepare("SELECT id FROM schools LIMIT 1").get() as { id: number };
    const schoolId = schoolRow.id;

    // Create course + memberships
    const courseRes = db
      .prepare(
        `INSERT INTO courses (school_id, slug, title, school_year)
         VALUES (?, '2026-27/if-q2-exam', 'Q2 Exam Course', '2026/27')`,
      )
      .run(schoolId);
    const courseId = Number(courseRes.lastInsertRowid);

    db.prepare(
      `INSERT INTO course_memberships (course_id, user_id, role) VALUES (?, ?, 'teacher')`,
    ).run(courseId, teacher.userId);
    db.prepare(
      `INSERT INTO course_memberships (course_id, user_id, role) VALUES (?, ?, 'student')`,
    ).run(courseId, student.userId);

    // Create exam with check_allowed = 0 and state = 'running'
    const examRes = db
      .prepare(
        `INSERT INTO exams (school_id, course_id, title, kind, state, duration_minutes, check_allowed)
         VALUES (?, ?, 'Klausur Q2', 'java', 'running', 90, 0)`,
      )
      .run(schoolId, courseId);
    const examId = Number(examRes.lastInsertRowid);

    // Create exam attempt in 'writing' state
    const attemptRes = db
      .prepare(
        `INSERT INTO exam_attempts (exam_id, user_id, state) VALUES (?, ?, 'writing')`,
      )
      .run(examId, student.userId);
    const attemptId = Number(attemptRes.lastInsertRowid);

    // Create student workspace linked to the exam attempt
    const createWs = await backend.app.inject({
      method: "POST",
      url: "/api/v2/workspaces",
      headers: {
        host: "ide.school.test",
        authorization: `Bearer ${student.accessToken}`,
      },
      payload: {
        title: "Klausur Workspace",
        moduleKind: "java",
        courseId: String(courseId),
        files: [
          {
            path: "MainTest.java",
            content: `
              public class MainTest {
                @Test
                public void ok() {
                  Assertions.assertEquals(2, 1 + 1);
                }
              }
            `,
          },
        ],
      },
    });
    expect(createWs.statusCode).toBe(201);
    const wsId = Number((createWs.json() as { id: string }).id);

    db.prepare(`UPDATE workspaces SET exam_attempt_id = ? WHERE id = ?`).run(attemptId, wsId);

    // (a) Student grading while exams.check_allowed = 0 -> 403 exam_check_disallowed
    const disallowedRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${wsId}/grade`,
      headers: {
        host: "ide.school.test",
        authorization: `Bearer ${student.accessToken}`,
      },
      payload: {},
    });
    expect(disallowedRes.statusCode).toBe(403);
    expect((disallowedRes.json() as { error: string }).error).toBe("exam_check_disallowed");

    // (b) Now allow checks on exam, but freeze/submit the attempt -> 423 exam_workspace_frozen
    db.prepare(`UPDATE exams SET check_allowed = 1 WHERE id = ?`).run(examId);
    db.prepare(`UPDATE exam_attempts SET state = 'submitted' WHERE id = ?`).run(attemptId);
    db.prepare(`UPDATE workspaces SET is_readonly = 1 WHERE id = ?`).run(wsId);

    const frozenRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${wsId}/grade`,
      headers: {
        host: "ide.school.test",
        authorization: `Bearer ${student.accessToken}`,
      },
      payload: {},
    });
    expect(frozenRes.statusCode).toBe(423);
    expect((frozenRes.json() as { error: string }).error).toBe("exam_workspace_frozen");

    // (c) Course teacher grading the exact same frozen exam workspace -> 200!
    const teacherRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${wsId}/grade`,
      headers: {
        host: "ide.school.test",
        authorization: `Bearer ${teacher.accessToken}`,
      },
      payload: {},
    });
    expect(teacherRes.statusCode).toBe(200);
    expect((teacherRes.json() as { passed: boolean }).passed).toBe(true);
  });

  it("[HIGH #4] rejects oversized workspace payload (> 1 MiB) with 413 before spawning any worker, and rejects unbounded referenceAutomaton", async () => {
    const { backend, dir } = createTestBackend();
    cleanupDirs.push(dir);
    openApps.push(backend);
    await backend.app.ready();

    const student = await devLogin(backend, "size-cap-student", "student");

    const createWs = await backend.app.inject({
      method: "POST",
      url: "/api/v2/workspaces",
      headers: {
        host: "ide.school.test",
        authorization: `Bearer ${student.accessToken}`,
      },
      payload: {
        title: "Huge Workspace",
        moduleKind: "java",
        files: [{ path: "Huge.java", content: "public class Huge {}" }],
      },
    });
    expect(createWs.statusCode).toBe(201);
    const wsId = Number((createWs.json() as { id: string }).id);

    // Inflate workspace file content beyond 1 MiB directly in SQLite
    const hugeContent = `public class Huge { /* ${"A".repeat(1_150_000)} */ }`;
    backend.dbManager
      .getWriteDb()
      .prepare(`UPDATE workspace_files SET content_text = ?, size_bytes = ? WHERE workspace_id = ?`)
      .run(hugeContent, Buffer.byteLength(hugeContent, "utf8"), wsId);

    const oversizedRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${wsId}/grade`,
      headers: {
        host: "ide.school.test",
        authorization: `Bearer ${student.accessToken}`,
      },
      payload: {},
    });
    expect(oversizedRes.statusCode).toBe(413);
    expect((oversizedRes.json() as { error: string }).error).toBe("grade_payload_too_large");

    // Unbounded arbitrary object in referenceAutomaton must fail schema validation with 400
    const badSchemaRes = await backend.app.inject({
      method: "POST",
      url: `/api/v2/workspaces/${wsId}/grade`,
      headers: {
        host: "ide.school.test",
        authorization: `Bearer ${student.accessToken}`,
      },
      payload: {
        referenceAutomaton: { arbitraryNestedAttack: { deep: [1, 2, 3] } },
      },
    });
    expect(badSchemaRes.statusCode).toBe(400);
  });
});

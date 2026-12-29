import { describe, expect, it } from "vitest";
import { DEFAULT_JAVA_TIME_LIMIT_MS as CONTRACT_DEFAULT_JAVA_TIME_LIMIT_MS } from "@oide/contracts";
import { StageMode, type CommandBatchPacket } from "@oide/contracts/stage-protocol";
import {
  collectStagePacketTransferables,
  DEFAULT_JAVA_TIME_LIMIT_MS,
  formatElapsedDe,
  WORKER_PROTOCOL_VERSION,
  resolveJavaRunLimits,
  type JavaExecRequest,
  type JavaExecResponse,
  type JavaExecRunPayload,
  type JavaLspRequest,
  type JavaLspResponse,
  type PythonExecRequest,
  type PythonExecResponse,
  type WorkerLike,
} from "./protocol.js";
import { executeJavaRequest } from "./java-exec.worker.js";
import {
  createJavaLspEditorProvider,
  JavaExecWorkerClient,
  JavaLspWorkerClient,
  PythonExecWorkerClient,
} from "./worker-client.js";

class MockWorker implements WorkerLike {
  readonly posted: unknown[] = [];
  terminated = false;
  private readonly messageListeners = new Set<(event: MessageEvent<unknown>) => void>();
  private readonly errorListeners = new Set<(event: Event) => void>();

  postMessage(message: unknown): void {
    this.posted.push(message);
  }

  terminate(): void {
    this.terminated = true;
  }

  addEventListener(
    type: "message" | "error",
    listener: ((event: MessageEvent<unknown>) => void) | ((event: Event) => void),
  ): void {
    if (type === "message") {
      this.messageListeners.add(listener as (event: MessageEvent<unknown>) => void);
    } else {
      this.errorListeners.add(listener as (event: Event) => void);
    }
  }

  removeEventListener(
    type: "message" | "error",
    listener: ((event: MessageEvent<unknown>) => void) | ((event: Event) => void),
  ): void {
    if (type === "message") {
      this.messageListeners.delete(listener as (event: MessageEvent<unknown>) => void);
    } else {
      this.errorListeners.delete(listener as (event: Event) => void);
    }
  }

  emitMessage(data: unknown): void {
    const evt = { data } as MessageEvent<unknown>;
    for (const listener of [...this.messageListeners]) {
      listener(evt);
    }
  }

  emitError(message: string): void {
    const evt = { message } as unknown as Event;
    for (const listener of [...this.errorListeners]) {
      listener(evt);
    }
  }
}

describe("Zone-1 Web Worker clients & protocol (#56, #59)", () => {
  describe("Mock Worker lifecycle, correlation & infinite-loop cancel", () => {
    it("correlates monotonic requestId and drops stale responses on JavaExecWorkerClient", async () => {
      const spawned: MockWorker[] = [];
      const client = new JavaExecWorkerClient({
        workerFactory: () => {
          const w = new MockWorker();
          spawned.push(w);
          return w;
        },
      });

      const p1 = client.run({ source: "void main() { IO.println(1); }" });
      expect(spawned).toHaveLength(1);
      const w1 = spawned[0]!;
      const req1 = w1.posted[0] as JavaExecRequest;
      expect(req1.version).toBe(WORKER_PROTOCOL_VERSION);
      expect(req1.kind).toBe("java:run");
      expect(req1.requestId).toBe(1);

      // Emit a response with a mismatched (stale) requestId — must be ignored.
      w1.emitMessage({
        version: WORKER_PROTOCOL_VERSION,
        kind: "java:run:result",
        requestId: 999,
        result: {
          compiled: true,
          diagnostics: [],
          stdout: "STALE",
          stderr: "",
          exitStatus: "ok",
          stepsExecuted: 1,
          stagePackets: [],
          hasStageOutput: false,
        },
      } satisfies JavaExecResponse);
      expect(client.isBusy).toBe(true);

      // Emit the matching response.
      w1.emitMessage({
        version: WORKER_PROTOCOL_VERSION,
        kind: "java:run:result",
        requestId: req1.requestId,
        result: {
          compiled: true,
          diagnostics: [],
          stdout: "1\n",
          stderr: "",
          exitStatus: "ok",
          stepsExecuted: 12,
          stagePackets: [],
          hasStageOutput: false,
        },
      } satisfies JavaExecResponse);

      const res1 = await p1;
      expect(res1.status).toBe("ok");
      if (res1.status === "ok") {
        expect(res1.value.stdout).toBe("1\n");
      }
      expect(client.isBusy).toBe(false);
      client.dispose();
    });

    it("sends only the known limits of a Java run to the worker (#185)", () => {
      const worker = new MockWorker();
      const client = new JavaExecWorkerClient({ workerFactory: () => worker });
      const limits = { timeLimitMs: 5, stepBudget: 7, kind: "java:junit", source: "x", note: "y" };
      void client.run({ source: "void main() { }", limits });
      expect(worker.posted).toEqual([
        {
          version: WORKER_PROTOCOL_VERSION,
          kind: "java:run",
          requestId: 1,
          source: "void main() { }",
          timeLimitMs: 5,
          stepBudget: 7,
        },
      ]);
      client.dispose();
    });

    it("hard-terminates worker on cancel() (infinite loop abort) and cleanly respawns on next run", async () => {
      const spawned: MockWorker[] = [];
      const client = new PythonExecWorkerClient({
        workerFactory: () => {
          const w = new MockWorker();
          spawned.push(w);
          return w;
        },
      });

      // Start an "infinite loop" run that never replies.
      const stuckPromise = client.run({ source: "while True:\n  pass\n" });
      expect(spawned).toHaveLength(1);
      expect(client.hasActiveWorker).toBe(true);
      expect(client.isBusy).toBe(true);

      // User clicks Stopp -> cancel() immediately calls worker.terminate().
      client.cancel();
      expect(spawned[0]!.terminated).toBe(true);
      expect(client.hasActiveWorker).toBe(false);
      expect(client.isBusy).toBe(false);

      const stuckOutcome = await stuckPromise;
      expect(stuckOutcome).toEqual({ status: "cancelled" });

      // Next run lazily spawns a fresh worker and completes cleanly.
      const nextPromise = client.run({ source: "print(42)" });
      expect(spawned).toHaveLength(2);
      expect(client.workerSpawnCount).toBe(2);
      const w2 = spawned[1]!;
      const req2 = w2.posted[0] as PythonExecRequest;
      expect(req2.requestId).toBe(2);

      w2.emitMessage({
        version: WORKER_PROTOCOL_VERSION,
        kind: "python:run:result",
        requestId: req2.requestId,
        result: {
          exitStatus: "ok",
          stdout: "42\n",
          diagnostics: [],
          stepsExecuted: 5,
          trace: [],
          stagePackets: [],
          plotSvg: null,
          finalLocals: {},
        },
      } satisfies PythonExecResponse);

      const nextOutcome = await nextPromise;
      expect(nextOutcome.status).toBe("ok");
      if (nextOutcome.status === "ok") {
        expect(nextOutcome.value.stdout).toBe("42\n");
      }

      client.dispose();
      expect(w2.terminated).toBe(true);
    });

    it("keeps warm JavaLspWorkerClient alive on rapid keystrokes and drops out-of-order stale responses", async () => {
      const spawned: MockWorker[] = [];
      const client = new JavaLspWorkerClient({
        workerFactory: () => {
          const w = new MockWorker();
          spawned.push(w);
          return w;
        },
      });

      const p1 = client.analyze({ uri: "ws:///Main.java", source: "int a =" });
      const p2 = client.analyze({ uri: "ws:///Main.java", source: "int a = 1;" });

      // Warm LSP worker is NOT terminated on supersede (reuses stdlib cache).
      expect(spawned).toHaveLength(1);
      const w = spawned[0]!;
      expect(w.terminated).toBe(false);
      expect(w.posted).toHaveLength(2);

      const req1 = w.posted[0] as JavaLspRequest;
      const req2 = w.posted[1] as JavaLspRequest;
      expect(req1.requestId).toBe(1);
      expect(req2.requestId).toBe(2);

      // Earlier promise is immediately resolved as cancelled.
      expect(await p1).toEqual({ status: "cancelled" });

      // Late response for req1 arrives first — MUST be dropped.
      w.emitMessage({
        version: WORKER_PROTOCOL_VERSION,
        kind: "java-lsp:analyze:result",
        requestId: req1.requestId,
        result: {
          uri: "ws:///Main.java",
          source: "int a =",
          diagnostics: [],
          quickFixes: [],
          inlayHintsCount: 99,
        },
      } satisfies JavaLspResponse);

      // Response for req2 arrives — MUST resolve p2.
      w.emitMessage({
        version: WORKER_PROTOCOL_VERSION,
        kind: "java-lsp:analyze:result",
        requestId: req2.requestId,
        result: {
          uri: "ws:///Main.java",
          source: "int a = 1;",
          diagnostics: [],
          quickFixes: [],
          inlayHintsCount: 2,
        },
      } satisfies JavaLspResponse);

      const res2 = await p2;
      expect(res2.status).toBe("ok");
      if (res2.status === "ok") {
        expect(res2.value.inlayHintsCount).toBe(2);
      }

      client.dispose();
      expect(w.terminated).toBe(true);
      expect(await client.analyze({ uri: "ws:///Main.java", source: "x" })).toEqual({
        status: "cancelled",
      });
    });

    it("recovers cleanly after a worker error event by terminating and respawning", async () => {
      const spawned: MockWorker[] = [];
      const client = new JavaExecWorkerClient({
        workerFactory: () => {
          const w = new MockWorker();
          spawned.push(w);
          return w;
        },
      });

      const p1 = client.run({ source: "void main() {}" });
      spawned[0]!.emitError("Simulated worker crash");
      const res1 = await p1;
      expect(res1).toEqual({ status: "error", message: "Simulated worker crash" });
      expect(spawned[0]!.terminated).toBe(true);
      expect(client.hasActiveWorker).toBe(false);

      client.dispose();
    });

    it("supersedes stale complete() requests on rapid typing without cancelling concurrent hover()", async () => {
      const spawned: MockWorker[] = [];
      const client = new JavaLspWorkerClient({
        workerFactory: () => {
          const w = new MockWorker();
          spawned.push(w);
          return w;
        },
      });

      const comp1 = client.complete("q.", 2);
      const hover1 = client.hover("q.front()", 3);
      const comp2 = client.complete("q.en", 4);

      expect(spawned).toHaveLength(1);
      const w = spawned[0]!;
      expect(w.terminated).toBe(false);
      expect(w.posted).toHaveLength(3);

      const reqComp1 = w.posted[0] as JavaLspRequest;
      const reqHover1 = w.posted[1] as JavaLspRequest;
      const reqComp2 = w.posted[2] as JavaLspRequest;
      expect(reqComp1.kind).toBe("java-lsp:complete");
      expect(reqHover1.kind).toBe("java-lsp:hover");
      expect(reqComp2.kind).toBe("java-lsp:complete");

      // First complete() is superseded by comp2 immediately
      expect(await comp1).toEqual({ status: "cancelled" });

      // Stale response for comp1 is dropped
      w.emitMessage({
        version: WORKER_PROTOCOL_VERSION,
        kind: "java-lsp:complete:result",
        requestId: reqComp1.requestId,
        items: [],
      } satisfies JavaLspResponse);

      // Hover response still resolves cleanly (different lane)
      w.emitMessage({
        version: WORKER_PROTOCOL_VERSION,
        kind: "java-lsp:hover:result",
        requestId: reqHover1.requestId,
        hover: {
          span: { from: 2, to: 7 },
          signature: "String front()",
          typeName: "String",
          documentationDe: "Liefert das vorderste Element.",
        },
      } satisfies JavaLspResponse);

      // Latest complete() resolves cleanly
      w.emitMessage({
        version: WORKER_PROTOCOL_VERSION,
        kind: "java-lsp:complete:result",
        requestId: reqComp2.requestId,
        items: [
          {
            label: "enqueue",
            kind: "method",
            detail: "void enqueue(String pContent)",
            insertText: "enqueue(",
            documentationDe: "Hängt ein neues Element an.",
            score: 800,
          },
        ],
      } satisfies JavaLspResponse);

      const hoverRes = await hover1;
      expect(hoverRes.status).toBe("ok");
      if (hoverRes.status === "ok") {
        expect(hoverRes.value?.signature).toBe("String front()");
      }

      const comp2Res = await comp2;
      expect(comp2Res.status).toBe("ok");
      if (comp2Res.status === "ok") {
        expect(comp2Res.value).toHaveLength(1);
        expect(comp2Res.value[0]!.label).toBe("enqueue");
      }

      client.dispose();
    });

    it("supports signatureHelp() RPC via MockWorker", async () => {
      const spawned: MockWorker[] = [];
      const client = new JavaLspWorkerClient({
        workerFactory: () => {
          const w = new MockWorker();
          spawned.push(w);
          return w;
        },
      });

      const sigPromise = client.signatureHelp("q.enqueue(", 10);
      const w = spawned[0]!;
      const req = w.posted[0] as JavaLspRequest;
      expect(req.kind).toBe("java-lsp:signature-help");

      w.emitMessage({
        version: WORKER_PROTOCOL_VERSION,
        kind: "java-lsp:signature-help:result",
        requestId: req.requestId,
        signatureHelp: {
          signatures: [
            {
              label: "void enqueue(String pContent)",
              parameters: [
                { label: "String pContent", name: "pContent", typeName: "String" },
              ],
              documentationDe: "Hängt ein neues Element am hinteren Ende an.",
            },
          ],
          activeSignature: 0,
          activeParameter: 0,
        },
      } satisfies JavaLspResponse);

      const res = await sigPromise;
      expect(res.status).toBe("ok");
      if (res.status === "ok") {
        expect(res.value?.activeParameter).toBe(0);
        expect(res.value?.signatures[0]?.label).toBe("void enqueue(String pContent)");
      }

      client.dispose();
    });
  });

  describe("Graceful Node fallback (typeof Worker === 'undefined')", () => {
    it("executes Java code, Turtle stage output, and JUnit tests without Worker", async () => {
      expect(typeof Worker).toBe("undefined");
      const client = new JavaExecWorkerClient();

      const runRes = await client.run({
        source: `
          public class Main {
            public static void main(String[] args) {
              System.out.println("Hallo Worker");
              Turtle t = new Turtle();
              t.forward(50);
            }
          }
        `,
      });
      expect(runRes.status).toBe("ok");
      if (runRes.status === "ok") {
        expect(runRes.value.compiled).toBe(true);
        expect(runRes.value.exitStatus).toBe("ok");
        expect(runRes.value.stdout).toContain("Hallo Worker");
        expect(runRes.value.hasStageOutput).toBe(true);
        expect(runRes.value.stagePackets.length).toBeGreaterThan(0);
      }

      const junitRes = await client.runJUnit({
        source: `
          public class MathTest {
            @Test
            public void addsCorrectly() {
              Assertions.assertEquals(4, 2 + 2);
            }
          }
        `,
      });
      expect(junitRes.status).toBe("ok");
      if (junitRes.status === "ok") {
        expect(junitRes.value.compiled).toBe(true);
        expect(junitRes.value.passed).toBe(1);
        expect(junitRes.value.total).toBe(1);
      }

      expect(client.workerSpawnCount).toBe(0);
      client.dispose();
    });

    it("lets long Java runs finish and passes limits of an assignment on (#185)", async () => {
      const client = new JavaExecWorkerClient();
      const javaMain = (body: string): string =>
        `public class Main { public static void main(String[] args) { ${body} } }`;

      const long = await client.run({
        source: javaMain(
          "int n = 0; for (int i = 0; i < 2000000; i++) { n++; } System.out.println(n);",
        ),
      });
      expect(long).toMatchObject({
        status: "ok",
        value: { exitStatus: "ok", stdout: "2000000\n" },
      });

      const endless = javaMain("while (true) { }");
      expect(await client.run({ source: endless, limits: { timeLimitMs: 30 } })).toMatchObject({
        status: "ok",
        value: { exitStatus: "time_limit" },
      });
      expect(await client.run({ source: endless, limits: { stepBudget: 1000 } })).toMatchObject({
        status: "ok",
        value: { exitStatus: "step_limit", stepsExecuted: 1000 },
      });
      for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
        expect(resolveJavaRunLimits({ timeLimitMs: invalid, stepBudget: invalid })).toEqual(
          resolveJavaRunLimits(),
        );
      }
      expect(
        await client.run({ source: endless, limits: { timeLimitMs: 30, stepBudget: Number.NaN } }),
      ).toMatchObject({ status: "ok", value: { exitStatus: "time_limit" } });
      expect(
        await client.run({ source: endless, limits: { timeLimitMs: Number.NaN, stepBudget: 1000 } }),
      ).toMatchObject({ status: "ok", value: { exitStatus: "step_limit" } });
      expect(DEFAULT_JAVA_TIME_LIMIT_MS).toBe(CONTRACT_DEFAULT_JAVA_TIME_LIMIT_MS);
      client.dispose();
    }, 30_000);

    describe("memory of the Java stages (#185)", { timeout: 60_000 }, () => {
      const MIB = 1024 * 1024;

      const runMain = (body: string): JavaExecRunPayload => {
        const response = executeJavaRequest({
          version: WORKER_PROTOCOL_VERSION,
          kind: "java:run",
          requestId: 1,
          source: `public class Main { public static void main(String[] args) { ${body} } }`,
          timeLimitMs: 50_000,
        });
        if (response.kind !== "java:run:result") throw new Error(JSON.stringify(response));
        expect(response.result.diagnostics).toEqual([]);
        return response.result;
      };

      const imageBytes = (result: JavaExecRunPayload): number =>
        result.stagePackets
          .flatMap((packet) => packet.rasters ?? [])
          .reduce((sum, raster) => sum + raster.byteLength, 0);

      const textLength = (result: JavaExecRunPayload): number =>
        result.stagePackets
          .flatMap((packet) => packet.strings)
          .reduce((sum, text) => sum + text.length, 0);

      const expectTooMuch = (result: JavaExecRunPayload): void => {
        expect(result.exitStatus).toBe("trap");
        expect(result.trap?.message).toContain("zu viele Bilder, Diagramme oder Beschriftungen");
      };

      it("does not copy the images of a program stopped for creating too many", () => {
        const result = runMain("while (true) { PixelCanvas c = new PixelCanvas(1000, 1000); }");
        expectTooMuch(result);
        expect(imageBytes(result)).toBeLessThan(8 * MIB);
      });

      it("counts the images already shown", () => {
        const result = runMain(
          "PixelCanvas c = new PixelCanvas(1000, 1000); while (true) { c.fill(1, 2, 3); c.flush(); }",
        );
        expectTooMuch(result);
        expect(imageBytes(result)).toBeLessThan(512 * MIB);
      });

      it("shows every image of a program that did not call flush()", () => {
        const result = runMain(
          "for (int i = 0; i < 20; i++) { PixelCanvas c = new PixelCanvas(500, 500); }",
        );
        expect(result.exitStatus).toBe("ok");
        expect(imageBytes(result)).toBe(20 * 500 * 500 * 4);
      });

      it("does not silently leave out images at the end of a run", () => {
        const result = runMain(
          "for (int i = 0; i < 100; i++) { PixelCanvas c = new PixelCanvas(1000, 1000); }",
        );
        expectTooMuch(result);
        expect(imageBytes(result)).toBeLessThan(150 * MIB);
      });

      it.each([
        [
          "labels of series without points",
          `Plot p = new Plot("T", "x", "y"); double[] a = new double[0]; String big = "x".repeat(50000);
          for (int i = 0; i < 1000; i++) { p.line(a, a, big); }
          for (int i = 0; i < 6; i++) { p.show(); }`,
        ],
        [
          "titles and axis labels",
          `String big = "x".repeat(1000000);
          for (int i = 0; i < 60; i++) { new Plot(big, big, big).show(); }`,
        ],
        [
          "characters that need more room in the scene",
          `String big = String.valueOf((char) 1).repeat(1000000);
          for (int i = 0; i < 60; i++) { new Plot(big, "x", "y").show(); }`,
        ],
        [
          "many series without points or label",
          `Plot p = new Plot("T", "x", "y"); double[] a = new double[0];
          for (int i = 0; i < 20000; i++) { p.line(a, a, ""); }
          for (int i = 0; i < 400; i++) { p.show(); }`,
        ],
        [
          "texts of the turtle",
          `Turtle t = new Turtle(); String big = "x".repeat(2000000);
          for (int i = 0; i < 150; i++) { t.write(big + i); }`,
        ],
        [
          "labels in the grid world",
          `String big = "x".repeat(2000000);
          for (int i = 0; i < 150; i++) { GridWorld.setLabel(1, 1, big + i); }`,
        ],
      ])("counts %s", (_name, body) => {
        const result = runMain(body);
        expectTooMuch(result);
        expect(textLength(result)).toBeLessThan(256 * MIB);
      });
    });

    it("executes Python code & stage output without Worker", async () => {
      expect(typeof Worker).toBe("undefined");
      const client = new PythonExecWorkerClient();

      const res = await client.run({
        source: `
from werkstatt import Turtle
t = Turtle()
t.forward(40)
print("Py OK")
`,
        trace: true,
        fileName: "main.py",
      });
      expect(res.status).toBe("ok");
      if (res.status === "ok") {
        expect(res.value.exitStatus).toBe("ok");
        expect(res.value.stdout).toContain("Py OK");
        expect(res.value.stagePackets.length).toBeGreaterThan(0);
        expect(res.value.trace.length).toBeGreaterThan(0);
      }

      expect(client.workerSpawnCount).toBe(0);
      client.dispose();
    });

    it("hands project files to GridWorld.load in the Python worker", async () => {
      const client = new PythonExecWorkerClient();
      const level = {
        schema: "oide.gridworld.v1",
        cols: 2,
        rows: 2,
        cells: ["S.", ".G"],
        actors: [{ id: "bot", x: 0, y: 0, dir: "east" }],
      };
      const res = await client.run({
        source: 'from werkstatt import GridWorld\nprint(GridWorld.load("level.grid.json").robot().move())',
        files: { "level.grid.json": JSON.stringify(level) },
      });
      expect(res).toMatchObject({ status: "ok", value: { exitStatus: "ok", stdout: "True\n" } });
      client.dispose();
    });

    it("runs JavaLanguageService analysis & quick-fix validation without Worker", async () => {
      expect(typeof Worker).toBe("undefined");
      const client = new JavaLspWorkerClient();

      const res = await client.analyze({
        uri: "ws:///Main.java",
        source: `public class Main { public static void main(String[] args) { int x = 1; System.out.println(x); } }`,
      });
      expect(res.status).toBe("ok");
      if (res.status === "ok") {
        expect(res.value.diagnostics).toEqual([]);
        expect(res.value.uri).toBe("ws:///Main.java");
      }

      client.dispose();
    });

    it("runs real JavaLanguageService complete(), hover(), signatureHelp() and EditorLspProvider on NRW Queue<String>", async () => {
      expect(typeof Worker).toBe("undefined");
      const client = new JavaLspWorkerClient();

      // 1. Dot completion on generic NRW Queue<String>
      const compSource = [
        "public class Main {",
        "  public static void main(String[] args) {",
        "    Queue<String> q = new Queue<String>();",
        "    q.",
        "  }",
        "}",
      ].join("\n");
      const dotOffset = compSource.indexOf("q.") + 2;
      const compRes = await client.complete(compSource, dotOffset);
      expect(compRes.status).toBe("ok");
      if (compRes.status === "ok") {
        const labels = compRes.value.map((i) => i.label);
        expect(labels).toContain("enqueue");
        expect(labels).toContain("dequeue");
        expect(labels).toContain("front");
        expect(labels).toContain("isEmpty");
        const frontItem = compRes.value.find((i) => i.label === "front");
        expect(frontItem?.detail).toContain("String");
        expect(frontItem?.documentationDe).toContain("Warteschlange");
      }

      // 2. Hover on Queue<String>.front()
      const hoverSource = [
        "public class Main {",
        "  public static void main(String[] args) {",
        "    Queue<String> q = new Queue<String>();",
        "    String first = q.front();",
        "  }",
        "}",
      ].join("\n");
      const frontOffset = hoverSource.indexOf("front") + 2;
      const hoverRes = await client.hover(hoverSource, frontOffset);
      expect(hoverRes.status).toBe("ok");
      if (hoverRes.status === "ok") {
        expect(hoverRes.value).not.toBeNull();
        expect(hoverRes.value!.signature).toContain("String front()");
        expect(hoverRes.value!.documentationDe).toContain("Warteschlange");
      }

      // 3. Signature help inside q.enqueue(|
      const sigSource = [
        "public class Main {",
        "  public static void main(String[] args) {",
        "    Queue<String> q = new Queue<String>();",
        "    q.enqueue(",
        "  }",
        "}",
      ].join("\n");
      const sigOffset = sigSource.indexOf("q.enqueue(") + "q.enqueue(".length;
      const sigRes = await client.signatureHelp(sigSource, sigOffset);
      expect(sigRes.status).toBe("ok");
      if (sigRes.status === "ok") {
        expect(sigRes.value).not.toBeNull();
        expect(sigRes.value!.activeParameter).toBe(0);
        expect(sigRes.value!.signatures[0]?.label).toContain("enqueue(String");
      }

      // 4. createJavaLspEditorProvider adapter (enabled & disabled)
      const provider = createJavaLspEditorProvider(client, { enabled: true });
      const items = await provider.complete(compSource, dotOffset, false);
      expect(items.some((i) => i.label === "enqueue" && i.insertText === "enqueue(")).toBe(true);

      const hoverInfo = await provider.hover(hoverSource, frontOffset);
      expect(hoverInfo?.signature).toContain("String front()");
      expect(hoverInfo?.documentation).toContain("Warteschlange");

      const sigInfo = await provider.signatureHelp(sigSource, sigOffset);
      expect(sigInfo?.label).toContain("enqueue(String");
      expect(sigInfo?.activeParameter).toBe(0);
      expect(sigInfo?.parameters).toHaveLength(1);

      const disabledProvider = createJavaLspEditorProvider(client, { enabled: false });
      expect(await disabledProvider.complete(compSource, dotOffset, true)).toEqual([]);
      expect(await disabledProvider.hover(hoverSource, frontOffset)).toBeNull();
      expect(await disabledProvider.signatureHelp(sigSource, sigOffset)).toBeNull();

      client.dispose();
    });

    it("supports zero-SAB multi-prompt interactive stdin for Java Scanner(System.in) (#60)", async () => {
      const client = new JavaExecWorkerClient();
      const source = `
        import java.util.Scanner;
        public class Main {
          public static void main(String[] args) {
            Scanner sc = new Scanner(System.in);
            System.out.print("Name: ");
            String name = sc.nextLine();
            System.out.print("Alter: ");
            int alter = sc.nextInt();
            System.out.println("Hallo " + name + " (" + (alter + 1) + ")");
          }
        }
      `;

      // Pass 1: no stdin yet -> pauses awaiting first input
      const pass1 = await client.run({ source, stdinLines: [], interactiveInput: true });
      expect(pass1.status).toBe("ok");
      if (pass1.status === "ok") {
        expect(pass1.value.exitStatus).toBe("awaiting_input");
        expect(pass1.value.awaitingInput).toBe(true);
        expect(pass1.value.stdout).toContain("Name: ");
      }

      // Pass 2: first line supplied -> advances to second prompt
      const pass2 = await client.run({ source, stdinLines: ["Anna"], interactiveInput: true });
      expect(pass2.status).toBe("ok");
      if (pass2.status === "ok") {
        expect(pass2.value.exitStatus).toBe("awaiting_input");
        expect(pass2.value.awaitingInput).toBe(true);
        expect(pass2.value.stdout).toContain("Alter: ");
      }

      // Pass 3: both lines supplied -> completes deterministically
      const pass3 = await client.run({
        source,
        stdinLines: ["Anna", "16"],
        interactiveInput: true,
      });
      expect(pass3.status).toBe("ok");
      if (pass3.status === "ok") {
        expect(pass3.value.exitStatus).toBe("ok");
        expect(pass3.value.awaitingInput).toBeUndefined();
        expect(pass3.value.stdout).toContain("Hallo Anna (17)");
      }

      client.dispose();
    });

    it("supports zero-SAB multi-prompt interactive stdin for Python input() (#60)", async () => {
      const client = new PythonExecWorkerClient();
      const source = [
        'name = input("Name: ")',
        'alter = int(input("Alter: "))',
        'print(f"Hallo {name} ({alter + 1})")',
      ].join("\n");

      // Pass 1: pauses at first prompt
      const pass1 = await client.run({ source, stdinLines: [], interactiveInput: true });
      expect(pass1.status).toBe("ok");
      if (pass1.status === "ok") {
        expect(pass1.value.terminatedReason).toBe("awaiting_input");
        expect(pass1.value.awaitingInput).toBe(true);
        expect(pass1.value.inputPrompt).toBe("Name: ");
      }

      // Pass 2: pauses at second prompt
      const pass2 = await client.run({ source, stdinLines: ["Max"], interactiveInput: true });
      expect(pass2.status).toBe("ok");
      if (pass2.status === "ok") {
        expect(pass2.value.terminatedReason).toBe("awaiting_input");
        expect(pass2.value.awaitingInput).toBe(true);
        expect(pass2.value.inputPrompt).toBe("Alter: ");
      }

      // Pass 3: completes with both lines
      const pass3 = await client.run({
        source,
        stdinLines: ["Max", "14"],
        interactiveInput: true,
      });
      expect(pass3.status).toBe("ok");
      if (pass3.status === "ok") {
        expect(pass3.value.exitStatus).toBe("ok");
        expect(pass3.value.awaitingInput).toBeUndefined();
        expect(pass3.value.stdout).toContain("Hallo Max (15)");
      }

      client.dispose();
    });

    it("compiles, executes, tests, and provides cross-file LSP for multi-file Java projects (#68, #69)", async () => {
      const execClient = new JavaExecWorkerClient();
      const lspClient = new JavaLspWorkerClient();

      const personFile = {
        uri: "ws:///Person.java",
        source: [
          "public class Person {",
          "  private String name;",
          "  public Person(String name) { this.name = name; }",
          "  public String greet() { return \"Hi \" + this.name; }",
          "}",
        ].join("\n"),
      };

      const mainSource = [
        "public class Main {",
        "  public static void main(String[] args) {",
        "    Person p = new Person(\"Ada\");",
        "    System.out.println(p.greet());",
        "  }",
        "}",
      ].join("\n");

      // Multi-file execution
      const runRes = await execClient.run({
        uri: "ws:///Main.java",
        source: mainSource,
        extraFiles: [personFile],
      });
      expect(runRes.status).toBe("ok");
      if (runRes.status === "ok") {
        expect(runRes.value.compiled).toBe(true);
        expect(runRes.value.exitStatus).toBe("ok");
        expect(runRes.value.stdout).toContain("Hi Ada");
      }

      // Multi-file JUnit test
      const junitSource = [
        "public class PersonTest {",
        "  @Test",
        "  public void greetsCorrectly() {",
        "    Person p = new Person(\"Ada\");",
        "    Assertions.assertEquals(\"Hi Ada\", p.greet());",
        "  }",
        "}",
      ].join("\n");
      const junitRes = await execClient.runJUnit({
        uri: "ws:///PersonTest.java",
        source: junitSource,
        extraFiles: [personFile],
      });
      expect(junitRes.status).toBe("ok");
      if (junitRes.status === "ok") {
        expect(junitRes.value.compiled).toBe(true);
        expect(junitRes.value.passed).toBe(1);
      }

      // Cross-file LSP completion via createJavaLspEditorProvider with getExtraFiles
      const compSource = [
        "public class Main {",
        "  public static void main(String[] args) {",
        "    Person p = new Person(\"Ada\");",
        "    p.",
        "  }",
        "}",
      ].join("\n");
      const dotOffset = compSource.indexOf("p.") + 2;
      const provider = createJavaLspEditorProvider(lspClient, {
        enabled: true,
        getUri: () => "ws:///Main.java",
        getExtraFiles: () => [personFile],
      });
      const completions = await provider.complete(compSource, dotOffset, false);
      expect(completions.some((item) => item.label === "greet")).toBe(true);

      // Cross-file LSP diagnostics (no unknown-type error for Person)
      const diagRes = await lspClient.analyze({
        uri: "ws:///Main.java",
        source: mainSource,
        extraFiles: [personFile],
      });
      expect(diagRes.status).toBe("ok");
      if (diagRes.status === "ok") {
        expect(diagRes.value.diagnostics).toEqual([]);
      }

      execClient.dispose();
      lspClient.dispose();
    });
  });

  describe("Protocol helpers", () => {
    it("deduplicates shared ArrayBuffers in collectStagePacketTransferables", () => {
      const sharedBuf = new ArrayBuffer(16);
      const rasterBuf = new ArrayBuffer(8);
      const packetA: CommandBatchPacket = {
        kind: "stage:batch",
        runId: 1,
        mode: StageMode.Turtle,
        startSeq: 0,
        endSeq: 1,
        ops: new Int32Array(sharedBuf, 0, 2),
        floats: new Float32Array(sharedBuf, 8, 2),
        strings: [],
        anchors: [],
        rasters: [rasterBuf, rasterBuf],
        usedInputsMask: 0,
      };
      const transferables = collectStagePacketTransferables([packetA, packetA]);
      expect(transferables).toHaveLength(2);
      expect(transferables).toContain(sharedBuf);
      expect(transferables).toContain(rasterBuf);
    });

    it("formats elapsed milliseconds in German notation", () => {
      expect(formatElapsedDe(0)).toBe("0,0 s");
      expect(formatElapsedDe(150)).toBe("0,2 s");
      expect(formatElapsedDe(2430)).toBe("2,4 s");
    });
  });
});

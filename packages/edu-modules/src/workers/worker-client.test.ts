import { describe, expect, it } from "vitest";
import { StageMode, type CommandBatchPacket } from "@oide/contracts/stage-protocol";
import {
  collectStagePacketTransferables,
  formatElapsedDe,
  WORKER_PROTOCOL_VERSION,
  type JavaExecRequest,
  type JavaExecResponse,
  type JavaLspRequest,
  type JavaLspResponse,
  type PythonExecRequest,
  type PythonExecResponse,
  type WorkerLike,
} from "./protocol.js";
import {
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

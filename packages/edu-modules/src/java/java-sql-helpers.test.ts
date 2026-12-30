import { afterEach, describe, expect, it, vi } from "vitest";
import {
  JAVA_STARTER_EXAMPLES,
  NRW_SCHULBIBLIOTHEK_DEFAULT_TEST_SQL,
  NRW_SCHULBIBLIOTHEK_SEED_SQL,
} from "./examples.js";
import {
  buildDefaultTestSqlForSchema,
  canApplyStarterExampleDatabase,
  cancelJavaWorkerIfBusy,
  extractDatabaseFromProjectFiles,
  filterVisibleJavaStarterExamples,
  formatJavaDatabaseStatusDe,
  isJavaDatabasePanelBusy,
  JavaDbInspectScheduler,
  readForSession,
  resolveEffectiveJavaDatabase,
  shouldShowJavaDatabaseTab,
  SQL_SEED_EDIT_DEBOUNCE_MS,
  toWorkerJavaDatabaseConfig,
} from "./java-sql-helpers.js";
import {
  WORKER_PROTOCOL_VERSION,
  type JavaExecRequest,
  type JavaExecResponse,
  type WorkerLike,
} from "../workers/protocol.js";
import { JavaExecWorkerClient } from "../workers/worker-client.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("JavaWorkspaceView Datenbank & SQL helpers (#163)", () => {
  it("extracts schema.sql and seed.sql deterministically while ignoring hidden files", () => {
    const db = extractDatabaseFromProjectFiles([
      { path: "Main.java", content: "public class Main {}" },
      {
        path: "seed.sql",
        content: "INSERT INTO kurs VALUES (1, 'Q1-IF');",
      },
      {
        path: "db/schema.sql",
        content: "CREATE TABLE kurs (id INTEGER PRIMARY KEY, name TEXT);",
      },
      {
        path: "hidden.sql",
        content: "DROP TABLE kurs;",
        isHiddenTest: true,
      },
    ]);

    expect(db).not.toBeNull();
    expect(db!.schemaSql).toContain("CREATE TABLE kurs");
    expect(db!.seedSql).toContain("INSERT INTO kurs");
    expect(db!.seedSql).not.toContain("DROP TABLE");
  });

  it("returns null when projectFiles contains no non-empty .sql files", () => {
    expect(
      extractDatabaseFromProjectFiles([
        { path: "Main.java", content: "public class Main {}" },
        { path: "empty.sql", content: "   \n  " },
      ]),
    ).toBeNull();
  });

  it("resolves effective database priority: prop > projectFiles > activeExample > sqlModeEnabled > null", () => {
    const propDb = { seedSql: "CREATE TABLE a (id INT);", labelDe: "Aufgabe" };
    const exampleDb = { seedSql: "CREATE TABLE ex (id INT);", labelDe: "Beispiel" };
    const files = [{ path: "seed.sql", content: "CREATE TABLE f (id INT);" }];

    expect(
      resolveEffectiveJavaDatabase({
        propDatabase: propDb,
        projectFiles: files,
        activeExampleDatabase: exampleDb,
        sqlModeEnabled: true,
      }),
    ).toBe(propDb);

    expect(
      resolveEffectiveJavaDatabase({
        projectFiles: files,
        activeExampleDatabase: exampleDb,
        sqlModeEnabled: true,
      })?.seedSql,
    ).toContain("CREATE TABLE f");

    expect(
      resolveEffectiveJavaDatabase({
        activeExampleDatabase: exampleDb,
        sqlModeEnabled: true,
      }),
    ).toBe(exampleDb);

    const toggled = resolveEffectiveJavaDatabase({
      sqlModeEnabled: true,
    });
    expect(toggled?.seedSql).toBe(NRW_SCHULBIBLIOTHEK_SEED_SQL);
    expect(toggled?.defaultTestSql).toBe(NRW_SCHULBIBLIOTHEK_DEFAULT_TEST_SQL);
    expect(shouldShowJavaDatabaseTab(toggled)).toBe(true);

    const none = resolveEffectiveJavaDatabase({ sqlModeEnabled: false });
    expect(none).toBeNull();
    expect(shouldShowJavaDatabaseTab(none)).toBe(false);
  });

  it("formats German database status summaries and builds fallback test SQL", () => {
    expect(formatJavaDatabaseStatusDe(null)).toBe("Datenbank wird geladen…");
    expect(
      formatJavaDatabaseStatusDe({
        schema: { tables: [] },
        tables: [],
        mutated: false,
        seedError: "Seed-SQL-Fehler: near x",
      }),
    ).toBe("Seed-SQL-Fehler");
    expect(
      formatJavaDatabaseStatusDe({
        schema: {
          tables: [{ name: "buecher", columns: [], foreignKeys: [], indexes: [] }],
        },
        tables: [],
        mutated: false,
      }),
    ).toBe("1 Tabelle · Ausgangszustand");
    expect(
      formatJavaDatabaseStatusDe({
        schema: {
          tables: [
            { name: "autoren", columns: [], foreignKeys: [], indexes: [] },
            { name: "buecher", columns: [], foreignKeys: [], indexes: [] },
          ],
        },
        tables: [],
        mutated: true,
      }),
    ).toBe("2 Tabellen · Geändert");
    expect(
      formatJavaDatabaseStatusDe(
        {
          schema: {
            tables: [{ name: "buecher", columns: [], foreignKeys: [], indexes: [] }],
          },
          tables: [],
          mutated: false,
        },
        true,
      ),
    ).toBe("1 Tabelle · Nur Lesen");

    expect(
      buildDefaultTestSqlForSchema({
        tables: [{ name: "buecher", columns: [], foreignKeys: [], indexes: [] }],
      }),
    ).toBe('SELECT * FROM "buecher" LIMIT 20;');

    const workerCfg = toWorkerJavaDatabaseConfig(
      {
        schemaSql: "CREATE TABLE t (id INT);",
        seedSql: "INSERT INTO t VALUES (1);",
        readOnly: true,
      },
      "ws-2::1",
    );
    expect(workerCfg).toEqual({
      schemaSql: "CREATE TABLE t (id INT);",
      seedSql: "INSERT INTO t VALUES (1);",
      readOnly: true,
      sessionId: "ws-2::1",
    });
  });

  it("exposes the NRW-KLP Schulbibliothek starter example with SQL seed and DatabaseConnector usage", () => {
    const example = JAVA_STARTER_EXAMPLES.find((e) => e.id === "nrw-schulbibliothek-db");
    expect(example).toBeDefined();
    expect(example!.labelDe).toContain("Schulbibliothek");
    expect(example!.databaseSeedSql).toContain("CREATE TABLE buecher");
    expect(example!.source).toContain("new DatabaseConnector");
    expect(example!.source).toContain("getCurrentQueryResult()");
    expect(example!.source).toContain("getColumnNames()");
    expect(example!.source).toContain("getData()");
    expect(example!.source).toContain("getErrorMessage()");
    expect(example!.source).toContain("INSERT INTO ausleihen");
  });

  it("debounces seed.sql edits and never interrupts an active Java run or spawns a worker per keystroke (#163)", async () => {
    vi.useFakeTimers();

    const listeners = new Set<(event: MessageEvent<unknown>) => void>();
    const posted: JavaExecRequest[] = [];
    let terminateCount = 0;
    let pendingRunResolve: (() => void) | null = null;

    const createMockWorker = (): WorkerLike => ({
      postMessage(msg) {
        const req = msg as JavaExecRequest;
        posted.push(req);
        if (req.kind === "java:db:inspect") {
          const response: JavaExecResponse = {
            version: WORKER_PROTOCOL_VERSION,
            kind: "java:db:snapshot",
            requestId: req.requestId,
            snapshot: { schema: { tables: [] }, tables: [], mutated: false },
          };
          for (const listener of listeners) {
            listener({ data: response } as MessageEvent<unknown>);
          }
          return;
        }
        if (req.kind === "java:run") {
          pendingRunResolve = () => {
            const response: JavaExecResponse = {
              version: WORKER_PROTOCOL_VERSION,
              kind: "java:run:result",
              requestId: req.requestId,
              result: {
                compiled: true,
                diagnostics: [],
                stdout: "ok\n",
                stderr: "",
                exitStatus: "ok",
                stepsExecuted: 5,
                stagePackets: [],
                hasStageOutput: false,
                databaseSnapshot: { schema: { tables: [] }, tables: [], mutated: false },
                databaseStatements: [],
              },
            };
            for (const listener of listeners) {
              listener({ data: response } as MessageEvent<unknown>);
            }
          };
        }
      },
      terminate() {
        terminateCount += 1;
      },
      addEventListener(type, listener) {
        if (type === "message") {
          listeners.add(listener as (event: MessageEvent<unknown>) => void);
        }
      },
      removeEventListener(type, listener) {
        if (type === "message") {
          listeners.delete(listener as (event: MessageEvent<unknown>) => void);
        }
      },
    });

    const client = new JavaExecWorkerClient({ workerFactory: createMockWorker });
    const inspectedKeys: string[] = [];
    const scheduler = new JavaDbInspectScheduler({
      onInspect: (seedKey, cfg) => {
        inspectedKeys.push(seedKey);
        void client.inspectDatabase(cfg);
      },
    });

    try {
      // 1. Initial activation (null -> active) fires immediately once
      scheduler.sync("seed-v1", { seedSql: "CREATE TABLE t (id INT);" }, false);
      expect(inspectedKeys).toEqual(["seed-v1"]);
      expect(client.workerSpawnCount).toBe(1);
      expect(terminateCount).toBe(0);

      // 2. Rapid typing in seed.sql (5 edits, 50ms apart) must NOT spawn per keystroke!
      for (let i = 2; i <= 6; i += 1) {
        scheduler.sync(
          `seed-v${i}`,
          { seedSql: `CREATE TABLE t (id INT); -- edit ${i}` },
          false,
        );
        vi.advanceTimersByTime(50);
      }
      expect(inspectedKeys).toEqual(["seed-v1"]);
      expect(client.workerSpawnCount).toBe(1);
      expect(terminateCount).toBe(0);

      // After debounce interval elapses, ONLY the final version is inspected
      vi.advanceTimersByTime(SQL_SEED_EDIT_DEBOUNCE_MS);
      expect(inspectedKeys).toEqual(["seed-v1", "seed-v6"]);
      expect(client.workerSpawnCount).toBe(1);
      expect(terminateCount).toBe(0);

      // 3. While a Java run is active (isRunning === true), typing in seed.sql MUST NOT
      //    call inspectDatabase or terminate the running worker!
      const runPromise = client.run({
        source: "public class Main { public static void main(String[] a) {} }",
        database: { seedSql: "CREATE TABLE t (id INT); -- edit 6" },
      });
      scheduler.sync("seed-v7", { seedSql: "CREATE TABLE t (id INT); -- edit 7" }, true);
      vi.advanceTimersByTime(SQL_SEED_EDIT_DEBOUNCE_MS * 3);
      expect(inspectedKeys).toEqual(["seed-v1", "seed-v6"]);
      expect(terminateCount).toBe(0);

      // Finish the in-flight Java run cleanly (never cancelled!)
      pendingRunResolve!();
      const runOutcome = await runPromise;
      expect(runOutcome.status).toBe("ok");
      scheduler.markSynced("seed-v6");

      // 4. Once idle (isRunning === false), the deferred edit seed-v7 syncs after debounce
      scheduler.sync("seed-v7", { seedSql: "CREATE TABLE t (id INT); -- edit 7" }, false);
      expect(inspectedKeys).toEqual(["seed-v1", "seed-v6"]);
      vi.advanceTimersByTime(SQL_SEED_EDIT_DEBOUNCE_MS);
      expect(inspectedKeys).toEqual(["seed-v1", "seed-v6", "seed-v7"]);
      expect(terminateCount).toBe(0);
      expect(client.workerSpawnCount).toBe(1);
      expect(posted.filter((m) => m.kind === "java:db:inspect")).toHaveLength(3);

      // 5. Executing Test-SQL or Reset within the debounce window cancels pending onInspect
      //    and marks the seed synced so no stale onInspect wipes the query result or kills the worker (#163)
      scheduler.sync("seed-v8", { seedSql: "CREATE TABLE t (id INT); -- edit 8" }, false);
      vi.advanceTimersByTime(100);
      scheduler.cancelPending();
      scheduler.markSynced("seed-v8");
      vi.advanceTimersByTime(SQL_SEED_EDIT_DEBOUNCE_MS * 3);
      expect(inspectedKeys).toEqual(["seed-v1", "seed-v6", "seed-v7"]);
      expect(terminateCount).toBe(0);
      expect(client.workerSpawnCount).toBe(1);
    } finally {
      scheduler.reset();
      client.dispose();
    }
  });

  it("cancelJavaWorkerIfBusy preserves idle worker live DB state (e.g. debugger start) and only cancels in-flight runs (#163)", async () => {
    const listeners = new Set<(event: MessageEvent<unknown>) => void>();
    let terminateCount = 0;
    let resolveInFlight: (() => void) | null = null;

    const createMockWorker = (): WorkerLike => ({
      postMessage(msg) {
        const req = msg as JavaExecRequest;
        if (req.kind === "java:db:inspect") {
          const response: JavaExecResponse = {
            version: WORKER_PROTOCOL_VERSION,
            kind: "java:db:snapshot",
            requestId: req.requestId,
            snapshot: { schema: { tables: [] }, tables: [], mutated: false },
          };
          for (const listener of listeners) {
            listener({ data: response } as MessageEvent<unknown>);
          }
          return;
        }
        if (req.kind === "java:run") {
          resolveInFlight = () => {
            const response: JavaExecResponse = {
              version: WORKER_PROTOCOL_VERSION,
              kind: "java:run:result",
              requestId: req.requestId,
              result: {
                compiled: true,
                diagnostics: [],
                stdout: "ok\n",
                stderr: "",
                exitStatus: "ok",
                stepsExecuted: 3,
                stagePackets: [],
                hasStageOutput: false,
                databaseSnapshot: { schema: { tables: [] }, tables: [], mutated: true },
                databaseStatements: [],
              },
            };
            for (const listener of listeners) {
              listener({ data: response } as MessageEvent<unknown>);
            }
          };
        }
      },
      terminate() {
        terminateCount += 1;
      },
      addEventListener(type, listener) {
        if (type === "message") {
          listeners.add(listener as (event: MessageEvent<unknown>) => void);
        }
      },
      removeEventListener(type, listener) {
        if (type === "message") {
          listeners.delete(listener as (event: MessageEvent<unknown>) => void);
        }
      },
    });

    const client = new JavaExecWorkerClient({ workerFactory: createMockWorker });
    try {
      // Complete a mutating run -> worker is active (`hasActiveWorker === true`) and idle (`isBusy === false`)
      const run1 = client.run({
        source: "public class Main { public static void main(String[] a) {} }",
        database: { seedSql: "CREATE TABLE t (id INT);" },
      });
      expect(client.isBusy).toBe(true);
      resolveInFlight!();
      const res1 = await run1;
      expect(res1.status).toBe("ok");
      expect(client.isBusy).toBe(false);
      expect(client.hasActiveWorker).toBe(true);

      // Starting debugger or loading an example while idle MUST NOT terminate the worker or wipe live DB!
      expect(cancelJavaWorkerIfBusy(client)).toBe(false);
      expect(terminateCount).toBe(0);
      expect(client.hasActiveWorker).toBe(true);
      expect(client.workerSpawnCount).toBe(1);

      // If a run IS actually in flight (`isBusy === true`), cancelling MUST terminate and signal resync!
      const run2 = client.run({
        source: "public class Main { public static void main(String[] a) { while(true){} } }",
        database: { seedSql: "CREATE TABLE t (id INT);" },
      });
      expect(client.isBusy).toBe(true);
      expect(cancelJavaWorkerIfBusy(client)).toBe(true);
      expect(terminateCount).toBe(1);
      expect(client.hasActiveWorker).toBe(false);
      const res2 = await run2;
      expect(res2.status).toBe("cancelled");

      // Subsequent snapshot resync transparently spawns a fresh worker from seed
      const resync = await client.inspectDatabase({ seedSql: "CREATE TABLE t (id INT);" });
      expect(resync.status).toBe("ok");
      if (resync.status === "ok") {
        expect(resync.value.mutated).toBe(false);
      }
      expect(client.workerSpawnCount).toBe(2);
    } finally {
      client.dispose();
    }
  });

  it("enforces starter-example DB policy in examMode and when a taskDatabase is active (#163)", () => {
    // Normal free workspace without task DB: all starter examples including Schulbibliothek DB are offered
    const freeList = filterVisibleJavaStarterExamples(JAVA_STARTER_EXAMPLES, {
      examMode: false,
      hasTaskDatabase: false,
    });
    expect(freeList.some((e) => e.id === "nrw-schulbibliothek-db")).toBe(true);
    expect(canApplyStarterExampleDatabase({ examMode: false, hasTaskDatabase: false })).toBe(true);

    // Assignment with taskDatabase: DB starter examples are filtered out and example DB updates blocked
    const taskDbList = filterVisibleJavaStarterExamples(JAVA_STARTER_EXAMPLES, {
      examMode: false,
      hasTaskDatabase: true,
    });
    expect(taskDbList.length).toBeGreaterThan(0);
    expect(taskDbList.some((e) => e.databaseSeedSql !== undefined)).toBe(false);
    expect(canApplyStarterExampleDatabase({ examMode: false, hasTaskDatabase: true })).toBe(false);

    // Exam mode: starter examples completely hidden and example DB updates strictly blocked
    expect(
      filterVisibleJavaStarterExamples(JAVA_STARTER_EXAMPLES, {
        examMode: true,
        hasTaskDatabase: false,
      }),
    ).toEqual([]);
    expect(canApplyStarterExampleDatabase({ examMode: true, hasTaskDatabase: false })).toBe(false);
    expect(canApplyStarterExampleDatabase({ examMode: true, hasTaskDatabase: true })).toBe(false);
  });

  it("drops session-scoped sqlMode/exampleDB synchronously on sessionKey switch so ws-B triggers zero stale inspects (#163)", () => {
    const inspected: string[] = [];
    const scheduler = new JavaDbInspectScheduler({
      onInspect: (seedKey) => {
        inspected.push(seedKey);
      },
    });

    try {
      // Session A has sqlModeEnabled = true and activeExampleDatabase set
      const scopedSqlMode = { sessionKey: "ws-A", value: true };
      const scopedExampleDb = {
        sessionKey: "ws-A",
        value: { seedSql: NRW_SCHULBIBLIOTHEK_SEED_SQL, labelDe: "Schulbibliothek" },
      };

      const dbA = resolveEffectiveJavaDatabase({
        activeExampleDatabase: readForSession(scopedExampleDb, "ws-A", null),
        sqlModeEnabled: readForSession(scopedSqlMode, "ws-A", false),
      });
      expect(dbA).not.toBeNull();
      scheduler.sync("ws-A::0", toWorkerJavaDatabaseConfig(dbA!, "ws-A::0"), false);
      expect(inspected).toEqual(["ws-A::0"]);

      // On the VERY FIRST render after switching to ws-B (no taskDatabase), before any reset
      // effect commits, readForSession immediately evaluates to false / null -> ZERO inspect for ws-B!
      const dbB = resolveEffectiveJavaDatabase({
        activeExampleDatabase: readForSession(scopedExampleDb, "ws-B", null),
        sqlModeEnabled: readForSession(scopedSqlMode, "ws-B", false),
      });
      expect(dbB).toBeNull();
      scheduler.sync(null, undefined, false);
      expect(inspected).toEqual(["ws-A::0"]);
    } finally {
      scheduler.reset();
    }
  });

  it("keeps debugDbLoading separate from worker dbBusy and cancels in-flight runs/debug loads on workspace reset (#163)", async () => {
    // Independent busy flags: finishing debugDbLoading must NEVER clear an active worker dbBusy state
    expect(
      isJavaDatabasePanelBusy({ dbBusy: true, debugDbLoading: true, isRunning: false }),
    ).toBe(true);
    expect(
      isJavaDatabasePanelBusy({ dbBusy: true, debugDbLoading: false, isRunning: false }),
    ).toBe(true);
    expect(
      isJavaDatabasePanelBusy({ dbBusy: false, debugDbLoading: true, isRunning: false }),
    ).toBe(true);
    expect(
      isJavaDatabasePanelBusy({ dbBusy: false, debugDbLoading: false, isRunning: true }),
    ).toBe(true);
    expect(
      isJavaDatabasePanelBusy({ dbBusy: false, debugDbLoading: false, isRunning: false }),
    ).toBe(false);

    // Simulate an in-flight worker run AND an in-flight async debug DB load interrupted by a session reset
    const listeners = new Set<(event: MessageEvent<unknown>) => void>();
    let terminated = 0;
    const client = new JavaExecWorkerClient({
      workerFactory: (): WorkerLike => ({
        postMessage() {},
        terminate() {
          terminated += 1;
        },
        addEventListener(type, listener) {
          if (type === "message") {
            listeners.add(listener as (event: MessageEvent<unknown>) => void);
          }
        },
        removeEventListener(type, listener) {
          if (type === "message") {
            listeners.delete(listener as (event: MessageEvent<unknown>) => void);
          }
        },
      }),
    });

    try {
      let activeRunToken = 0;
      let dbBusy = true; // e.g. worker inspectDatabase in flight
      let debugDbLoading = false;
      let disposedStaleDebugSession = false;

      // Start an in-flight run and an async debug DB load bound to token 1
      const inFlightRun = client.run({
        source: "public class Main { public static void main(String[] a) {} }",
      });
      const debugToken = ++activeRunToken;
      debugDbLoading = true;

      // Workspace switch reset bumps activeRunToken, cancels busy worker, and clears debugDbLoading
      activeRunToken += 1;
      expect(cancelJavaWorkerIfBusy(client)).toBe(true);
      expect(terminated).toBe(1);
      debugDbLoading = false;
      expect((await inFlightRun).status).toBe("cancelled");

      // Late resolution of the superseded debug DB load disposes itself and leaves dbBusy untouched
      if (activeRunToken !== debugToken) {
        disposedStaleDebugSession = true;
      } else {
        debugDbLoading = false;
      }
      expect(disposedStaleDebugSession).toBe(true);
      expect(dbBusy).toBe(true);
      expect(
        isJavaDatabasePanelBusy({ dbBusy, debugDbLoading, isRunning: false }),
      ).toBe(true);
    } finally {
      client.dispose();
    }
  });
});

import { describe, expect, it } from "vitest";
import {
  JAVA_STARTER_EXAMPLES,
  NRW_SCHULBIBLIOTHEK_DEFAULT_TEST_SQL,
  NRW_SCHULBIBLIOTHEK_SEED_SQL,
} from "./examples.js";
import {
  buildDefaultTestSqlForSchema,
  extractDatabaseFromProjectFiles,
  formatJavaDatabaseStatusDe,
  resolveEffectiveJavaDatabase,
  shouldShowJavaDatabaseTab,
  toWorkerJavaDatabaseConfig,
} from "./java-sql-helpers.js";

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

    const workerCfg = toWorkerJavaDatabaseConfig({
      schemaSql: "CREATE TABLE t (id INT);",
      seedSql: "INSERT INTO t VALUES (1);",
      readOnly: true,
    });
    expect(workerCfg).toEqual({
      schemaSql: "CREATE TABLE t (id INT);",
      seedSql: "INSERT INTO t VALUES (1);",
      readOnly: true,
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
});

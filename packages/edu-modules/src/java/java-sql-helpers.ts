/**
 * Pure, zero-DOM, zero-storage helpers for the combined „Datenbank & SQL“ tab
 * in `JavaWorkspaceView` (NRW-KLP Q1/Q2, Issue #163).
 */

import type { ErSchemaModel } from "@oide/sql-engine/schema";
import type { JavaDatabaseConfig, JavaDatabaseSnapshot } from "../workers/protocol.js";
import {
  NRW_SCHULBIBLIOTHEK_DEFAULT_TEST_SQL,
  NRW_SCHULBIBLIOTHEK_SEED_SQL,
} from "./examples.js";
import type { JavaProjectFile } from "./JavaWorkspaceView.js";

export interface JavaWorkspaceDatabaseConfig {
  readonly schemaSql?: string;
  readonly seedSql: string;
  readonly readOnly?: boolean;
  readonly labelDe?: string;
  readonly defaultTestSql?: string;
}

function fileBasenameLower(path: string): string {
  const normalized = path.replaceAll("\\", "/").toLowerCase();
  const slashIdx = normalized.lastIndexOf("/");
  return slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
}

/**
 * Extracts a live SQLite database configuration from visible `.sql` files in a
 * Java project (`schema.sql`, `seed.sql`, or other `*.sql` files).
 * Strictly ignores `isHiddenTest === true` files.
 */
export function extractDatabaseFromProjectFiles(
  projectFiles: readonly Pick<JavaProjectFile, "path" | "content" | "isHiddenTest">[] | undefined,
): JavaWorkspaceDatabaseConfig | null {
  if (projectFiles === undefined || projectFiles.length === 0) {
    return null;
  }

  const sqlFiles = projectFiles
    .filter((f) => f.isHiddenTest !== true && f.path.toLowerCase().endsWith(".sql"))
    .sort((a, b) => a.path.localeCompare(b.path));

  if (sqlFiles.length === 0) {
    return null;
  }

  const schemaParts: string[] = [];
  const seedParts: string[] = [];
  const otherParts: string[] = [];

  for (const file of sqlFiles) {
    const trimmed = file.content.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const base = fileBasenameLower(file.path);
    if (base === "schema.sql") {
      schemaParts.push(trimmed);
    } else if (base === "seed.sql") {
      seedParts.push(trimmed);
    } else {
      otherParts.push(trimmed);
    }
  }

  const combinedSchema = schemaParts.join("\n\n");
  const combinedSeed = [...seedParts, ...otherParts].join("\n\n");

  if (combinedSchema.length === 0 && combinedSeed.length === 0) {
    return null;
  }

  const labelDe =
    sqlFiles.length === 1
      ? sqlFiles[0]!.path
      : sqlFiles.map((f) => f.path).join(" + ");

  return {
    ...(combinedSchema.length > 0 ? { schemaSql: combinedSchema } : {}),
    seedSql: combinedSeed,
    labelDe,
  };
}

export interface ResolveJavaDatabaseInput {
  readonly propDatabase?: JavaWorkspaceDatabaseConfig;
  readonly projectFiles?: readonly Pick<JavaProjectFile, "path" | "content" | "isHiddenTest">[];
  readonly activeExampleDatabase?: JavaWorkspaceDatabaseConfig | null;
  readonly sqlModeEnabled: boolean;
}

/**
 * Resolves the active Java + SQL database configuration with deterministic priority:
 * 1. Explicit `database` prop (from assignment / course runtime config)
 * 2. `.sql` files in `projectFiles` (`schema.sql` / `seed.sql`)
 * 3. Loaded Java + SQL starter example
 * 4. User-toggled „Java + SQL“ mode (uses built-in NRW Schulbibliothek seed)
 */
export function resolveEffectiveJavaDatabase(
  input: ResolveJavaDatabaseInput,
): JavaWorkspaceDatabaseConfig | null {
  if (
    input.propDatabase !== undefined &&
    (input.propDatabase.seedSql.trim().length > 0 ||
      (input.propDatabase.schemaSql?.trim().length ?? 0) > 0)
  ) {
    return input.propDatabase;
  }

  const fromFiles = extractDatabaseFromProjectFiles(input.projectFiles);
  if (fromFiles !== null) {
    return fromFiles;
  }

  if (input.activeExampleDatabase !== undefined && input.activeExampleDatabase !== null) {
    return input.activeExampleDatabase;
  }

  if (input.sqlModeEnabled) {
    return {
      seedSql: NRW_SCHULBIBLIOTHEK_SEED_SQL,
      labelDe: "Schulbibliothek (NRW Q1/Q2)",
      defaultTestSql: NRW_SCHULBIBLIOTHEK_DEFAULT_TEST_SQL,
    };
  }

  return null;
}

/** Whether the combined „Datenbank & SQL“ tab should appear in Zone D. */
export function shouldShowJavaDatabaseTab(
  effectiveDatabase: JavaWorkspaceDatabaseConfig | null,
): boolean {
  return effectiveDatabase !== null;
}

/** Converts a workspace database config into the structured-cloneable worker payload. */
export function toWorkerJavaDatabaseConfig(
  db: JavaWorkspaceDatabaseConfig,
): JavaDatabaseConfig {
  return {
    ...(db.schemaSql !== undefined ? { schemaSql: db.schemaSql } : {}),
    seedSql: db.seedSql,
    ...(db.readOnly !== undefined ? { readOnly: db.readOnly } : {}),
  };
}

/** Builds a concise German status summary for the „Datenbank & SQL“ tab header. */
export function formatJavaDatabaseStatusDe(
  snapshot: JavaDatabaseSnapshot | null,
  readOnly = false,
): string {
  if (snapshot === null) {
    return "Datenbank wird geladen…";
  }
  if (snapshot.seedError !== undefined) {
    return "Seed-SQL-Fehler";
  }
  const count = snapshot.schema.tables.length;
  const tableWord = count === 1 ? "Tabelle" : "Tabellen";
  if (readOnly) {
    return `${count} ${tableWord} · Nur Lesen`;
  }
  return snapshot.mutated
    ? `${count} ${tableWord} · Geändert`
    : `${count} ${tableWord} · Ausgangszustand`;
}

/** Builds a sensible default `SELECT` test query for the first table in a schema. */
export function buildDefaultTestSqlForSchema(schema: ErSchemaModel): string {
  const firstTable = schema.tables[0];
  if (firstTable === undefined) {
    return "SELECT name FROM sqlite_master WHERE type = 'table';";
  }
  const quoted = `"${firstTable.name.replace(/"/g, '""')}"`;
  return `SELECT * FROM ${quoted} LIMIT 20;`;
}

/**
 * Shared helpers for extracting Java + SQL (`DatabaseConnector`) database seeds
 * from assignment `config_json` and visible workspace `.sql` files.
 */

import { parseAssignmentConfig } from "./assignment-files.js";

export interface AssignmentDatabaseConfig {
  readonly schemaSql?: string;
  readonly seedSql?: string;
  readonly readOnly?: boolean;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/**
 * Reads optional database seed/schema configuration from an assignment's `config_json`.
 * Supports both top-level (`databaseSchemaSql` / `databaseSeedSql` / `databaseReadOnly`)
 * and nested `runtime.sql.{schemaSql, seedSql, readOnly}` conventions.
 */
export function readAssignmentDatabaseConfig(
  configJson: string | null | undefined,
): AssignmentDatabaseConfig | null {
  if (typeof configJson !== "string" || configJson.trim().length === 0) {
    return null;
  }
  const config = parseAssignmentConfig(configJson);
  const runtime =
    typeof config["runtime"] === "object" &&
    config["runtime"] !== null &&
    !Array.isArray(config["runtime"])
      ? (config["runtime"] as Record<string, unknown>)
      : undefined;
  const runtimeSql =
    runtime !== undefined &&
    typeof runtime["sql"] === "object" &&
    runtime["sql"] !== null &&
    !Array.isArray(runtime["sql"])
      ? (runtime["sql"] as Record<string, unknown>)
      : undefined;

  const schemaSql =
    asNonEmptyString(config["databaseSchemaSql"]) ??
    asNonEmptyString(runtimeSql?.["schemaSql"]);
  const seedSql =
    asNonEmptyString(config["databaseSeedSql"]) ??
    asNonEmptyString(runtimeSql?.["seedSql"]);
  const readOnly =
    typeof config["databaseReadOnly"] === "boolean"
      ? config["databaseReadOnly"]
      : typeof runtimeSql?.["readOnly"] === "boolean"
        ? runtimeSql["readOnly"]
        : undefined;

  if (schemaSql === undefined && seedSql === undefined) {
    return null;
  }

  return {
    ...(schemaSql !== undefined ? { schemaSql } : {}),
    ...(seedSql !== undefined ? { seedSql } : {}),
    ...(readOnly !== undefined ? { readOnly } : {}),
  };
}

function fileBasenameLower(filePath: string): string {
  const normalized = filePath.replaceAll("\\", "/").toLowerCase();
  const slashIdx = normalized.lastIndexOf("/");
  return slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
}

/**
 * Extracts visible `.sql` files (`schema.sql`, `seed.sql`, or other `*.sql`) from a
 * Java workspace for live `DatabaseConnector` grading. Strictly skips hidden test files.
 */
export function extractJavaDatabaseSqlFromFiles(
  files: readonly {
    readonly path: string;
    readonly content_text: string;
    readonly is_hidden_test: number;
  }[],
): { readonly schemaSql?: string; readonly seedSql?: string } | null {
  const sqlFiles = files
    .filter((f) => f.is_hidden_test === 0 && f.path.toLowerCase().endsWith(".sql"))
    .sort((a, b) => a.path.localeCompare(b.path));

  if (sqlFiles.length === 0) {
    return null;
  }

  const schemaParts: string[] = [];
  const seedParts: string[] = [];
  const otherParts: string[] = [];

  for (const file of sqlFiles) {
    const trimmed = file.content_text.trim();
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

  const schemaSql = schemaParts.join("\n\n");
  const seedSql = [...seedParts, ...otherParts].join("\n\n");

  if (schemaSql.length === 0 && seedSql.length === 0) {
    return null;
  }

  return {
    ...(schemaSql.length > 0 ? { schemaSql } : {}),
    ...(seedSql.length > 0 ? { seedSql } : {}),
  };
}

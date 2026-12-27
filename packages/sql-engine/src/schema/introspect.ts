/**
 * Portable ER Schema Introspection over any synchronous SQLite query executor
 * (works identically over sealed Node 26 `node:sqlite` and browser `@sqlite.org/sqlite-wasm`).
 */

export type SqlParamValue = null | number | bigint | string | Uint8Array;
export type SqlRow = Readonly<Record<string, unknown>>;

/**
 * Minimal synchronous query interface decoupled from Node/browser SQLite bindings.
 */
export interface SqlQueryExecutor {
  all(sql: string, params?: readonly SqlParamValue[]): SqlRow[];
  /** Reads a result set by position, so columns of the same name stay apart. */
  query(sql: string): SqlQueryTable;
}

export interface SqlQueryTable {
  /** Unique column labels, see `labelResultColumns`. */
  readonly columns: readonly string[];
  /** Column names as reported by SQLite, possibly with duplicates. */
  readonly sqlNames: readonly string[];
  readonly rows: readonly (readonly unknown[])[];
}

export interface ErColumnModel {
  readonly name: string;
  readonly type: string;
  readonly notNull: boolean;
  readonly primaryKey: boolean;
  readonly primaryKeyIndex: number;
  readonly defaultValue: string | null;
}

export interface ErForeignKeyModel {
  readonly id: number;
  readonly seq: number;
  readonly fromColumn: string;
  readonly toTable: string;
  readonly toColumn: string;
  readonly onDelete: string;
  readonly onUpdate: string;
}

export interface ErIndexModel {
  readonly name: string;
  readonly unique: boolean;
  readonly origin: string;
  readonly partial: boolean;
}

export interface ErTableModel {
  readonly name: string;
  readonly columns: readonly ErColumnModel[];
  readonly foreignKeys: readonly ErForeignKeyModel[];
  readonly indexes: readonly ErIndexModel[];
}

export interface ErSchemaModel {
  readonly tables: readonly ErTableModel[];
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number") {
    return value;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  return fallback;
}

/**
 * Introspects all user tables (excluding `sqlite_%` internal tables) using
 * `sqlite_master`, `PRAGMA table_info`, `PRAGMA foreign_key_list`, and `PRAGMA index_list`.
 */
export function introspectErSchema(executor: SqlQueryExecutor): ErSchemaModel {
  const tableRows = executor.all(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC",
  );

  const tableNames = tableRows
    .map((row) => asString(row["name"]))
    .filter((name) => name.length > 0);

  // First pass: collect columns per table (case-insensitive key) so implicit FK target columns resolve reliably
  const columnsByTable = new Map<string, ErColumnModel[]>();
  for (const tableName of tableNames) {
    const quoted = quoteIdentifier(tableName);
    const colRows = executor.all(`PRAGMA table_info(${quoted})`);
    const columns: ErColumnModel[] = colRows.map((row) => {
      const pkIndex = asNumber(row["pk"], 0);
      const rawDefault = row["dflt_value"];
      return {
        name: asString(row["name"]),
        type: asString(row["type"]),
        notNull: asNumber(row["notnull"], 0) !== 0,
        primaryKey: pkIndex > 0,
        primaryKeyIndex: pkIndex,
        defaultValue: rawDefault === null || rawDefault === undefined ? null : String(rawDefault),
      };
    });
    columnsByTable.set(tableName.toLowerCase(), columns);
  }

  const tables: ErTableModel[] = [];
  for (const tableName of tableNames) {
    const quoted = quoteIdentifier(tableName);
    const columns = columnsByTable.get(tableName.toLowerCase()) ?? [];

    const fkRows = executor.all(`PRAGMA foreign_key_list(${quoted})`);
    const foreignKeys: ErForeignKeyModel[] = fkRows.map((row) => {
      const toTable = asString(row["table"]);
      let toColumn = asString(row["to"]);
      if (toColumn.length === 0) {
        const targetCols = columnsByTable.get(toTable.toLowerCase());
        const pkCol = targetCols?.find((col) => col.primaryKey);
        toColumn = pkCol?.name ?? "";
      }
      return {
        id: asNumber(row["id"], 0),
        seq: asNumber(row["seq"], 0),
        fromColumn: asString(row["from"]),
        toTable,
        toColumn,
        onDelete: asString(row["on_delete"], "NO ACTION"),
        onUpdate: asString(row["on_update"], "NO ACTION"),
      };
    });

    const idxRows = executor.all(`PRAGMA index_list(${quoted})`);
    const indexes: ErIndexModel[] = idxRows.map((row) => ({
      name: asString(row["name"]),
      unique: asNumber(row["unique"], 0) !== 0,
      origin: asString(row["origin"], "c"),
      partial: asNumber(row["partial"], 0) !== 0,
    }));

    tables.push({
      name: tableName,
      columns,
      foreignKeys,
      indexes,
    });
  }

  return { tables };
}

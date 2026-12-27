import { splitSqlStatements, tokenizeSql, type SqlToken } from "../profile/sql-splitter.js";
import { toSqlRow } from "../lockdown/result-table.js";
import type { SqlQueryExecutor, SqlRow } from "../schema/introspect.js";

export type QueryStepStage =
  | "from_join"
  | "where"
  | "group_by"
  | "having"
  | "select"
  | "order_limit";

export interface QueryStepSnapshot {
  readonly stage: QueryStepStage;
  readonly labelDe: string;
  readonly sqlFragment: string;
  readonly executedSql: string;
  readonly columns: readonly string[];
  /** Plain SQL column names by position; only set if `columns` had to tell equal names apart. */
  readonly sqlNames?: readonly string[];
  readonly rows: readonly SqlRow[];
  readonly rowCount: number;
  readonly truncated: boolean;
}

interface ParsedSelectClauses {
  readonly selectPrefix: string; // e.g. "SELECT" or "SELECT DISTINCT"
  readonly selectList: string;
  readonly fromJoin: string | null;
  readonly where: string | null;
  readonly groupBy: string | null;
  readonly having: string | null;
  readonly orderBy: string | null;
  readonly limit: string | null;
}

const STAGE_LABELS_DE: Readonly<Record<QueryStepStage, string>> = {
  from_join: "1. Tabellen laden & verknüpfen (FROM / JOIN)",
  where: "2. Zeilen filtern (WHERE)",
  group_by: "3. Gruppen bilden (GROUP BY)",
  having: "4. Gruppen filtern (HAVING)",
  select: "5. Spalten projizieren (SELECT)",
  order_limit: "6. Sortieren & begrenzen (ORDER BY / LIMIT)",
};

function stripTrailingSemicolons(sql: string): string {
  return sql.trim().replace(/;+\s*$/u, "").trim();
}

function parseTopLevelSelect(sql: string): ParsedSelectClauses | null {
  const { tokens } = tokenizeSql(sql);
  if (tokens.length === 0) {
    return null;
  }

  const first = tokens[0]!;
  if (first.kind !== "word" || first.upper !== "SELECT") {
    return null;
  }

  type ClauseKind = "SELECT" | "FROM" | "WHERE" | "GROUP_BY" | "HAVING" | "ORDER_BY" | "LIMIT";
  interface ClauseMarker {
    readonly kind: ClauseKind;
    readonly keywordStart: number;
    readonly bodyStart: number;
  }

  const markers: ClauseMarker[] = [];
  let parenDepth = 0;

  // Handle SELECT [DISTINCT | ALL]
  let selectBodyStart = first.endOffset;
  let selectPrefix = "SELECT";
  const second = tokens[1];
  if (second?.kind === "word" && (second.upper === "DISTINCT" || second.upper === "ALL")) {
    selectPrefix = `SELECT ${second.upper}`;
    selectBodyStart = second.endOffset;
  }
  markers.push({ kind: "SELECT", keywordStart: first.startOffset, bodyStart: selectBodyStart });

  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind === "lparen") {
      parenDepth += 1;
      continue;
    }
    if (tok.kind === "rparen") {
      parenDepth = Math.max(0, parenDepth - 1);
      continue;
    }
    if (parenDepth !== 0) {
      continue;
    }

    // Multiple statements or compound queries fall back to single-step execution
    if (tok.kind === "semicolon") {
      return null;
    }
    if (tok.kind === "word" && (tok.upper === "UNION" || tok.upper === "INTERSECT" || tok.upper === "EXCEPT")) {
      return null;
    }

    if (tok.kind !== "word") {
      continue;
    }

    const next: SqlToken | undefined = tokens[i + 1];

    if (tok.upper === "FROM") {
      markers.push({ kind: "FROM", keywordStart: tok.startOffset, bodyStart: tok.endOffset });
    } else if (tok.upper === "WHERE") {
      markers.push({ kind: "WHERE", keywordStart: tok.startOffset, bodyStart: tok.endOffset });
    } else if (tok.upper === "GROUP" && next?.kind === "word" && next.upper === "BY") {
      markers.push({ kind: "GROUP_BY", keywordStart: tok.startOffset, bodyStart: next.endOffset });
      i += 1;
    } else if (tok.upper === "HAVING") {
      markers.push({ kind: "HAVING", keywordStart: tok.startOffset, bodyStart: tok.endOffset });
    } else if (tok.upper === "ORDER" && next?.kind === "word" && next.upper === "BY") {
      markers.push({ kind: "ORDER_BY", keywordStart: tok.startOffset, bodyStart: next.endOffset });
      i += 1;
    } else if (tok.upper === "LIMIT") {
      markers.push({ kind: "LIMIT", keywordStart: tok.startOffset, bodyStart: tok.endOffset });
    }
  }

  const slices = new Map<ClauseKind, string>();
  for (let m = 0; m < markers.length; m += 1) {
    const current = markers[m]!;
    const nextMarker = markers[m + 1];
    const endOffset = nextMarker !== undefined ? nextMarker.keywordStart : sql.length;
    const body = sql.slice(current.bodyStart, endOffset).trim();
    if (!slices.has(current.kind)) {
      slices.set(current.kind, body);
    }
  }

  const selectList = slices.get("SELECT") ?? "";
  if (selectList.length === 0) {
    return null;
  }

  return {
    selectPrefix,
    selectList,
    fromJoin: slices.get("FROM") ?? null,
    where: slices.get("WHERE") ?? null,
    groupBy: slices.get("GROUP_BY") ?? null,
    having: slices.get("HAVING") ?? null,
    orderBy: slices.get("ORDER_BY") ?? null,
    limit: slices.get("LIMIT") ?? null,
  };
}

function executeSnapshot(
  executor: SqlQueryExecutor,
  stage: QueryStepStage,
  sqlFragment: string,
  executedSql: string,
  maxRowsPerStep: number,
): QueryStepSnapshot {
  const { columns, sqlNames, rows: allRows } = executor.query(executedSql);
  const rowCount = allRows.length;
  const truncated = rowCount > maxRowsPerStep;
  const rows = allRows.slice(0, maxRowsPerStep).map((cells) => toSqlRow(columns, cells));
  const hasEqualNames = columns.some((label, idx) => label !== sqlNames[idx]);

  return {
    stage,
    labelDe: STAGE_LABELS_DE[stage],
    sqlFragment,
    executedSql,
    columns,
    ...(hasEqualNames ? { sqlNames } : {}),
    rows,
    rowCount,
    truncated,
  };
}

function assertSingleReadOnlyQuery(sql: string): string {
  const statements = splitSqlStatements(sql);
  if (statements.length === 0) {
    return "";
  }
  if (statements.length > 1) {
    throw new Error(
      "QueryStepper erlaubt genau eine schreibgeschützte SELECT-Abfrage (keine Mehrfach-Statements).",
    );
  }

  const singleSql = stripTrailingSemicolons(statements[0]!.sql);
  const { tokens } = tokenizeSql(singleSql);
  if (tokens.length === 0) {
    return "";
  }

  const first = tokens[0]!;
  if (first.kind === "word" && (first.upper === "SELECT" || first.upper === "VALUES")) {
    return singleSql;
  }

  if (first.kind === "word" && first.upper === "WITH") {
    // Walk past CTE definitions: WITH [RECURSIVE] cte [(cols)] AS [NOT MATERIALIZED | MATERIALIZED] (...) [, ...] <mainVerb>
    let i = 1;
    if (tokens[i]?.kind === "word" && tokens[i]!.upper === "RECURSIVE") {
      i += 1;
    }

    while (i < tokens.length) {
      // Skip CTE name
      const nameTok = tokens[i];
      if (nameTok === undefined || (nameTok.kind !== "word" && nameTok.kind !== "identifier")) {
        break;
      }
      i += 1;

      // Optional CTE column list (...)
      if (tokens[i]?.kind === "lparen") {
        let depth = 0;
        while (i < tokens.length) {
          if (tokens[i]!.kind === "lparen") depth += 1;
          else if (tokens[i]!.kind === "rparen") {
            depth -= 1;
            if (depth === 0) {
              i += 1;
              break;
            }
          }
          i += 1;
        }
      }

      // Expect AS
      if (tokens[i]?.kind !== "word" || tokens[i]!.upper !== "AS") {
        break;
      }
      i += 1;

      // Optional [NOT] MATERIALIZED
      if (tokens[i]?.kind === "word" && tokens[i]!.upper === "NOT") {
        i += 1;
      }
      if (tokens[i]?.kind === "word" && tokens[i]!.upper === "MATERIALIZED") {
        i += 1;
      }

      // Expect CTE body (...)
      if (tokens[i]?.kind !== "lparen") {
        break;
      }
      let depth = 0;
      while (i < tokens.length) {
        if (tokens[i]!.kind === "lparen") depth += 1;
        else if (tokens[i]!.kind === "rparen") {
          depth -= 1;
          if (depth === 0) {
            i += 1;
            break;
          }
        }
        i += 1;
      }

      // Another CTE?
      if (tokens[i]?.kind === "comma") {
        i += 1;
        continue;
      }

      // Main statement keyword after final CTE
      const mainVerb = tokens[i];
      if (mainVerb?.kind === "word" && (mainVerb.upper === "SELECT" || mainVerb.upper === "VALUES")) {
        return singleSql;
      }
      break;
    }
  }

  throw new Error(
    "QueryStepper unterstützt ausschließlich schreibgeschützte SELECT- oder VALUES-Abfragen.",
  );
}

/**
 * Steps through a SQL `SELECT` query clause-by-clause (`FROM/JOIN`, `WHERE`, `GROUP BY`,
 * `HAVING`, `SELECT`, `ORDER BY / LIMIT`) and executes cumulative intermediate snapshots
 * for the Time-Travel SQL QueryStepper UI.
 *
 * Strictly rejects mutating statements (`DROP`, `DELETE`, `UPDATE`, `INSERT`, `CREATE`,
 * `ALTER`, `PRAGMA`, `WITH ... DELETE`) and multi-statement scripts without touching the DB.
 * Gracefully falls back to a single-step snapshot for read-only CTEs (`WITH ... SELECT`),
 * compound queries (`UNION`/`INTERSECT`/`EXCEPT`), or queries without a `FROM` clause.
 */
export function stepSelectQuery(
  executor: SqlQueryExecutor,
  sql: string,
  maxRowsPerStep = 200,
): QueryStepSnapshot[] {
  const cleaned = assertSingleReadOnlyQuery(sql);
  if (cleaned.length === 0) {
    return [];
  }

  const limitRows = Math.max(1, Math.floor(maxRowsPerStep));
  const parsed = parseTopLevelSelect(cleaned);

  // Fallback for WITH/UNION/non-SELECT or simple SELECT without FROM
  if (parsed === null || parsed.fromJoin === null) {
    return [executeSnapshot(executor, "select", cleaned, cleaned, limitRows)];
  }

  // Clause texts may end with a `--` comment, so everything after them starts on a new line.
  const steps: QueryStepSnapshot[] = [];
  const fromPart = `FROM ${parsed.fromJoin}`;

  // 1. FROM / JOIN
  steps.push(
    executeSnapshot(
      executor,
      "from_join",
      fromPart,
      `SELECT * ${fromPart}`,
      limitRows,
    ),
  );

  // 2. WHERE
  const wherePart = parsed.where !== null ? `WHERE ${parsed.where}` : "";
  if (parsed.where !== null) {
    steps.push(
      executeSnapshot(
        executor,
        "where",
        wherePart,
        `SELECT * ${fromPart}\n${wherePart}`,
        limitRows,
      ),
    );
  }

  // 3. GROUP BY
  const groupByPart = parsed.groupBy !== null ? `GROUP BY ${parsed.groupBy}` : "";
  if (parsed.groupBy !== null) {
    const groupSql =
      `SELECT ${parsed.groupBy}\n, COUNT(*) AS _group_count ${fromPart}\n${wherePart}\n${groupByPart}`.trim();
    try {
      steps.push(executeSnapshot(executor, "group_by", groupByPart, groupSql, limitRows));
    } catch {
      // Fallback when GROUP BY references a SELECT-list alias
      const aliasGroupSql =
        `${parsed.selectPrefix} ${parsed.selectList}\n${fromPart}\n${wherePart}\n${groupByPart}`.trim();
      steps.push(executeSnapshot(executor, "group_by", groupByPart, aliasGroupSql, limitRows));
    }
  }

  // 4. HAVING
  const havingPart = parsed.having !== null ? `HAVING ${parsed.having}` : "";
  if (parsed.having !== null) {
    const havingSql =
      `${parsed.selectPrefix} ${parsed.selectList}\n${fromPart}\n${wherePart}\n${groupByPart}\n${havingPart}`.trim();
    steps.push(executeSnapshot(executor, "having", havingPart, havingSql, limitRows));
  }

  // 5. SELECT projection
  const selectSql =
    `${parsed.selectPrefix} ${parsed.selectList}\n${fromPart}\n${wherePart}\n${groupByPart}\n${havingPart}`.trim();
  steps.push(
    executeSnapshot(
      executor,
      "select",
      `${parsed.selectPrefix} ${parsed.selectList}`,
      selectSql,
      limitRows,
    ),
  );

  // 6. ORDER BY / LIMIT
  if (parsed.orderBy !== null || parsed.limit !== null) {
    const orderPart = parsed.orderBy !== null ? `ORDER BY ${parsed.orderBy}` : "";
    const limitPart = parsed.limit !== null ? `LIMIT ${parsed.limit}` : "";
    const tailFragment = [orderPart, limitPart].filter((s) => s.length > 0).join("\n");
    const finalSql = `${selectSql}\n${tailFragment}`.trim();
    steps.push(executeSnapshot(executor, "order_limit", tailFragment, finalSql, limitRows));
  }

  return steps;
}

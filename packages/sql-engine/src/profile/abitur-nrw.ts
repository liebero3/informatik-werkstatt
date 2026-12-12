import type { DiagnosticItem, DiagnosticSeverity, TargetRefV1 } from "@oide/contracts";
import { offsetToLineCol, tokenizeSql, type SqlToken } from "./sql-splitter.js";

export type SqlProfile = "abitur-nrw" | "sqlite-standard";

export interface CheckSqlProfileOptions {
  readonly filePath?: string;
}

const AGGREGATE_FUNCTIONS = new Set(["COUNT", "SUM", "AVG", "MIN", "MAX", "TOTAL", "GROUP_CONCAT"]);

const CLAUSE_TERMINATORS = new Set([
  "GROUP",
  "HAVING",
  "ORDER",
  "LIMIT",
  "UNION",
  "INTERSECT",
  "EXCEPT",
  "WINDOW",
]);

function makeRangeRef(sql: string, filePath: string, startOffset: number, endOffset: number): TargetRefV1 {
  const start = offsetToLineCol(sql, startOffset);
  const safeEnd = Math.max(startOffset + 1, endOffset);
  const end = offsetToLineCol(sql, Math.min(safeEnd, sql.length));
  return {
    kind: "text_range",
    filePath,
    startLine: start.line,
    startCol: start.col,
    endLine: end.line,
    endCol: Math.max(1, end.col),
    excerpt: sql.slice(startOffset, Math.min(endOffset, startOffset + 80)),
  };
}

/**
 * Checks SQL source code against either the NRW Abitur SQL profile (`abitur-nrw`)
 * or standard SQLite (`sqlite-standard`), returning structured `@oide/contracts`
 * diagnostics with didactic German messages (`S001`–`S020`).
 */
export function checkSqlProfile(
  sql: string,
  profile: SqlProfile = "abitur-nrw",
  options?: CheckSqlProfileOptions,
): DiagnosticItem[] {
  const filePath = options?.filePath ?? "query.sql";
  const diagnostics: DiagnosticItem[] = [];
  let nextId = 1;

  const pushDiag = (
    severity: DiagnosticSeverity,
    code: string,
    messageDe: string,
    hintDe: string | undefined,
    startOffset: number,
    endOffset: number,
  ): void => {
    const item: DiagnosticItem = {
      id: `sql-${code}-${nextId++}`,
      severity,
      code,
      messageDe,
      targetRef: makeRangeRef(sql, filePath, startOffset, endOffset),
      ...(hintDe !== undefined ? { hintDe } : {}),
    };
    diagnostics.push(item);
  };

  const { tokens, issues } = tokenizeSql(sql);

  // Lexical issues (both profiles)
  for (const issue of issues) {
    if (issue.kind === "unclosed_string") {
      pushDiag(
        "error",
        "S001",
        "Nicht geschlossene Zeichenkette ('...').",
        "Schließe jede Zeichenkette mit einem einfachen Anführungszeichen ('). Ein Apostroph im Text wird verdoppelt ('').",
        issue.startOffset,
        issue.endOffset,
      );
    } else if (issue.kind === "unclosed_identifier") {
      pushDiag(
        "error",
        "S002",
        "Nicht geschlossener Bezeichner in Anführungszeichen.",
        "Schließe den Tabellen- oder Spaltennamen mit dem passenden Abschlusszeichen.",
        issue.startOffset,
        issue.endOffset,
      );
    } else if (issue.kind === "unclosed_block_comment") {
      pushDiag(
        "error",
        "S003",
        "Nicht geschlossener Blockkommentar (/* ... */).",
        "Beende den Blockkommentar mit */.",
        issue.startOffset,
        issue.endOffset,
      );
    }
  }

  // Parenthesis balance check (both profiles)
  const parenStack: SqlToken[] = [];
  for (const tok of tokens) {
    if (tok.kind === "lparen") {
      parenStack.push(tok);
    } else if (tok.kind === "rparen") {
      if (parenStack.length === 0) {
        pushDiag(
          "error",
          "S004",
          "Schließende Klammer ')' ohne passende öffnende Klammer '('.",
          "Prüfe alle Klammerpaare in deiner SQL-Abfrage.",
          tok.startOffset,
          tok.endOffset,
        );
      } else {
        parenStack.pop();
      }
    }
  }
  for (const unclosed of parenStack) {
    pushDiag(
      "error",
      "S004",
      "Öffnende Klammer '(' wurde nicht geschlossen.",
      "Ergänze die fehlende schließende Klammer ')'.",
      unclosed.startOffset,
      unclosed.endOffset,
    );
  }

  // Statement-level and token-level checks
  let inWhereDepth: number | null = null;
  let inUpdateStatement = false;
  let inUpdateSet = false;
  let parenDepth = 0;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    const prev = i > 0 ? tokens[i - 1] : undefined;
    const next = i + 1 < tokens.length ? tokens[i + 1] : undefined;

    if (tok.kind === "semicolon") {
      inWhereDepth = null;
      inUpdateStatement = false;
      inUpdateSet = false;
      parenDepth = 0;
      continue;
    }

    if (tok.kind === "lparen") {
      parenDepth += 1;
      continue;
    }

    if (tok.kind === "rparen") {
      if (inWhereDepth !== null && parenDepth === inWhereDepth) {
        inWhereDepth = null;
      }
      parenDepth = Math.max(0, parenDepth - 1);
      continue;
    }

    // Track WHERE clause and UPDATE ... SET assignment context
    if (tok.kind === "word") {
      if (parenDepth === 0 && tok.upper === "UPDATE") {
        inUpdateStatement = true;
      } else if (parenDepth === 0 && inUpdateStatement && tok.upper === "SET") {
        inUpdateSet = true;
      } else if (
        parenDepth === 0 &&
        inUpdateSet &&
        (tok.upper === "WHERE" || tok.upper === "FROM" || tok.upper === "RETURNING")
      ) {
        inUpdateSet = false;
      }

      if (tok.upper === "WHERE") {
        inWhereDepth = parenDepth;
      } else if (inWhereDepth !== null && parenDepth === inWhereDepth && CLAUSE_TERMINATORS.has(tok.upper)) {
        inWhereDepth = null;
      }
    }

    // Security-forbidden keywords in BOTH profiles
    if (tok.kind === "word" && tok.upper === "ATTACH") {
      pushDiag(
        "error",
        "S005",
        "ATTACH DATABASE ist aus Sicherheitsgründen und im Profil „abitur-nrw“ nicht erlaubt.",
        "Arbeite ausschließlich mit den Tabellen der bereitgestellten Datenbank.",
        tok.startOffset,
        tok.endOffset,
      );
      continue;
    }

    if (tok.kind === "word" && tok.upper === "DETACH") {
      pushDiag(
        "error",
        "S006",
        "DETACH DATABASE ist nicht erlaubt.",
        "Entferne die DETACH-Anweisung aus deinem SQL-Skript.",
        tok.startOffset,
        tok.endOffset,
      );
      continue;
    }

    if (tok.kind === "word" && tok.upper === "LOAD_EXTENSION" && next?.kind === "lparen") {
      pushDiag(
        "error",
        "S009",
        "load_extension() ist aus Sicherheitsgründen streng verboten.",
        "Entferne den Aufruf von load_extension().",
        tok.startOffset,
        next.endOffset,
      );
      continue;
    }

    // Profile-specific checks for abitur-nrw
    if (profile === "abitur-nrw" && tok.kind === "word") {
      if (tok.upper === "PRAGMA") {
        pushDiag(
          "error",
          "S007",
          "PRAGMA ist SQLite-spezifisch und im Profil „abitur-nrw“ nicht erlaubt.",
          "Verwende Standard-SQL-Anweisungen (SELECT, INSERT, UPDATE, DELETE, CREATE TABLE).",
          tok.startOffset,
          tok.endOffset,
        );
        continue;
      }

      if (tok.upper === "VACUUM") {
        pushDiag(
          "error",
          "S008",
          "VACUUM ist SQLite-spezifisch und im Profil „abitur-nrw“ nicht erlaubt.",
          "Entferne die VACUUM-Anweisung.",
          tok.startOffset,
          tok.endOffset,
        );
        continue;
      }

      if (tok.upper === "REPLACE" && next?.kind === "word" && next.upper === "INTO") {
        pushDiag(
          "warning",
          "S010",
          "REPLACE INTO ist SQLite-spezifisch und nicht Teil des NRW-Abitur-SQL-Standards.",
          "Verwende stattdessen INSERT INTO oder UPDATE.",
          tok.startOffset,
          next.endOffset,
        );
        continue;
      }

      if (tok.upper === "GLOB") {
        pushDiag(
          "warning",
          "S011",
          "GLOB ist ein SQLite-spezifischer Operator.",
          "Verwende im NRW-Abitur-Profil stattdessen LIKE mit % und _.",
          tok.startOffset,
          tok.endOffset,
        );
        continue;
      }

      if (tok.upper === "WITHOUT" && next?.kind === "word" && next.upper === "ROWID") {
        pushDiag(
          "warning",
          "S012",
          "WITHOUT ROWID ist SQLite-spezifisch und nicht Teil des NRW-Abitur-Profils.",
          "Lasse WITHOUT ROWID bei CREATE TABLE weg.",
          tok.startOffset,
          next.endOffset,
        );
        continue;
      }

      if (tok.upper === "STRICT" && prev?.kind === "rparen") {
        pushDiag(
          "warning",
          "S013",
          "Die Tabellenoption STRICT ist SQLite-spezifisch.",
          "Im NRW-Abitur-Profil wird CREATE TABLE ohne STRICT notiert.",
          tok.startOffset,
          tok.endOffset,
        );
        continue;
      }
    }

    // Didactic check: `= NULL`, `== NULL`, `!= NULL`, `<> NULL` (skip valid `UPDATE ... SET col = NULL`)
    if (
      tok.kind === "operator" &&
      (tok.value === "=" || tok.value === "==" || tok.value === "!=" || tok.value === "<>") &&
      !(inUpdateSet && parenDepth === 0 && tok.value === "=") &&
      next?.kind === "word" &&
      next.upper === "NULL"
    ) {
      const suggestion = tok.value === "=" || tok.value === "==" ? "IS NULL" : "IS NOT NULL";
      pushDiag(
        "warning",
        "S014",
        `Vergleich mit NULL über '${tok.value} NULL' liefert in SQL immer UNKNOWN statt wahr/falsch.`,
        `Verwende stattdessen '${suggestion}'.`,
        tok.startOffset,
        next.endOffset,
      );
      continue;
    }

    // Didactic check: Aggregate function directly inside WHERE (not inside a subquery)
    if (
      inWhereDepth !== null &&
      parenDepth === inWhereDepth &&
      tok.kind === "word" &&
      AGGREGATE_FUNCTIONS.has(tok.upper) &&
      next?.kind === "lparen"
    ) {
      pushDiag(
        "error",
        "S015",
        `Aggregatfunktion ${tok.upper}(...) darf nicht direkt in der WHERE-Klausel stehen.`,
        "Filtere aggregierte Gruppen stattdessen mit HAVING (nach GROUP BY) oder nutze eine Unterabfrage.",
        tok.startOffset,
        next.endOffset,
      );
    }
  }

  return diagnostics;
}

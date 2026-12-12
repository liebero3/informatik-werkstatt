/**
 * NRW Q2 `DatabaseConnector` & `QueryResult` Bridge (`@oide/java-engine/stdlib`).
 *
 * Exposes the official MSW-NRW Q2 database classes as Pure-Java bytecode whose
 * SQL execution delegates via leaf `CALL_HOST` intrinsics (`OideDb.*`) to an
 * injectable `JavaDatabasePort`.
 *
 * Zero `node:sqlite` imports, zero DOM types, zero external dependencies.
 */

import type {
  JavaDatabasePort,
  JavaQueryExecutionResult,
} from "../compiler/host-runtime.js";
import type { SourceFileInput } from "../semantics/index.js";
import { extractDeclaredTypeNames } from "./source-scan.js";

export type { JavaDatabasePort, JavaQueryExecutionResult };

export const NRW_QUERY_RESULT_SOURCE = `public class QueryResult {
  private String[][] data;
  private String[] columnNames;
  private String[] columnTypes;

  public QueryResult(String[][] pData, String[] pColumnNames, String[] pColumnTypes) {
    this.data = pData;
    this.columnNames = pColumnNames;
    this.columnTypes = pColumnTypes;
  }

  public String[][] getData() {
    return this.data;
  }

  public String[] getColumnNames() {
    return this.columnNames;
  }

  public String[] getColumnTypes() {
    return this.columnTypes;
  }

  public int getRowCount() {
    if (this.data == null) {
      return 0;
    }
    return this.data.length;
  }

  public int getColumnCount() {
    if (this.columnNames == null) {
      return 0;
    }
    return this.columnNames.length;
  }
}
`;

export const NRW_DATABASE_CONNECTOR_SOURCE = `public class DatabaseConnector {
  private String ip;
  private int port;
  private String database;
  private String username;
  private String password;
  private QueryResult currentQueryResult;
  private String errorMessage;
  private boolean closed;

  public DatabaseConnector(
      String pIP,
      int pPort,
      String pDatabase,
      String pUsername,
      String pPassword) {
    this.ip = pIP;
    this.port = pPort;
    this.database = pDatabase;
    this.username = pUsername;
    this.password = pPassword;
    this.currentQueryResult = null;
    this.errorMessage = null;
    this.closed = false;
  }

  public void executeStatement(String pSQLStatement) {
    if (this.closed) {
      this.currentQueryResult = null;
      this.errorMessage = "Datenbankverbindung ist bereits geschlossen.";
      return;
    }
    if (pSQLStatement == null) {
      this.currentQueryResult = null;
      this.errorMessage = "SQL-Anweisung darf nicht null sein.";
      return;
    }
    boolean ok = OideDb.execute(pSQLStatement);
    if (!ok) {
      this.currentQueryResult = null;
      this.errorMessage = OideDb.getErrorMessage();
      return;
    }
    this.errorMessage = null;
    int rows = OideDb.getRowCount();
    int cols = OideDb.getColumnCount();
    if (rows == 0 && cols == 0) {
      this.currentQueryResult = null;
      return;
    }
    String[] colNames = new String[cols];
    String[] colTypes = new String[cols];
    for (int c = 0; c < cols; c++) {
      colNames[c] = OideDb.getColumnName(c);
      colTypes[c] = OideDb.getColumnType(c);
    }
    String[][] data = new String[rows][cols];
    for (int r = 0; r < rows; r++) {
      for (int c = 0; c < cols; c++) {
        data[r][c] = OideDb.getCell(r, c);
      }
    }
    this.currentQueryResult = new QueryResult(data, colNames, colTypes);
  }

  public QueryResult getCurrentQueryResult() {
    return this.currentQueryResult;
  }

  public String getErrorMessage() {
    return this.errorMessage;
  }

  public void close() {
    if (!this.closed) {
      this.closed = true;
      this.currentQueryResult = null;
      OideDb.close();
    }
  }
}
`;

export const NRW_DATABASE_JAVA_SOURCE = `${NRW_QUERY_RESULT_SOURCE}\n${NRW_DATABASE_CONNECTOR_SOURCE}`;

/**
 * Returns `SourceFileInput[]` for `QueryResult` and `DatabaseConnector`,
 * omitting any class already declared by the user.
 */
export function getDatabaseStdlibSources(
  userFiles: readonly SourceFileInput[] = [],
): readonly SourceFileInput[] {
  const userDeclared = extractDeclaredTypeNames(userFiles);
  // Coupled bundle: if the user declares QueryResult or DatabaseConnector,
  // omit the entire db-bridge bundle to prevent partial-override collisions.
  if (userDeclared.has("QueryResult") || userDeclared.has("DatabaseConnector")) {
    return [];
  }
  return [
    { uri: "stdlib:///nrw/QueryResult.java", source: NRW_QUERY_RESULT_SOURCE },
    { uri: "stdlib:///nrw/DatabaseConnector.java", source: NRW_DATABASE_CONNECTOR_SOURCE },
  ];
}

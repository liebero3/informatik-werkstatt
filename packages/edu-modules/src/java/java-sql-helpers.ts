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
  sessionId?: string,
): JavaDatabaseConfig {
  return {
    ...(db.schemaSql !== undefined ? { schemaSql: db.schemaSql } : {}),
    seedSql: db.seedSql,
    ...(db.readOnly !== undefined ? { readOnly: db.readOnly } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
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

/** Debounce interval (ms) when editing workspace `.sql` seed/schema files. */
export const SQL_SEED_EDIT_DEBOUNCE_MS = 380;

export interface JavaDbInspectSchedulerDeps {
  readonly onInspect: (seedKey: string, config: JavaDatabaseConfig) => void;
  readonly debounceMs?: number;
}

/**
 * Coordinates automatic `inspectDatabase` synchronization when a workspace's
 * `.sql` seed changes:
 * - Fires immediately on initial `null -> active` DB activation (when idle).
 * - Debounces subsequent edits to `.sql` files (`SQL_SEED_EDIT_DEBOUNCE_MS`) so
 *   fast typing never terminates the worker per keystroke.
 * - Pauses automatic inspection while a Java run/JUnit run is active (`isRunning`)
 *   and catches up once idle if the seed still differs from the last synced key.
 */
export class JavaDbInspectScheduler {
  private lastSyncedSeedKey: string | null = null;
  private prevActiveSeedKey: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly debounceMs: number;
  private readonly onInspect: (seedKey: string, config: JavaDatabaseConfig) => void;

  constructor(deps: JavaDbInspectSchedulerDeps) {
    this.onInspect = deps.onInspect;
    this.debounceMs = deps.debounceMs ?? SQL_SEED_EDIT_DEBOUNCE_MS;
  }

  /** Marks a seed key as already synchronized (e.g. from a completed Java run snapshot). */
  markSynced(seedKey: string): void {
    this.cancelPending();
    this.prevActiveSeedKey = seedKey;
    this.lastSyncedSeedKey = seedKey;
  }

  /** Clears sync tracking without losing initial-activation state (e.g. after cancellation). */
  invalidate(): void {
    this.cancelPending();
    this.lastSyncedSeedKey = null;
  }

  /** Full reset when database becomes inactive or workspace/session switches. */
  reset(): void {
    this.cancelPending();
    this.lastSyncedSeedKey = null;
    this.prevActiveSeedKey = null;
  }

  /** Cancels any pending debounce timer without clearing sync state. */
  cancelPending(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** Reconciles the current `(seedKey, config, isRunning)` state. */
  sync(
    seedKey: string | null,
    config: JavaDatabaseConfig | undefined,
    isRunning: boolean,
  ): void {
    this.cancelPending();

    if (seedKey === null || config === undefined) {
      this.lastSyncedSeedKey = null;
      this.prevActiveSeedKey = null;
      return;
    }

    if (isRunning) {
      return;
    }

    if (this.lastSyncedSeedKey === seedKey) {
      return;
    }

    const delayMs = this.prevActiveSeedKey === null ? 0 : this.debounceMs;
    const trigger = (): void => {
      this.timer = null;
      this.prevActiveSeedKey = seedKey;
      this.lastSyncedSeedKey = seedKey;
      this.onInspect(seedKey, config);
    };

    if (delayMs <= 0) {
      trigger();
    } else {
      this.timer = setTimeout(trigger, delayMs);
    }
  }
}

export interface CancellableJavaWorkerClient {
  readonly isBusy: boolean;
  cancel(): void;
}

/**
 * Cancels the Java execution worker ONLY when a request is actually in flight
 * (`client.isBusy === true`). Calling `cancel()` on an idle worker would unnecessarily
 * terminate the worker and silently wipe its live in-memory SQLite session.
 * Returns `true` iff the worker was actually cancelled/terminated.
 */
export function cancelJavaWorkerIfBusy(
  client: CancellableJavaWorkerClient | null | undefined,
): boolean {
  if (client === null || client === undefined || !client.isBusy) {
    return false;
  }
  client.cancel();
  return true;
}

export interface StarterExamplePolicyInput {
  readonly examMode: boolean;
  readonly hasTaskDatabase: boolean;
}

/**
 * Filters starter examples offered in the Java toolbar dropdown:
 * - In `examMode`, starter examples are strictly hidden/blocked.
 * - When an assignment/workspace already brings a `taskDatabase`, database starter
 *   examples (e.g. Schulbibliothek) are excluded so they cannot clash with the task DB
 *   or overwrite the Test-SQL console.
 */
export function filterVisibleJavaStarterExamples<
  T extends { readonly databaseSeedSql?: string },
>(examples: readonly T[], policy: StarterExamplePolicyInput): readonly T[] {
  if (policy.examMode) {
    return [];
  }
  if (policy.hasTaskDatabase) {
    return examples.filter((ex) => ex.databaseSeedSql === undefined);
  }
  return examples;
}

/** Whether applying a starter example may update `activeExampleDatabase` / `dbTestSql`. */
export function canApplyStarterExampleDatabase(
  policy: StarterExamplePolicyInput,
): boolean {
  return !policy.examMode && !policy.hasTaskDatabase;
}

export interface SessionScopedValue<T> {
  readonly sessionKey: string | undefined;
  readonly value: T;
}

/**
 * Reads a session-scoped UI state value synchronously for the active `sessionKey`.
 * Immediately returns `fallback` on the first render after `sessionKey` changes
 * (before any reset `useEffect` runs), preventing stale cross-workspace DB inspections.
 */
export function readForSession<T>(
  scoped: SessionScopedValue<T>,
  currentSessionKey: string | undefined,
  fallback: T,
): T {
  return scoped.sessionKey === currentSessionKey ? scoped.value : fallback;
}

export interface JavaDatabasePanelBusyState {
  readonly dbBusy: boolean;
  readonly debugDbLoading: boolean;
  readonly isRunning: boolean;
}

/**
 * Combines the independent worker DB busy flag, lazy debugger SQLite load flag,
 * and active Java execution flag so an async debug DB load can never prematurely
 * clear `dbBusy` of an in-flight worker DB request.
 */
export function isJavaDatabasePanelBusy(state: JavaDatabasePanelBusyState): boolean {
  return state.dbBusy || state.debugDbLoading || state.isRunning;
}

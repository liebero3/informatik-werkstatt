/**
 * Shared RAM-Only Program Run Comparison Engine (Issue #122).
 *
 * Clean-room MIT implementation. Zero external dependencies, zero `innerHTML`,
 * zero browser storage (`localStorage`/`sessionStorage`/`IndexedDB`).
 * Supports Java, Python, Turtle/Stage, and SQL result comparisons with bounded
 * memory budgets and deterministic first-deviation highlighting.
 */

import type { CommandBatchPacket } from "@oide/contracts/stage-protocol";
import { decodeCommandBatch, type DecodedStageCommand } from "@oide/stage/core";

export const MAX_PINNED_RUN_SNAPSHOTS = 4;
export const MAX_COMPARE_OUTPUT_CHARS = 32_768;
export const MAX_COMPARE_SOURCE_CHARS = 65_536;
export const MAX_COMPARE_FILES = 12;
export const MAX_COMPARE_STDIN_LINES = 200;
export const MAX_COMPARE_STAGE_PACKETS = 64;
export const MAX_COMPARE_SQL_ROWS = 500;

export type RunCompareWorkspaceKind = "java" | "python" | "sql" | "stage";

export interface PinnedSourceFile {
  readonly path: string;
  readonly content: string;
  readonly truncated: boolean;
}

export type SqlCellValue = string | number | boolean | null;

export interface SqlComparableResult {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly SqlCellValue[])[];
  readonly truncated?: boolean;
}

export interface StageRunSummary {
  readonly packetCount: number;
  readonly commandCount: number;
  readonly truncated: boolean;
}

export interface PinnedRunSnapshot {
  readonly id: string;
  readonly label: string;
  readonly workspace: RunCompareWorkspaceKind;
  readonly capturedAtMs: number;
  readonly exitStatus: string;
  readonly files: readonly PinnedSourceFile[];
  readonly stdinLines: readonly string[];
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly stagePackets?: readonly CommandBatchPacket[];
  readonly stageSummary?: StageRunSummary;
  readonly sqlResult?: SqlComparableResult;
}

export interface CreatePinnedRunInput {
  readonly id?: string;
  readonly label?: string;
  readonly workspace: RunCompareWorkspaceKind;
  readonly capturedAtMs?: number;
  readonly exitStatus: string;
  readonly files: readonly { readonly path: string; readonly content: string }[];
  readonly stdinLines?: readonly string[];
  readonly stdout: string;
  readonly stderr?: string;
  readonly stagePackets?: readonly CommandBatchPacket[];
  readonly sqlResult?: SqlComparableResult;
}

function clampString(
  raw: string,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean } {
  if (raw.length <= maxChars) {
    return { text: raw, truncated: false };
  }
  return { text: raw.slice(0, maxChars), truncated: true };
}

function countStageCommands(packets: readonly CommandBatchPacket[]): number {
  let total = 0;
  for (const packet of packets) {
    let decodedCount = 0;
    try {
      for (const _cmd of decodeCommandBatch(packet)) {
        decodedCount += 1;
      }
    } catch {
      decodedCount = Math.max(0, packet.endSeq - packet.startSeq);
    }
    total += decodedCount;
  }
  return total;
}

/**
 * Creates a memory-bounded, RAM-only snapshot of a program run.
 * Hidden test cases or private metadata are never accepted or stored.
 */
export function createPinnedRunSnapshot(input: CreatePinnedRunInput): PinnedRunSnapshot {
  const capturedAtMs = input.capturedAtMs ?? Date.now();
  const id = input.id ?? `run-${input.workspace}-${capturedAtMs}`;
  const label = input.label?.trim().length ? input.label.trim() : "Festgehaltener Lauf";

  const clampedFiles: PinnedSourceFile[] = input.files
    .slice(0, MAX_COMPARE_FILES)
    .map((file) => {
      const clamped = clampString(file.content, MAX_COMPARE_SOURCE_CHARS);
      return {
        path: file.path,
        content: clamped.text,
        truncated: clamped.truncated,
      };
    });

  const stdinLines = (input.stdinLines ?? []).slice(0, MAX_COMPARE_STDIN_LINES);
  const clampedOut = clampString(input.stdout, MAX_COMPARE_OUTPUT_CHARS);
  const clampedErr = clampString(input.stderr ?? "", MAX_COMPARE_OUTPUT_CHARS);

  let stagePackets: readonly CommandBatchPacket[] | undefined;
  let stageSummary: StageRunSummary | undefined;
  if (input.stagePackets !== undefined && input.stagePackets.length > 0) {
    const truncated = input.stagePackets.length > MAX_COMPARE_STAGE_PACKETS;
    stagePackets = truncated
      ? input.stagePackets.slice(0, MAX_COMPARE_STAGE_PACKETS)
      : input.stagePackets;
    stageSummary = {
      packetCount: stagePackets.length,
      commandCount: countStageCommands(stagePackets),
      truncated,
    };
  }

  let sqlResult: SqlComparableResult | undefined;
  if (input.sqlResult !== undefined) {
    const truncated = input.sqlResult.rows.length > MAX_COMPARE_SQL_ROWS;
    sqlResult = {
      columns: [...input.sqlResult.columns],
      rows: truncated
        ? input.sqlResult.rows.slice(0, MAX_COMPARE_SQL_ROWS)
        : input.sqlResult.rows,
      truncated: Boolean(input.sqlResult.truncated) || truncated,
    };
  }

  return {
    id,
    label,
    workspace: input.workspace,
    capturedAtMs,
    exitStatus: input.exitStatus,
    files: clampedFiles,
    stdinLines,
    stdout: clampedOut.text,
    stderr: clampedErr.text,
    stdoutTruncated: clampedOut.truncated,
    stderrTruncated: clampedErr.truncated,
    ...(stagePackets !== undefined ? { stagePackets } : {}),
    ...(stageSummary !== undefined ? { stageSummary } : {}),
    ...(sqlResult !== undefined ? { sqlResult } : {}),
  };
}

/**
 * Appends a snapshot to a bounded RAM-only list (evicting oldest entries past `maxCount`).
 */
export function pinRunSnapshot(
  existing: readonly PinnedRunSnapshot[],
  next: PinnedRunSnapshot,
  maxCount = MAX_PINNED_RUN_SNAPSHOTS,
): readonly PinnedRunSnapshot[] {
  const limit = Math.max(1, Math.min(MAX_PINNED_RUN_SNAPSHOTS, Math.floor(maxCount)));
  const filtered = existing.filter((s) => s.id !== next.id);
  const combined = [...filtered, next];
  if (combined.length <= limit) {
    return combined;
  }
  return combined.slice(combined.length - limit);
}

export function removePinnedRunSnapshot(
  existing: readonly PinnedRunSnapshot[],
  id: string,
): readonly PinnedRunSnapshot[] {
  return existing.filter((s) => s.id !== id);
}

export function clearPinnedRunSnapshots(): readonly PinnedRunSnapshot[] {
  return [];
}

/**
 * Determines whether a workspace's ephemeral RAM-only debug/comparison state
 * must be cleared due to a session/task/workspace switch of the same language.
 * Triggers when `sessionKey` changes OR when a multi-file workspace replaces
 * its entire set of file IDs (zero overlap with the previous non-empty set).
 */
export function shouldResetWorkspaceSession(input: {
  readonly prevSessionKey: string | undefined;
  readonly nextSessionKey: string | undefined;
  readonly prevProjectFileIds?: readonly number[];
  readonly nextProjectFileIds?: readonly number[];
}): boolean {
  if (
    input.prevSessionKey !== undefined &&
    input.nextSessionKey !== undefined &&
    input.prevSessionKey !== input.nextSessionKey
  ) {
    return true;
  }
  if (
    (input.prevSessionKey === undefined) !== (input.nextSessionKey === undefined) &&
    (input.prevSessionKey !== undefined || input.nextSessionKey !== undefined)
  ) {
    return true;
  }
  const prevIds = input.prevProjectFileIds;
  const nextIds = input.nextProjectFileIds;
  if (
    prevIds !== undefined &&
    nextIds !== undefined &&
    prevIds.length > 0 &&
    nextIds.length > 0
  ) {
    const prevSet = new Set(prevIds);
    const hasOverlap = nextIds.some((id) => prevSet.has(id));
    if (!hasOverlap) {
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Text / Stdout / Stderr Run Comparison
// ---------------------------------------------------------------------------

export type RunLineDiffKind = "same" | "changed" | "added" | "removed";

export interface RunLineDiffEntry {
  readonly lineNumber: number;
  readonly baseline: string | null;
  readonly current: string | null;
  readonly kind: RunLineDiffKind;
  /** 1-based column of the first differing character when `kind === "changed"`. */
  readonly firstDiffColumn?: number;
}

export interface RunFirstDeviation {
  readonly stream: "stdout" | "stderr";
  readonly lineNumber: number;
  readonly column: number;
  readonly baselineLine: string | null;
  readonly currentLine: string | null;
  readonly summaryDe: string;
}

export interface RunTextComparisonResult {
  readonly identical: boolean;
  readonly inputsMatch: boolean;
  readonly comparable: boolean;
  readonly warningDe: string | null;
  readonly stdoutLines: readonly RunLineDiffEntry[];
  readonly stderrLines: readonly RunLineDiffEntry[];
  readonly firstDeviation: RunFirstDeviation | null;
  readonly changedLineCount: number;
}

function splitOutputLines(text: string): readonly string[] {
  if (text.length === 0) {
    return [];
  }
  const normalized = text.replace(/\r\n/g, "\n");
  const raw = normalized.split("\n");
  if (raw.length > 0 && raw[raw.length - 1] === "") {
    raw.pop();
  }
  return raw;
}

function findFirstDiffColumn(a: string, b: string): number {
  const minLen = Math.min(a.length, b.length);
  for (let i = 0; i < minLen; i += 1) {
    if (a.charCodeAt(i) !== b.charCodeAt(i)) {
      return i + 1;
    }
  }
  return minLen + 1;
}

function compareLineLists(
  baselineLines: readonly string[],
  currentLines: readonly string[],
  stream: "stdout" | "stderr",
): {
  readonly entries: readonly RunLineDiffEntry[];
  readonly firstDeviation: RunFirstDeviation | null;
  readonly changedCount: number;
} {
  const maxLines = Math.max(baselineLines.length, currentLines.length);
  const entries: RunLineDiffEntry[] = [];
  let firstDeviation: RunFirstDeviation | null = null;
  let changedCount = 0;

  for (let i = 0; i < maxLines; i += 1) {
    const lineNumber = i + 1;
    const baseLine = i < baselineLines.length ? baselineLines[i]! : null;
    const curLine = i < currentLines.length ? currentLines[i]! : null;

    if (baseLine === curLine) {
      entries.push({
        lineNumber,
        baseline: baseLine,
        current: curLine,
        kind: "same",
      });
      continue;
    }

    changedCount += 1;
    let kind: RunLineDiffKind;
    let diffCol = 1;
    if (baseLine === null) {
      kind = "added";
    } else if (curLine === null) {
      kind = "removed";
    } else {
      kind = "changed";
      diffCol = findFirstDiffColumn(baseLine, curLine);
    }

    entries.push({
      lineNumber,
      baseline: baseLine,
      current: curLine,
      kind,
      ...(kind === "changed" ? { firstDiffColumn: diffCol } : {}),
    });

    if (firstDeviation === null) {
      const streamLabel = stream === "stderr" ? "Fehlerausgabe" : "Ausgabe";
      const summaryDe =
        kind === "added"
          ? `Erste Abweichung in ${streamLabel}, Zeile ${lineNumber}: zusätzliche Zeile im aktuellen Lauf.`
          : kind === "removed"
            ? `Erste Abweichung in ${streamLabel}, Zeile ${lineNumber}: Zeile fehlt im aktuellen Lauf.`
            : `Erste Abweichung in ${streamLabel}, Zeile ${lineNumber}, Spalte ${diffCol}.`;
      firstDeviation = {
        stream,
        lineNumber,
        column: diffCol,
        baselineLine: baseLine,
        currentLine: curLine,
        summaryDe,
      };
    }
  }

  return { entries, firstDeviation, changedCount };
}

export function areStdinLinesEqual(
  a: readonly string[],
  b: readonly string[],
): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Compares a pinned baseline run against the current run deterministically,
 * highlighting the first differing line/column and flagging input or status mismatches.
 */
export function compareRunOutputs(
  baseline: PinnedRunSnapshot,
  current: {
    readonly exitStatus: string;
    readonly stdinLines: readonly string[];
    readonly stdout: string;
    readonly stderr?: string;
  },
): RunTextComparisonResult {
  const inputsMatch = areStdinLinesEqual(baseline.stdinLines, current.stdinLines);
  const currentHasRun = current.exitStatus !== "idle" && current.exitStatus !== "cancelled";
  const comparable = inputsMatch && currentHasRun;

  let warningDe: string | null = null;
  if (!currentHasRun) {
    warningDe = "Aktueller Lauf noch nicht abgeschlossen — Ergebnis nicht vergleichbar.";
  } else if (!inputsMatch) {
    warningDe = "Unterschiedliche Eingaben — Ergebnis nicht direkt vergleichbar.";
  } else if (baseline.stdoutTruncated || baseline.stderrTruncated) {
    warningDe = "Hinweis: Die gespeicherte Ausgabe wurde aus Speichergründen gekürzt.";
  }

  const outCmp = compareLineLists(
    splitOutputLines(baseline.stdout),
    splitOutputLines(current.stdout),
    "stdout",
  );
  const errCmp = compareLineLists(
    splitOutputLines(baseline.stderr),
    splitOutputLines(current.stderr ?? ""),
    "stderr",
  );

  const firstDeviation = outCmp.firstDeviation ?? errCmp.firstDeviation;
  const changedLineCount = outCmp.changedCount + errCmp.changedCount;
  const identical =
    changedLineCount === 0 && baseline.exitStatus === current.exitStatus;

  return {
    identical,
    inputsMatch,
    comparable,
    warningDe,
    stdoutLines: outCmp.entries,
    stderrLines: errCmp.entries,
    firstDeviation,
    changedLineCount,
  };
}

// ---------------------------------------------------------------------------
// Read-Only Source Diff (Never mutates active code)
// ---------------------------------------------------------------------------

export interface SourceDiffLine {
  readonly kind: "same" | "added" | "removed";
  readonly baselineLineNumber: number | null;
  readonly currentLineNumber: number | null;
  readonly text: string;
}

export interface FileSourceDiff {
  readonly path: string;
  readonly identical: boolean;
  readonly addedCount: number;
  readonly removedCount: number;
  readonly lines: readonly SourceDiffLine[];
}

/**
 * Computes a deterministic LCS-backed line diff for read-only display.
 * Falls back to linear line comparison for very large files to guarantee O(N) safety.
 */
export function computeTextLineDiff(
  baselineText: string,
  currentText: string,
): {
  readonly lines: readonly SourceDiffLine[];
  readonly addedCount: number;
  readonly removedCount: number;
  readonly identical: boolean;
} {
  if (baselineText === currentText) {
    const raw = baselineText.length === 0 ? [] : baselineText.replace(/\r\n/g, "\n").split("\n");
    return {
      lines: raw.map((text, idx) => ({
        kind: "same" as const,
        baselineLineNumber: idx + 1,
        currentLineNumber: idx + 1,
        text,
      })),
      addedCount: 0,
      removedCount: 0,
      identical: true,
    };
  }

  const a = baselineText.length === 0 ? [] : baselineText.replace(/\r\n/g, "\n").split("\n");
  const b = currentText.length === 0 ? [] : currentText.replace(/\r\n/g, "\n").split("\n");

  const n = a.length;
  const m = b.length;

  // Bounded DP for files up to 400 lines each; linear fallback above to stay fast on iPads.
  if (n * m > 160_000) {
    const lines: SourceDiffLine[] = [];
    const max = Math.max(n, m);
    let addedCount = 0;
    let removedCount = 0;
    for (let i = 0; i < max; i += 1) {
      const left = i < n ? a[i]! : null;
      const right = i < m ? b[i]! : null;
      if (left === right && left !== null) {
        lines.push({
          kind: "same",
          baselineLineNumber: i + 1,
          currentLineNumber: i + 1,
          text: left,
        });
      } else {
        if (left !== null) {
          removedCount += 1;
          lines.push({
            kind: "removed",
            baselineLineNumber: i + 1,
            currentLineNumber: null,
            text: left,
          });
        }
        if (right !== null) {
          addedCount += 1;
          lines.push({
            kind: "added",
            baselineLineNumber: null,
            currentLineNumber: i + 1,
            text: right,
          });
        }
      }
    }
    return { lines, addedCount, removedCount, identical: false };
  }

  const dp = new Int32Array((n + 1) * (m + 1));
  const stride = m + 1;
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      if (a[i] === b[j]) {
        dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)]! + 1;
      } else {
        const down = dp[(i + 1) * stride + j]!;
        const right = dp[i * stride + (j + 1)]!;
        dp[i * stride + j] = down >= right ? down : right;
      }
    }
  }

  const lines: SourceDiffLine[] = [];
  let i = 0;
  let j = 0;
  let addedCount = 0;
  let removedCount = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      lines.push({
        kind: "same",
        baselineLineNumber: i + 1,
        currentLineNumber: j + 1,
        text: a[i]!,
      });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!) {
      removedCount += 1;
      lines.push({
        kind: "removed",
        baselineLineNumber: i + 1,
        currentLineNumber: null,
        text: a[i]!,
      });
      i += 1;
    } else {
      addedCount += 1;
      lines.push({
        kind: "added",
        baselineLineNumber: null,
        currentLineNumber: j + 1,
        text: b[j]!,
      });
      j += 1;
    }
  }
  while (i < n) {
    removedCount += 1;
    lines.push({
      kind: "removed",
      baselineLineNumber: i + 1,
      currentLineNumber: null,
      text: a[i]!,
    });
    i += 1;
  }
  while (j < m) {
    addedCount += 1;
    lines.push({
      kind: "added",
      baselineLineNumber: null,
      currentLineNumber: j + 1,
      text: b[j]!,
    });
    j += 1;
  }

  return {
    lines,
    addedCount,
    removedCount,
    identical: addedCount === 0 && removedCount === 0,
  };
}

export function computeSourceDiff(
  baselineFiles: readonly { readonly path: string; readonly content: string }[],
  currentFiles: readonly { readonly path: string; readonly content: string }[],
): readonly FileSourceDiff[] {
  const baseByPath = new Map<string, string>();
  for (const f of baselineFiles) {
    baseByPath.set(f.path, f.content);
  }
  const curByPath = new Map<string, string>();
  for (const f of currentFiles) {
    curByPath.set(f.path, f.content);
  }

  const allPaths = Array.from(new Set([...baseByPath.keys(), ...curByPath.keys()])).sort();
  return allPaths.map((path) => {
    const diff = computeTextLineDiff(baseByPath.get(path) ?? "", curByPath.get(path) ?? "");
    return {
      path,
      identical: diff.identical,
      addedCount: diff.addedCount,
      removedCount: diff.removedCount,
      lines: diff.lines,
    };
  });
}

// ---------------------------------------------------------------------------
// Turtle / Stage Comparison Helper
// ---------------------------------------------------------------------------

export type StageCompareViewMode = "baseline" | "current" | "overlay";

export interface StageComparisonResult {
  readonly comparable: boolean;
  readonly identical: boolean;
  readonly baselineCommandCount: number;
  readonly currentCommandCount: number;
  readonly firstDiffCommandIndex: number | null;
  readonly summaryDe: string;
}

function normalizeDecodedStageValue(value: unknown): unknown {
  if (typeof value === "number") {
    return Number.isFinite(value) ? Math.round(value * 1000) / 1000 : String(value);
  }
  if (Array.isArray(value)) {
    return value.map(normalizeDecodedStageValue);
  }
  if (ArrayBuffer.isView(value)) {
    return Array.from(value as unknown as ArrayLike<number>).map((n) =>
      Math.round(Number(n) * 1000) / 1000,
    );
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === "seq" || k === "anchor") {
        continue;
      }
      out[k] = normalizeDecodedStageValue(v);
    }
    return out;
  }
  return value;
}

function serializeDecodedStageCommand(mode: number, cmd: DecodedStageCommand): string {
  return `${mode}:${JSON.stringify(normalizeDecodedStageValue(cmd))}`;
}

function flattenStageCommandSignatures(packets: readonly CommandBatchPacket[]): readonly string[] {
  const sigs: string[] = [];
  for (const packet of packets) {
    try {
      for (const cmd of decodeCommandBatch(packet)) {
        sigs.push(serializeDecodedStageCommand(packet.mode, cmd));
      }
    } catch {
      sigs.push(`raw:${packet.mode}:${packet.ops.length}:${packet.floats.length}`);
    }
  }
  return sigs;
}

/**
 * Compares two Turtle/Stage command packet streams deterministically
 * and identifies the first differing drawing command.
 */
export function compareStageRuns(
  baselinePackets: readonly CommandBatchPacket[] | undefined,
  currentPackets: readonly CommandBatchPacket[] | undefined,
): StageComparisonResult {
  const base = baselinePackets ?? [];
  const cur = currentPackets ?? [];
  if (base.length === 0 && cur.length === 0) {
    return {
      comparable: false,
      identical: true,
      baselineCommandCount: 0,
      currentCommandCount: 0,
      firstDiffCommandIndex: null,
      summaryDe: "Keine Bühnen-Grafik in beiden Läufen vorhanden.",
    };
  }

  const baseSigs = flattenStageCommandSignatures(base);
  const curSigs = flattenStageCommandSignatures(cur);
  const minLen = Math.min(baseSigs.length, curSigs.length);

  for (let i = 0; i < minLen; i += 1) {
    if (baseSigs[i] !== curSigs[i]) {
      return {
        comparable: true,
        identical: false,
        baselineCommandCount: baseSigs.length,
        currentCommandCount: curSigs.length,
        firstDiffCommandIndex: i + 1,
        summaryDe: `Erste Abweichung auf der Bühne bei Zeichenbefehl #${i + 1} (${baseSigs.length} → ${curSigs.length} Befehle).`,
      };
    }
  }

  if (baseSigs.length !== curSigs.length) {
    const diffIdx = minLen + 1;
    return {
      comparable: true,
      identical: false,
      baselineCommandCount: baseSigs.length,
      currentCommandCount: curSigs.length,
      firstDiffCommandIndex: diffIdx,
      summaryDe: `Abweichung ab Zeichenbefehl #${diffIdx} (${baseSigs.length} → ${curSigs.length} Befehle).`,
    };
  }

  return {
    comparable: true,
    identical: true,
    baselineCommandCount: baseSigs.length,
    currentCommandCount: curSigs.length,
    firstDiffCommandIndex: null,
    summaryDe: `Bühnen-Ausgabe ist identisch (${curSigs.length} Zeichenbefehle).`,
  };
}

// ---------------------------------------------------------------------------
// SQL Result Comparison Helper (Shared engine for SQL reuse)
// ---------------------------------------------------------------------------

export interface SqlCellChange {
  readonly column: string;
  readonly baseline: SqlCellValue;
  readonly current: SqlCellValue;
}

export type SqlRowDiffKind = "unchanged" | "changed" | "added" | "removed";

export interface SqlRowDiffEntry {
  readonly rowIndex: number;
  readonly kind: SqlRowDiffKind;
  readonly keyValue?: string;
  readonly baselineRow: readonly SqlCellValue[] | null;
  readonly currentRow: readonly SqlCellValue[] | null;
  readonly changedCells: readonly SqlCellChange[];
}

export interface SqlComparisonResult {
  readonly comparable: boolean;
  readonly identical: boolean;
  readonly columnsMatch: boolean;
  readonly addedColumns: readonly string[];
  readonly removedColumns: readonly string[];
  readonly commonColumns: readonly string[];
  readonly rows: readonly SqlRowDiffEntry[];
  readonly addedRowCount: number;
  readonly removedRowCount: number;
  readonly changedRowCount: number;
  readonly unchangedRowCount: number;
  readonly firstDeviationDe: string | null;
  readonly warningDe: string | null;
}

function sqlCellKey(val: SqlCellValue): string {
  if (val === null) return "NULL";
  return `${typeof val}:${String(val)}`;
}

/**
 * Compares two SQL query results with deterministic column alignment and
 * optional primary-key / first-column row matching.
 */
export function compareSqlResults(
  baseline: SqlComparableResult,
  current: SqlComparableResult,
  options?: { readonly keyColumn?: string },
): SqlComparisonResult {
  const baseCols = baseline.columns;
  const curCols = current.columns;
  const baseColIdx = new Map<string, number>();
  baseCols.forEach((c, idx) => baseColIdx.set(c, idx));
  const curColIdx = new Map<string, number>();
  curCols.forEach((c, idx) => curColIdx.set(c, idx));

  const commonColumns = curCols.filter((c) => baseColIdx.has(c));
  const addedColumns = curCols.filter((c) => !baseColIdx.has(c));
  const removedColumns = baseCols.filter((c) => !curColIdx.has(c));
  const columnsMatch =
    addedColumns.length === 0 &&
    removedColumns.length === 0 &&
    baseCols.length === curCols.length &&
    baseCols.every((c, idx) => curCols[idx] === c);

  if (commonColumns.length === 0 && (baseCols.length > 0 || curCols.length > 0)) {
    return {
      comparable: false,
      identical: false,
      columnsMatch: false,
      addedColumns,
      removedColumns,
      commonColumns: [],
      rows: [],
      addedRowCount: current.rows.length,
      removedRowCount: baseline.rows.length,
      changedRowCount: 0,
      unchangedRowCount: 0,
      firstDeviationDe: "Spalten stimmen nicht überein — keine gemeinsamen Spalten zum Vergleichen.",
      warningDe: "Unterschiedliche Spaltenstruktur — Zeilen können nicht direkt zugeordnet werden.",
    };
  }

  const keyCol =
    options?.keyColumn !== undefined &&
    baseColIdx.has(options.keyColumn) &&
    curColIdx.has(options.keyColumn)
      ? options.keyColumn
      : null;

  const entries: SqlRowDiffEntry[] = [];
  let addedRowCount = 0;
  let removedRowCount = 0;
  let changedRowCount = 0;
  let unchangedRowCount = 0;
  let firstDeviationDe: string | null = null;

  if (keyCol !== null) {
    const bKeyIdx = baseColIdx.get(keyCol)!;
    const cKeyIdx = curColIdx.get(keyCol)!;
    const baseByKey = new Map<string, readonly SqlCellValue[]>();
    for (const row of baseline.rows) {
      const k = sqlCellKey(row[bKeyIdx] ?? null);
      if (!baseByKey.has(k)) {
        baseByKey.set(k, row);
      }
    }
    const matchedKeys = new Set<string>();
    let rowIndex = 0;

    for (const curRow of current.rows) {
      rowIndex += 1;
      const k = sqlCellKey(curRow[cKeyIdx] ?? null);
      const baseRow = baseByKey.get(k) ?? null;
      if (baseRow === null) {
        addedRowCount += 1;
        entries.push({
          rowIndex,
          kind: "added",
          keyValue: String(curRow[cKeyIdx] ?? "NULL"),
          baselineRow: null,
          currentRow: curRow,
          changedCells: [],
        });
        if (firstDeviationDe === null) {
          firstDeviationDe = `Erste Abweichung: neue Zeile mit ${keyCol} = ${String(curRow[cKeyIdx] ?? "NULL")}.`;
        }
        continue;
      }

      matchedKeys.add(k);
      const changedCells: SqlCellChange[] = [];
      for (const col of commonColumns) {
        const bVal = baseRow[baseColIdx.get(col)!] ?? null;
        const cVal = curRow[curColIdx.get(col)!] ?? null;
        if (sqlCellKey(bVal) !== sqlCellKey(cVal)) {
          changedCells.push({ column: col, baseline: bVal, current: cVal });
        }
      }
      if (changedCells.length === 0) {
        unchangedRowCount += 1;
        entries.push({
          rowIndex,
          kind: "unchanged",
          keyValue: String(curRow[cKeyIdx] ?? "NULL"),
          baselineRow: baseRow,
          currentRow: curRow,
          changedCells: [],
        });
      } else {
        changedRowCount += 1;
        entries.push({
          rowIndex,
          kind: "changed",
          keyValue: String(curRow[cKeyIdx] ?? "NULL"),
          baselineRow: baseRow,
          currentRow: curRow,
          changedCells,
        });
        if (firstDeviationDe === null) {
          const firstCell = changedCells[0]!;
          firstDeviationDe = `Erste Abweichung bei ${keyCol} = ${String(curRow[cKeyIdx] ?? "NULL")}, Spalte „${firstCell.column}“: ${String(firstCell.baseline ?? "NULL")} → ${String(firstCell.current ?? "NULL")}.`;
        }
      }
    }

    for (const baseRow of baseline.rows) {
      const k = sqlCellKey(baseRow[bKeyIdx] ?? null);
      if (matchedKeys.has(k)) {
        continue;
      }
      rowIndex += 1;
      removedRowCount += 1;
      entries.push({
        rowIndex,
        kind: "removed",
        keyValue: String(baseRow[bKeyIdx] ?? "NULL"),
        baselineRow: baseRow,
        currentRow: null,
        changedCells: [],
      });
      if (firstDeviationDe === null) {
        firstDeviationDe = `Erste Abweichung: Zeile mit ${keyCol} = ${String(baseRow[bKeyIdx] ?? "NULL")} fehlt im aktuellen Ergebnis.`;
      }
    }
  } else {
    const maxRows = Math.max(baseline.rows.length, current.rows.length);
    for (let i = 0; i < maxRows; i += 1) {
      const rowIndex = i + 1;
      const baseRow = i < baseline.rows.length ? baseline.rows[i]! : null;
      const curRow = i < current.rows.length ? current.rows[i]! : null;

      if (baseRow === null && curRow !== null) {
        addedRowCount += 1;
        entries.push({
          rowIndex,
          kind: "added",
          baselineRow: null,
          currentRow: curRow,
          changedCells: [],
        });
        if (firstDeviationDe === null) {
          firstDeviationDe = `Erste Abweichung in Zeile ${rowIndex}: zusätzliche Ergebniszeile.`;
        }
      } else if (curRow === null && baseRow !== null) {
        removedRowCount += 1;
        entries.push({
          rowIndex,
          kind: "removed",
          baselineRow: baseRow,
          currentRow: null,
          changedCells: [],
        });
        if (firstDeviationDe === null) {
          firstDeviationDe = `Erste Abweichung in Zeile ${rowIndex}: Ergebniszeile fehlt.`;
        }
      } else if (baseRow !== null && curRow !== null) {
        const changedCells: SqlCellChange[] = [];
        for (const col of commonColumns) {
          const bVal = baseRow[baseColIdx.get(col)!] ?? null;
          const cVal = curRow[curColIdx.get(col)!] ?? null;
          if (sqlCellKey(bVal) !== sqlCellKey(cVal)) {
            changedCells.push({ column: col, baseline: bVal, current: cVal });
          }
        }
        if (changedCells.length === 0) {
          unchangedRowCount += 1;
          entries.push({
            rowIndex,
            kind: "unchanged",
            baselineRow: baseRow,
            currentRow: curRow,
            changedCells: [],
          });
        } else {
          changedRowCount += 1;
          entries.push({
            rowIndex,
            kind: "changed",
            baselineRow: baseRow,
            currentRow: curRow,
            changedCells,
          });
          if (firstDeviationDe === null) {
            const firstCell = changedCells[0]!;
            firstDeviationDe = `Erste Abweichung in Zeile ${rowIndex}, Spalte „${firstCell.column}“: ${String(firstCell.baseline ?? "NULL")} → ${String(firstCell.current ?? "NULL")}.`;
          }
        }
      }
    }
  }

  const identical =
    columnsMatch &&
    addedRowCount === 0 &&
    removedRowCount === 0 &&
    changedRowCount === 0;

  let warningDe: string | null = null;
  if (!columnsMatch) {
    warningDe = "Hinweis: Spaltenanzahl oder Spaltenreihenfolge unterscheidet sich.";
  } else if (baseline.truncated || current.truncated) {
    warningDe = "Hinweis: Sehr große Ergebnismenge wurde auf das Speicherlimit gekürzt.";
  }

  return {
    comparable: true,
    identical,
    columnsMatch,
    addedColumns,
    removedColumns,
    commonColumns,
    rows: entries,
    addedRowCount,
    removedRowCount,
    changedRowCount,
    unchangedRowCount,
    firstDeviationDe,
    warningDe,
  };
}

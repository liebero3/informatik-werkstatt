import type { BeamerWorkspaceView, RealtimeEvent } from "@oide/contracts";

export type BeamerCompareMode = "single" | "split" | "toggle";
export type BeamerFontScale = "md" | "lg" | "xl";
export type BeamerActivePane = "a" | "b";

export interface BeamerPaneOptions {
  readonly excerptStartLine?: number | undefined;
  readonly excerptEndLine?: number | undefined;
  readonly highlightLines: readonly number[];
}

export interface BeamerProjectionState {
  readonly workspaces: readonly BeamerWorkspaceView[];
  readonly frozenBySlotId: Readonly<Record<string, BeamerWorkspaceView>>;
  readonly primarySlotId: string | null;
  readonly primaryLabel: string | null;
  readonly secondarySlotId: string | null;
  readonly secondaryLabel: string | null;
  readonly compareMode: BeamerCompareMode;
  readonly activePane: BeamerActivePane;
  readonly fontScale: BeamerFontScale;
  readonly lineWrap: boolean;
  readonly paused: boolean;
  readonly primaryOptions: BeamerPaneOptions;
  readonly secondaryOptions: BeamerPaneOptions;
  readonly statusMessage: string;
}

export interface BeamerSlicedLine {
  readonly lineNumber: number;
  readonly text: string;
  readonly highlighted: boolean;
}

export interface BeamerSlicedCode {
  readonly lines: readonly BeamerSlicedLine[];
  readonly totalLines: number;
  readonly effectiveStart: number;
  readonly effectiveEnd: number;
  readonly isExcerpt: boolean;
}

export function createInitialBeamerProjectionState(
  initialStatus = "Warte auf Kopplung aus dem Lehrer-Cockpit…",
): BeamerProjectionState {
  return {
    workspaces: [],
    frozenBySlotId: {},
    primarySlotId: null,
    primaryLabel: null,
    secondarySlotId: null,
    secondaryLabel: null,
    compareMode: "single",
    activePane: "a",
    fontScale: "lg",
    lineWrap: false,
    paused: false,
    primaryOptions: { highlightLines: [] },
    secondaryOptions: { highlightLines: [] },
    statusMessage: initialStatus,
  };
}

/**
 * Parses a teacher-entered highlight specification like "2, 5-7, 12" into
 * sorted, unique 1-based line numbers (capped at 128 entries).
 */
export function parseHighlightLinesInput(raw: string): number[] {
  const result = new Set<number>();
  const tokens = raw
    .split(/[,;\s]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);

  for (const token of tokens) {
    if (result.size >= 128) {
      break;
    }
    const rangeMatch = /^(\d+)\s*[-–]\s*(\d+)$/.exec(token);
    if (rangeMatch !== null) {
      const a = Number.parseInt(rangeMatch[1]!, 10);
      const b = Number.parseInt(rangeMatch[2]!, 10);
      if (a >= 1 && b >= 1) {
        const start = Math.min(a, b);
        const end = Math.max(a, b);
        for (let ln = start; ln <= end && result.size < 128; ln++) {
          result.add(ln);
        }
      }
      continue;
    }
    if (/^\d+$/.test(token)) {
      const ln = Number.parseInt(token, 10);
      if (ln >= 1) {
        result.add(ln);
      }
    }
  }

  return [...result].sort((a, b) => a - b);
}

/**
 * Formats sorted positive line numbers into compact range notation (e.g. "2, 5-7, 12").
 */
export function formatHighlightLinesInput(lines: readonly number[]): string {
  const unique = [...new Set(lines.filter((n) => Number.isInteger(n) && n >= 1))].sort(
    (a, b) => a - b,
  );
  if (unique.length === 0) {
    return "";
  }
  const parts: string[] = [];
  let rangeStart = unique[0]!;
  let prev = unique[0]!;
  for (let i = 1; i < unique.length; i++) {
    const cur = unique[i]!;
    if (cur === prev + 1) {
      prev = cur;
    } else {
      parts.push(rangeStart === prev ? `${rangeStart}` : `${rangeStart}-${prev}`);
      rangeStart = cur;
      prev = cur;
    }
  }
  parts.push(rangeStart === prev ? `${rangeStart}` : `${rangeStart}-${prev}`);
  return parts.join(", ");
}

/**
 * Slices source text into 1-based numbered lines with optional excerpt bounds and highlight flags.
 */
export function sliceBeamerCodeLines(
  content: string,
  startLine?: number,
  endLine?: number,
  highlightLines: readonly number[] = [],
): BeamerSlicedCode {
  const allLines = content.split(/\r?\n/);
  const totalLines = allLines.length;
  if (totalLines === 0) {
    return {
      lines: [],
      totalLines: 0,
      effectiveStart: 1,
      effectiveEnd: 0,
      isExcerpt: false,
    };
  }

  const rawStart =
    startLine !== undefined && Number.isInteger(startLine) && startLine >= 1
      ? Math.min(startLine, totalLines)
      : 1;
  const rawEnd =
    endLine !== undefined && Number.isInteger(endLine) && endLine >= 1
      ? Math.min(endLine, totalLines)
      : totalLines;

  const effectiveStart = Math.min(rawStart, rawEnd);
  const effectiveEnd = Math.max(rawStart, rawEnd);
  const highlightSet = new Set(highlightLines);

  const lines: BeamerSlicedLine[] = [];
  for (let ln = effectiveStart; ln <= effectiveEnd; ln++) {
    lines.push({
      lineNumber: ln,
      text: allLines[ln - 1] ?? "",
      highlighted: highlightSet.has(ln),
    });
  }

  return {
    lines,
    totalLines,
    effectiveStart,
    effectiveEnd,
    isExcerpt: effectiveStart > 1 || effectiveEnd < totalLines,
  };
}

export type EffectiveBeamerLayout = "empty" | "single" | "toggle" | "split";

/**
 * Resolves the effective classroom projection layout:
 * - Single solution -> "single"
 * - Two solutions on Full HD (>= 1280 px) with "split" -> "split" (side-by-side)
 * - Two solutions on compact beamers (<= 1024 px / < 1280 px) -> defaults to "toggle"
 *   (A / B switchable) unless the user explicitly overrides with forceSplit.
 */
export function resolveBeamerCompareLayout(
  viewportWidth: number,
  requestedMode: BeamerCompareMode,
  hasPrimary: boolean,
  hasSecondary: boolean,
  forceSplitOnCompact = false,
): EffectiveBeamerLayout {
  if (!hasPrimary && !hasSecondary) {
    return "empty";
  }
  if (!hasPrimary || !hasSecondary || requestedMode === "single") {
    return "single";
  }
  if (requestedMode === "toggle") {
    return "toggle";
  }
  if (viewportWidth >= 1280 || forceSplitOnCompact) {
    return "split";
  }
  return "toggle";
}

function buildFrozenSnapshotMap(
  workspaces: readonly BeamerWorkspaceView[],
  existingFrozen: Readonly<Record<string, BeamerWorkspaceView>>,
  primarySlotId: string | null,
  secondarySlotId: string | null,
): Record<string, BeamerWorkspaceView> {
  const allowedBySlot = new Map<string, BeamerWorkspaceView>();
  for (const ws of workspaces) {
    allowedBySlot.set(ws.slotId, ws);
  }
  const map: Record<string, BeamerWorkspaceView> = {};
  for (const slotId of [primarySlotId, secondarySlotId]) {
    if (slotId === null) {
      continue;
    }
    const live = allowedBySlot.get(slotId);
    if (live === undefined) {
      continue;
    }
    // Preserve existing frozen snapshot while paused if still permitted by server.
    map[slotId] = existingFrozen[slotId] ?? live;
  }
  return map;
}

/**
 * Applies a `beamer.snapshot` SSE event to the projection state.
 */
export function applyBeamerSnapshotEvent(
  state: BeamerProjectionState,
  event: Extract<RealtimeEvent, { type: "beamer.snapshot" }>,
): BeamerProjectionState {
  const nextPrimarySlotId = event.slotId;
  const nextPrimaryLabel = event.anonymousLabel;
  const nextSecondarySlotId = event.secondarySlotId ?? null;
  const nextSecondaryLabel =
    nextSecondarySlotId !== null
      ? (event.secondaryAnonymousLabel ?? "Lösung B")
      : null;
  const nextCompareMode: BeamerCompareMode =
    nextSecondarySlotId !== null
      ? event.compareMode === "toggle"
        ? "toggle"
        : "split"
      : "single";
  const nextActivePane: BeamerActivePane =
    event.activePane ?? (nextSecondarySlotId !== null ? state.activePane : "a");
  const nextPaused = event.paused ?? state.paused;

  const nextFrozenBySlotId = nextPaused
    ? buildFrozenSnapshotMap(
        state.workspaces,
        state.frozenBySlotId,
        nextPrimarySlotId,
        nextSecondarySlotId,
      )
    : {};

  const statusLabel =
    nextSecondaryLabel !== null
      ? `Vergleich: ${nextPrimaryLabel} & ${nextSecondaryLabel}`
      : `Projiziert: ${nextPrimaryLabel}`;

  return {
    ...state,
    frozenBySlotId: nextFrozenBySlotId,
    primarySlotId: nextPrimarySlotId,
    primaryLabel: nextPrimaryLabel,
    secondarySlotId: nextSecondarySlotId,
    secondaryLabel: nextSecondaryLabel,
    compareMode: nextCompareMode,
    activePane: nextActivePane,
    fontScale: event.fontScale ?? state.fontScale,
    lineWrap: event.lineWrap ?? state.lineWrap,
    paused: nextPaused,
    primaryOptions: {
      ...(event.excerptStartLine !== undefined
        ? { excerptStartLine: event.excerptStartLine }
        : {}),
      ...(event.excerptEndLine !== undefined
        ? { excerptEndLine: event.excerptEndLine }
        : {}),
      highlightLines: event.highlightLines ?? [],
    },
    secondaryOptions: {
      ...(event.secondaryExcerptStartLine !== undefined
        ? { excerptStartLine: event.secondaryExcerptStartLine }
        : {}),
      ...(event.secondaryExcerptEndLine !== undefined
        ? { excerptEndLine: event.secondaryExcerptEndLine }
        : {}),
      highlightLines: event.secondaryHighlightLines ?? [],
    },
    statusMessage: nextPaused ? `${statusLabel} (Pausiert)` : statusLabel,
  };
}

/**
 * Applies a `beamer.optout` SSE event with ZERO retention of revoked solutions:
 * - Immediately purges the revoked workspace from `workspaces` AND `frozenBySlotId`
 *   (even when paused, sliced, or highlighted!).
 * - In single view: blanks the stage immediately.
 * - In 2-solution comparison: purges only the revoked solution and keeps the remaining
 *   non-revoked solution visible (or blanks the stage if none remains).
 */
export function applyBeamerOptOutEvent(
  state: BeamerProjectionState,
  event: Extract<RealtimeEvent, { type: "beamer.optout" }>,
): BeamerProjectionState {
  if (!event.optedOut) {
    return state;
  }

  const matchingSlot = event.slotId ?? `slot-${event.workspaceId}`;
  const remainingWorkspaces = state.workspaces.filter(
    (item) => item.slotId !== matchingSlot,
  );

  // Purge any frozen copy of the revoked workspace immediately (even while paused).
  const nextFrozen: Record<string, BeamerWorkspaceView> = {};
  for (const [slotKey, ws] of Object.entries(state.frozenBySlotId)) {
    if (slotKey !== matchingSlot) {
      nextFrozen[slotKey] = ws;
    }
  }

  const primaryRevoked = state.primarySlotId === matchingSlot;
  const secondaryRevoked = state.secondarySlotId === matchingSlot;

  let nextPrimarySlotId = primaryRevoked ? null : state.primarySlotId;
  let nextPrimaryLabel = primaryRevoked ? null : state.primaryLabel;
  let nextPrimaryOptions = primaryRevoked
    ? { highlightLines: [] }
    : state.primaryOptions;

  let nextSecondarySlotId = secondaryRevoked ? null : state.secondarySlotId;
  let nextSecondaryLabel = secondaryRevoked ? null : state.secondaryLabel;
  let nextSecondaryOptions = secondaryRevoked
    ? { highlightLines: [] }
    : state.secondaryOptions;

  let nextCompareMode = state.compareMode;
  let nextActivePane = state.activePane;
  let nextStatusMessage = state.statusMessage;

  if (primaryRevoked && nextSecondarySlotId !== null) {
    // Promote remaining non-revoked solution B so comparison cleanly degrades to single view.
    nextPrimarySlotId = nextSecondarySlotId;
    nextPrimaryLabel = nextSecondaryLabel;
    nextPrimaryOptions = nextSecondaryOptions;
    nextSecondarySlotId = null;
    nextSecondaryLabel = null;
    nextSecondaryOptions = { highlightLines: [] };
    nextCompareMode = "single";
    nextActivePane = "a";
    nextStatusMessage =
      "Eine Lösung wurde ausgeblendet (Freigabe widerrufen).";
  } else if (secondaryRevoked && nextPrimarySlotId !== null) {
    nextCompareMode = "single";
    nextActivePane = "a";
    nextStatusMessage =
      "Zweite Lösung wurde ausgeblendet (Freigabe widerrufen).";
  } else if (primaryRevoked || secondaryRevoked) {
    nextCompareMode = "single";
    nextActivePane = "a";
    nextStatusMessage =
      "Projektion ausgeblendet (Beamer-Schutz aktiviert).";
  }

  return {
    ...state,
    workspaces: remainingWorkspaces,
    frozenBySlotId: nextFrozen,
    primarySlotId: nextPrimarySlotId,
    primaryLabel: nextPrimaryLabel,
    secondarySlotId: nextSecondarySlotId,
    secondaryLabel: nextSecondaryLabel,
    compareMode: nextCompareMode,
    activePane: nextActivePane,
    primaryOptions: nextPrimaryOptions,
    secondaryOptions: nextSecondaryOptions,
    statusMessage: nextStatusMessage,
  };
}

/**
 * Authoritatively reconciles state against a freshly fetched `GET /api/v2/beamer/workspaces`
 * payload (on initial load, snapshot refresh, or SSE reconnect).
 * Any slot absent from `freshWorkspaces` is immediately purged from `frozenBySlotId`
 * and staged slots so revoked solutions NEVER survive pause or reconnect.
 */
export function reconcileBeamerWorkspaces(
  state: BeamerProjectionState,
  freshWorkspaces: readonly BeamerWorkspaceView[],
): BeamerProjectionState {
  const allowedBySlot = new Map<string, BeamerWorkspaceView>();
  for (const ws of freshWorkspaces) {
    allowedBySlot.set(ws.slotId, ws);
  }

  // Keep frozen snapshots ONLY for slots still permitted by the server.
  const nextFrozen: Record<string, BeamerWorkspaceView> = {};
  if (state.paused) {
    for (const [slotKey, frozenWs] of Object.entries(state.frozenBySlotId)) {
      if (allowedBySlot.has(slotKey)) {
        nextFrozen[slotKey] = frozenWs;
      }
    }
    // If a newly staged slot was not yet in frozenBySlotId when paused, capture it now.
    for (const slotKey of [state.primarySlotId, state.secondarySlotId]) {
      if (slotKey !== null && nextFrozen[slotKey] === undefined) {
        const liveWs = allowedBySlot.get(slotKey);
        if (liveWs !== undefined) {
          nextFrozen[slotKey] = liveWs;
        }
      }
    }
  }

  const primaryMissing =
    state.primarySlotId !== null && !allowedBySlot.has(state.primarySlotId);
  const secondaryMissing =
    state.secondarySlotId !== null && !allowedBySlot.has(state.secondarySlotId);

  let nextPrimarySlotId = primaryMissing ? null : state.primarySlotId;
  let nextPrimaryLabel = primaryMissing ? null : state.primaryLabel;
  let nextPrimaryOptions = primaryMissing
    ? { highlightLines: [] }
    : state.primaryOptions;

  let nextSecondarySlotId = secondaryMissing ? null : state.secondarySlotId;
  let nextSecondaryLabel = secondaryMissing ? null : state.secondaryLabel;
  let nextSecondaryOptions = secondaryMissing
    ? { highlightLines: [] }
    : state.secondaryOptions;

  let nextCompareMode = state.compareMode;
  let nextActivePane = state.activePane;
  let nextStatusMessage = state.statusMessage;

  if (primaryMissing && nextSecondarySlotId !== null) {
    nextPrimarySlotId = nextSecondarySlotId;
    nextPrimaryLabel = nextSecondaryLabel;
    nextPrimaryOptions = nextSecondaryOptions;
    nextSecondarySlotId = null;
    nextSecondaryLabel = null;
    nextSecondaryOptions = { highlightLines: [] };
    nextCompareMode = "single";
    nextActivePane = "a";
    nextStatusMessage =
      "Eine Lösung wurde ausgeblendet (Freigabe widerrufen).";
  } else if (secondaryMissing && nextPrimarySlotId !== null) {
    nextCompareMode = "single";
    nextActivePane = "a";
    nextStatusMessage =
      "Zweite Lösung wurde ausgeblendet (Freigabe widerrufen).";
  } else if (primaryMissing || secondaryMissing) {
    nextCompareMode = "single";
    nextActivePane = "a";
    nextStatusMessage =
      "Projektion ausgeblendet (Beamer-Schutz aktiviert).";
  }

  return {
    ...state,
    workspaces: freshWorkspaces,
    frozenBySlotId: nextFrozen,
    primarySlotId: nextPrimarySlotId,
    primaryLabel: nextPrimaryLabel,
    secondarySlotId: nextSecondarySlotId,
    secondaryLabel: nextSecondaryLabel,
    compareMode: nextCompareMode,
    activePane: nextActivePane,
    primaryOptions: nextPrimaryOptions,
    secondaryOptions: nextSecondaryOptions,
    statusMessage: nextStatusMessage,
  };
}

/**
 * Resolves the workspace to display for a given slotId, guaranteeing that
 * revoked workspaces (absent from `state.workspaces`) are NEVER returned even when paused.
 */
export function resolveDisplayedWorkspace(
  state: BeamerProjectionState,
  slotId: string | null,
): BeamerWorkspaceView | null {
  if (slotId === null) {
    return null;
  }
  const live = state.workspaces.find((ws) => ws.slotId === slotId) ?? null;
  if (live === null) {
    return null;
  }
  if (state.paused) {
    return state.frozenBySlotId[slotId] ?? live;
  }
  return live;
}

/**
 * Immediately clears all workspaces, frozen snapshots, and staged slots when
 * authentication/authorization fails (HTTP 401/403) or when a teacher logs out.
 */
export function clearBeamerProjectionState(
  statusMessage: string,
): BeamerProjectionState {
  return createInitialBeamerProjectionState(statusMessage);
}

/**
 * Monotonic request sequence + AbortController guard preventing stale HTTP
 * responses from resurrecting revoked solutions after `beamer.optout`, logout,
 * or a newer fetch.
 */
export interface BeamerFetchGuard {
  beginFetch(): { readonly seq: number; readonly signal: AbortSignal };
  isCurrent(seq: number): boolean;
  invalidate(): void;
}

export function createBeamerFetchGuard(): BeamerFetchGuard {
  let currentSeq = 0;
  let activeController: AbortController | null = null;

  const invalidate = () => {
    currentSeq += 1;
    if (activeController !== null) {
      activeController.abort();
      activeController = null;
    }
  };

  return {
    beginFetch() {
      invalidate();
      const controller = new AbortController();
      activeController = controller;
      return { seq: currentSeq, signal: controller.signal };
    },
    isCurrent(seq: number) {
      return seq === currentSeq;
    },
    invalidate,
  };
}

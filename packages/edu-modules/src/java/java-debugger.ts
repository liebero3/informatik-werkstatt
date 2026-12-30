/**
 * Source-Line Java Debugger & Change-Highlight Engine (Issue #121, #183).
 *
 * Pure clean-room helper layer on top of `@oide/java-engine` `RegisterVm` +
 * `captureHeapSnapshot`. All positions come from the line table the compiler writes for each
 * function; nothing is guessed from the source text.
 *
 * What one step is:
 * - The debugger stops *before* a line runs. Several statements on one line are one step.
 * - Within a call it stops when another line starts, and again on the same line when a loop
 *   begins its next pass. A loop header therefore shows up once per check of its condition,
 *   including the check that ends the loop.
 * - Entering a method, also in another file or recursively, stops at its first line.
 * - After the call it stops once more on the calling line if that line still has work to do
 *   (`returnedFrom` is set), e.g. storing the result or running the next statement on it.
 * - Compiler-generated code and the standard library have no lines and are skipped.
 *
 * Breakpoints do not depend on steps: they stop as soon as the program gets to their line, also in
 * the middle of a statement across several lines; see `LineEntryTracker`.
 *
 * Every step is recorded as a full snapshot. Going back only moves along that recording; the VM
 * stays at the newest step, so output is never produced twice.
 *
 * Zero DOM dependencies, zero browser storage, zero `innerHTML`.
 */

import {
  OpCode,
  findInnermostSourceFrame,
  findTrapLocation,
  lookupSourceLocation,
  type SourceLocation,
  type SourceStepPoint,
} from "@oide/java-engine/bytecode";
import type {
  CompiledJavaArtifact,
  JavaDatabasePort,
  JavaExecutionExitStatus,
  JavaHostRuntime,
} from "@oide/java-engine/compiler";
import {
  captureHeapSnapshot,
  detectPointerIncidents,
  formatJavaMethodNameDe,
  formatPrimitiveValue,
  LineEntryTracker,
  LocalVariableTracker,
  type HeapObjectSnapshot,
  type HeapSnapshot,
  type HeapValue,
  type PointerIncident,
} from "@oide/java-engine/inspector";
import {
  compileAndRunJavaWithStdlib,
  detectJavaCompilationMode,
} from "@oide/java-engine/stdlib";
import type { CompilationUnitMode, Diagnostic } from "@oide/java-engine/contracts";
import { withQualifiedNames, type SourceFileInput } from "@oide/java-engine/semantics";
import type { HeapStats, RegisterVm, VmTrap } from "@oide/java-engine/vm";
import { TurtleEngine } from "@oide/stage/core";
import type { CommandBatchPacket } from "@oide/contracts/stage-protocol";

/** Breakpoint lines (1-based) per source file URI. */
export type JavaBreakpoints = ReadonlyMap<string, ReadonlySet<number>>;

export type VariableChangeStatus = "created" | "changed" | "unchanged";

export interface DebugVariableDiff {
  readonly name: string;
  readonly previousValue: string | null;
  readonly currentValue: string;
  readonly status: VariableChangeStatus;
}

export type HeapObjectChangeKind = "created" | "changed" | "orphaned";

export interface HeapObjectDiff {
  readonly objId: number;
  readonly className: string;
  readonly kind: HeapObjectChangeKind;
  readonly summaryDe: string;
}

export interface DebugStepRecord {
  readonly sourceStepIndex: number;
  readonly vmStepIndex: number;
  readonly pc: number;
  readonly functionId: number;
  readonly functionName: string;
  readonly displayMethodName: string;
  readonly callDepth: number;
  /** Call depth of the learner's method shown in this step (below `callDepth` inside the stdlib). */
  readonly frameDepth: number;
  /** Source file of `line`; `null` once the program has ended. */
  readonly uri: string | null;
  readonly line: number | null;
  /** Method that has just returned to the middle of `line`, otherwise `null`. */
  readonly returnedFrom: string | null;
  /** Lines the program arrives at with this step and before the next one, each pass anew. */
  readonly enteredLines: readonly SourceLocation[];
  readonly lineText: string;
  readonly isInternalVmFrame: boolean;
  readonly halted: boolean;
  readonly trap: VmTrap | null;
  /** Line that caused `trap`. */
  readonly trapLocation: SourceLocation | null;
  readonly heapStats: HeapStats;
  readonly heapSnapshot: HeapSnapshot;
  readonly pointerIncidents: readonly PointerIncident[];
  readonly variableDiffs: readonly DebugVariableDiff[];
  readonly heapDiffs: readonly HeapObjectDiff[];
  /** Length of the program's output so far; see `getJavaDebugStdout`. */
  readonly stdoutLength: number;
  /** The same for `printStackTrace()`; see `getJavaDebugStderr`. */
  readonly stderrLength: number;
  /** Number of stage packets so far; see `getJavaDebugStagePackets`. */
  readonly stagePacketCount: number;
  /** `true` once the program has drawn something. */
  readonly hasStageOutput: boolean;
}

export interface SourcePreviewLine {
  readonly lineNumber: number;
  readonly text: string;
  readonly isActive: boolean;
  readonly hasBreakpoint: boolean;
}

export interface WatchTimelineEntry {
  readonly sourceStepIndex: number;
  readonly line: number | null;
  readonly value: string;
  readonly changed: boolean;
}

const MAX_VM_STEPS_PER_SOURCE_STEP = 250_000;
const MAX_VM_STEPS_FOR_CONTINUE = 250_000;
/** Oldest steps are dropped beyond this; "Bis Haltepunkt" also pauses after as many steps. */
const MAX_RECORDED_SOURCE_STEPS = 2_000;
/** Every step looks at all objects: with very many of them, "Bis Haltepunkt" pauses earlier. */
const MAX_OBJECTS_FOR_CONTINUE = 5_000_000;

function splitLines(source: string): string[] {
  return source.split(/\r\n|\r|\n/);
}

/** File name of a project URI, e.g. `ws:///Zaehler.java` -> `Zaehler.java`. */
export function formatJavaFileName(uri: string): string {
  return uri.replace(/^ws:\/+/, "");
}

export { formatJavaMethodNameDe };

export function formatHeapValueDe(value: HeapValue): string {
  switch (value.kind) {
    case "null":
      return "null";
    case "prim":
      return formatPrimitiveValue(value);
    case "string":
      return `"${value.value}"`;
    case "ref":
      return value.wrapped === undefined
        ? `Objekt #${value.objId}`
        : `${value.wrapped.text} (${value.wrapped.className} #${value.objId})`;
  }
}

function serializeHeapObjectSignature(obj: HeapObjectSnapshot): string {
  const fieldsPart = obj.fields
    .map((f) => `${f.name}=${formatHeapValueDe(f.value)}`)
    .join(",");
  const elemsPart = obj.elements
    ? obj.elements.map((e) => formatHeapValueDe(e)).join(",")
    : "";
  return `${obj.className}|r=${obj.reachable ? 1 : 0}|t=${obj.tombstone ? 1 : 0}|adt=${obj.adtSummary ?? ""}|f=${fieldsPart}|e=${elemsPart}`;
}

/**
 * Computes synchronized variable diffs and affected heap objects between two snapshots for the
 * call at `frameDepth`. `minCallDepth` is the lowest call depth reached in between: a deeper call
 * is a new one, even if the same method was at that depth before.
 */
export function diffJavaSnapshots(
  prevSnap: HeapSnapshot | null,
  currSnap: HeapSnapshot,
  options: {
    readonly frameDepth: number;
    readonly minCallDepth: number;
    readonly showVmDetails: boolean;
  },
): {
  readonly variableDiffs: readonly DebugVariableDiff[];
  readonly heapDiffs: readonly HeapObjectDiff[];
} {
  const { frameDepth, showVmDetails } = options;
  const currFrame = currSnap.stackFrames.find((f) => f.depth === frameDepth) ?? null;
  const prevFrame =
    frameDepth <= options.minCallDepth
      ? (prevSnap?.stackFrames.find((f) => f.depth === frameDepth) ?? null)
      : null;

  const prevLocalsByName = new Map<string, string>();
  if (prevFrame !== null) {
    for (const slot of prevFrame.locals) {
      if (!showVmDetails && (slot.name.startsWith("$") || slot.name === "args")) {
        continue;
      }
      prevLocalsByName.set(slot.name, formatHeapValueDe(slot.value));
    }
  }

  const variableDiffs: DebugVariableDiff[] = [];
  if (currFrame !== null) {
    for (const slot of currFrame.locals) {
      if (!showVmDetails && (slot.name.startsWith("$") || slot.name === "args")) {
        continue;
      }
      const curText = formatHeapValueDe(slot.value);
      const prevText = prevLocalsByName.get(slot.name);
      if (prevText === undefined) {
        variableDiffs.push({
          name: slot.name,
          previousValue: null,
          currentValue: curText,
          status: prevFrame !== null ? "created" : "unchanged",
        });
      } else if (prevText !== curText) {
        variableDiffs.push({
          name: slot.name,
          previousValue: prevText,
          currentValue: curText,
          status: "changed",
        });
      } else {
        variableDiffs.push({
          name: slot.name,
          previousValue: prevText,
          currentValue: curText,
          status: "unchanged",
        });
      }
    }
  }

  const prevObjsById = new Map<number, HeapObjectSnapshot>();
  if (prevSnap !== null) {
    for (const obj of prevSnap.objects) {
      prevObjsById.set(obj.objId, obj);
    }
  }

  const heapDiffs: HeapObjectDiff[] = [];
  for (const obj of currSnap.objects) {
    const prevObj = prevObjsById.get(obj.objId);
    if (prevObj === undefined) {
      if (obj.reachable) {
        heapDiffs.push({
          objId: obj.objId,
          className: obj.className,
          kind: "created",
          summaryDe: `${obj.className} #${obj.objId} neu erzeugt`,
        });
      }
      continue;
    }
    if (prevObj.reachable && !obj.reachable) {
      heapDiffs.push({
        objId: obj.objId,
        className: obj.className,
        kind: "orphaned",
        summaryDe: `${obj.className} #${obj.objId} nicht mehr erreichbar (verwaist)`,
      });
      continue;
    }
    if (serializeHeapObjectSignature(prevObj) !== serializeHeapObjectSignature(obj)) {
      const detail = obj.adtSummary ? ` (${obj.adtSummary})` : "";
      heapDiffs.push({
        objId: obj.objId,
        className: obj.className,
        kind: "changed",
        summaryDe: `${obj.className} #${obj.objId} verändert${detail}`,
      });
    }
  }

  return { variableDiffs, heapDiffs };
}

/**
 * Extracts a compact source preview around `activeLine` for mobile step display.
 */
export function extractSourcePreviewLines(
  source: string,
  activeLine: number | null,
  breakpoints: ReadonlySet<number>,
  radius = 1,
): readonly SourcePreviewLine[] {
  if (activeLine === null || activeLine < 1) {
    return [];
  }
  const allLines = source.replace(/\r\n/g, "\n").split("\n");
  if (activeLine > allLines.length) {
    return [];
  }
  const start = Math.max(1, activeLine - radius);
  const end = Math.min(allLines.length, activeLine + radius);
  const result: SourcePreviewLine[] = [];
  for (let lineNo = start; lineNo <= end; lineNo += 1) {
    result.push({
      lineNumber: lineNo,
      text: allLines[lineNo - 1] ?? "",
      isActive: lineNo === activeLine,
      hasBreakpoint: breakpoints.has(lineNo),
    });
  }
  return result;
}

/**
 * Builds the value history of a watched variable across recorded source steps.
 */
export function buildJavaWatchTimeline(
  steps: readonly DebugStepRecord[],
  currentIndex: number,
  watchName: string,
): readonly WatchTimelineEntry[] {
  const trimmed = watchName.trim();
  if (trimmed.length === 0 || currentIndex < 0) {
    return [];
  }
  const limit = Math.min(steps.length - 1, currentIndex);
  const timeline: WatchTimelineEntry[] = [];
  let prevVal: string | null = null;
  for (let i = 0; i <= limit; i += 1) {
    const step = steps[i]!;
    const found = step.variableDiffs.find((v) => v.name === trimmed);
    if (!found) {
      continue;
    }
    const changed = prevVal !== null && prevVal !== found.currentValue;
    timeline.push({
      sourceStepIndex: step.sourceStepIndex,
      line: step.line,
      value: found.currentValue,
      changed,
    });
    prevVal = found.currentValue;
  }
  return timeline;
}

export interface JavaDebugSession {
  readonly vm: RegisterVm;
  /** Also runs the VM; it must see every instruction. */
  readonly variables: LocalVariableTracker;
  /** Must see every instruction, too; see `runInstruction`. */
  readonly lines: LineEntryTracker;
  readonly artifact: CompiledJavaArtifact;
  readonly readString: ((objId: number) => string | null) | undefined;
  readonly runtime: Pick<JavaHostRuntime, "getStdout" | "getStdoutLength" | "getStderr" | "getStderrLength"> | undefined;
  readonly turtleEngine: TurtleEngine;
  /** Source lines of the learner's files as they were compiled, by URI. */
  readonly sources: ReadonlyMap<string, readonly string[]>;
  readonly stepPoints: readonly ReadonlyMap<number, SourceStepPoint>[];
  /** Lines with code by URI: a breakpoint can stop there. */
  readonly codeLines: ReadonlyMap<string, ReadonlySet<number>>;
  readonly steps: DebugStepRecord[];
  currentIndex: number;
  /** Optional cleanup hook (e.g. disposes an isolated SQLite session bound to this debug session). */
  readonly onDispose?: () => void;
}

/** Releases any external resources (such as an isolated SQLite debug database) held by a session. */
export function disposeJavaDebugSession(session: JavaDebugSession | null): void {
  if (session === null) {
    return;
  }
  session.onDispose?.();
}

export interface StartJavaDebugResult {
  readonly ok: boolean;
  readonly diagnostics: readonly Diagnostic[];
  readonly stdout: string;
  readonly stderr: string;
  readonly exitStatus: JavaExecutionExitStatus;
  readonly trap: VmTrap | null;
  readonly stagePackets: readonly CommandBatchPacket[];
  readonly hasStageOutput: boolean;
  readonly session: JavaDebugSession | null;
}

interface UserFrame {
  readonly uri: string;
  readonly line: number;
  readonly depth: number;
  readonly functionName: string;
}

function runInstruction(session: JavaDebugSession): void {
  session.variables.step();
  session.lines.update();
}

/** Position of `line` among the lines that the next instruction has reached, or -1. */
function indexOfEntered(session: JavaDebugSession, line: number | null): number {
  return session.lines.entered.findIndex((where) => where.line === line);
}

function hasBreakpoint(breakpoints: JavaBreakpoints, where: SourceLocation): boolean {
  return breakpoints.get(where.uri)?.has(where.line) === true;
}

/** Innermost call that runs the learner's code, with the line it is about to run (or failed on). */
function locateUserFrame(session: JavaDebugSession): UserFrame | null {
  const { vm, artifact, stepPoints } = session;
  const found = findInnermostSourceFrame(artifact.lineTable, vm.getCallStackSnapshot());
  if (found === null) {
    return null;
  }
  const { frame, location } = found;
  // A statement across several lines starts on its first line, not on that of its first operand.
  const statement =
    frame.depth === vm.currentCallDepth && vm.trap === null
      ? stepPoints[frame.functionId]?.get(frame.pc)
      : undefined;
  return {
    uri: location.uri,
    line: statement?.line ?? location.line,
    depth: frame.depth,
    functionName: frame.functionName,
  };
}

/** Records the current VM state as the newest step and makes it the current one. */
function recordStep(
  session: JavaDebugSession,
  options: {
    readonly minCallDepth: number;
    readonly returned: boolean;
    readonly showVmDetails: boolean;
    /** Breakpoint line that was reached. */
    readonly hit?: SourceLocation | undefined;
  },
): DebugStepRecord {
  const { vm, artifact, readString, turtleEngine } = session;
  const prev = session.steps[session.steps.length - 1] ?? null;
  const functionId = vm.currentFunctionId;
  const functionName = artifact.program.functions[functionId]?.name ?? `fn#${functionId}`;
  const frame = locateUserFrame(session);
  const location = frame !== null && options.hit !== undefined ? { ...frame, ...options.hit } : frame;
  const line = location?.line ?? null;
  const frameDepth = location?.depth ?? vm.currentCallDepth;

  // One instruction can reach two lines. Those behind `line` have not been shown yet.
  const firstEntered = prev?.vmStepIndex === vm.executedSteps ? indexOfEntered(session, prev.line) + 1 : 0;
  const lastEntered = options.showVmDetails ? undefined : indexOfEntered(session, line) + 1;

  const heapSnapshot = captureHeapSnapshot(vm, artifact, {
    ...(readString !== undefined ? { readString } : {}),
    ...(line !== null ? { line } : {}),
    hideLibraryFrames: !options.showVmDetails,
    variables: session.variables,
  });
  const { variableDiffs, heapDiffs } = diffJavaSnapshots(prev?.heapSnapshot ?? null, heapSnapshot, {
    frameDepth: options.showVmDetails ? vm.currentCallDepth : frameDepth,
    minCallDepth: options.minCallDepth,
    showVmDetails: options.showVmDetails,
  });

  const trapLocation =
    vm.trap !== null ? findTrapLocation(artifact.lineTable, vm.trap, vm.getCallStackSnapshot()) : null;
  const record: DebugStepRecord = {
    sourceStepIndex: (prev?.sourceStepIndex ?? 0) + 1,
    vmStepIndex: vm.executedSteps,
    pc: vm.currentPc,
    functionId,
    functionName: withQualifiedNames(functionName),
    displayMethodName:
      location === null && vm.isHalted
        ? "Programm"
        : formatJavaMethodNameDe(location?.functionName ?? functionName),
    callDepth: vm.currentCallDepth,
    frameDepth,
    uri: location?.uri ?? null,
    line,
    returnedFrom: options.returned ? (prev?.displayMethodName ?? null) : null,
    enteredLines: session.lines.entered.slice(firstEntered, lastEntered),
    lineText:
      location !== null
        ? (session.sources.get(location.uri)?.[location.line - 1] ?? "").trim()
        : "",
    isInternalVmFrame: lookupSourceLocation(artifact.lineTable, functionId, vm.currentPc) === null,
    halted: vm.isHalted,
    trap: vm.trap,
    trapLocation,
    heapStats: vm.heap.getStats(),
    heapSnapshot,
    pointerIncidents: detectIncidentsWithOrigin(prev, heapSnapshot, vm.trap, trapLocation),
    variableDiffs,
    heapDiffs,
    stdoutLength: session.runtime?.getStdoutLength() ?? 0,
    stderrLength: session.runtime?.getStderrLength() ?? 0,
    stagePacketCount: turtleEngine.getPackets().length,
    hasStageOutput:
      turtleEngine.drawnSegments.length > 0 ||
      turtleEngine.filledPolygons.length > 0 ||
      turtleEngine.dots.length > 0 ||
      turtleEngine.texts.length > 0,
  };

  session.steps.push(record);
  if (session.steps.length > MAX_RECORDED_SOURCE_STEPS) {
    session.steps.shift();
  }
  session.currentIndex = session.steps.length - 1;
  return record;
}

/**
 * Pointer incidents with the line that caused them. The debugger already stands in front of the
 * next line when a broken pointer shows up, so the cause is the line of the previous step. An
 * incident that persists keeps the line where it first appeared.
 */
function detectIncidentsWithOrigin(
  prev: DebugStepRecord | null,
  snapshot: HeapSnapshot,
  trap: VmTrap | null,
  trapLocation: SourceLocation | null,
): readonly PointerIncident[] {
  const incidents = detectPointerIncidents(prev?.heapSnapshot ?? null, snapshot, {
    ...(trap !== null ? { runtimeError: [trap.kind, trap.message].filter(Boolean).join(": ") } : {}),
  });
  return incidents.map((incident) => {
    const isRuntimeError = incident.kind === "NULL_DEREF_IMMINENT" || incident.kind === "ARRAY_OOB";
    const origin = isRuntimeError
      ? trapLocation
      : (prev?.pointerIncidents.find(
          (p) =>
            p.kind === incident.kind &&
            p.affectedObjectIds.join() === incident.affectedObjectIds.join(),
        ) ?? prev);
    const { line: _line, ...rest } = incident;
    return {
      ...rest,
      ...(origin?.line != null ? { line: origin.line } : {}),
      ...(origin?.uri != null ? { uri: origin.uri } : {}),
    };
  });
}

/** Runs the VM until the next step begins, a breakpoint is reached or the program ends. */
function advanceToNextStep(
  session: JavaDebugSession,
  breakpoints: JavaBreakpoints,
): {
  readonly minCallDepth: number;
  readonly returned: boolean;
  readonly hit?: SourceLocation | undefined;
} {
  const { vm, artifact, stepPoints, lines } = session;
  const from = session.steps[session.steps.length - 1]!;
  const enteredLines = [...from.enteredLines];
  const pass = (entered: readonly SourceLocation[]): void => {
    enteredLines.push(...entered);
    session.steps[session.steps.length - 1] = { ...from, enteredLines };
  };
  let minCallDepth = from.frameDepth;
  let callLine: number | null = null;

  // The instruction in front of which the program stands may have reached another line.
  const others = lines.entered.slice(indexOfEntered(session, from.line) + 1);
  const otherHit = others.find((where) => hasBreakpoint(breakpoints, where));
  if (otherHit !== undefined) return { minCallDepth, returned: false, hit: otherHit };
  if (others.length > 0) pass(others);

  for (let guard = 0; guard < MAX_VM_STEPS_PER_SOURCE_STEP; guard += 1) {
    const opcodeBefore = artifact.program.functions[vm.currentFunctionId]!.code[vm.currentPc]! & 0xff;
    runInstruction(session);
    if (vm.isHalted) {
      break;
    }
    // An exception also ends calls, but leaves no work on the line that made them.
    const hasReturned = opcodeBefore === OpCode.RET || opcodeBefore === OpCode.RET_VOID;
    const depth = vm.currentCallDepth;
    const functionId = vm.currentFunctionId;
    minCallDepth = Math.min(minCallDepth, depth);
    if (artifact.startValueFunctionIds.includes(functionId)) {
      continue;
    }

    const point = stepPoints[functionId]?.get(vm.currentPc);
    const hit = lines.entered.find((where) => hasBreakpoint(breakpoints, where));
    if (depth === minCallDepth && depth < from.frameDepth) {
      // Back in a calling method: either in the middle of a line or already at the next one.
      const lineAt = (pc: number): number | null =>
        lookupSourceLocation(artifact.lineTable, functionId, pc)?.line ?? null;
      if (hasReturned) callLine = lineAt(vm.currentPc - 1);
      if (point !== undefined) {
        return { minCallDepth, returned: point.line === callLine && !lines.isNewStart, hit };
      }
      // Neither dropping an unused result nor a jump, e.g. over the `else` branch, is work left
      // on this line: they only lead to the code that comes next.
      const pc = vm.currentPc;
      const isIdle = artifact.lineTable.functions[functionId]!.idlePcs.has(pc);
      if (!isIdle && lineAt(pc) !== null) {
        return { minCallDepth, returned: true, hit };
      }
    } else if (
      point !== undefined &&
      (depth > minCallDepth || lines.isNewStart || point.line !== from.line)
    ) {
      return { minCallDepth, returned: false, hit };
    }
    if (lines.entered.length > 0) {
      // In the middle of a statement.
      if (hit !== undefined) return { minCallDepth, returned: false, hit };
      pass(lines.entered);
    }
  }
  return { minCallDepth, returned: false };
}

/** Output of the program up to and including step `rec`. */
export function getJavaDebugStdout(session: JavaDebugSession, rec: DebugStepRecord): string {
  return session.runtime?.getStdout().slice(0, rec.stdoutLength) ?? "";
}

/** Traces printed by `printStackTrace()` up to and including step `rec`. */
export function getJavaDebugStderr(session: JavaDebugSession, rec: DebugStepRecord): string {
  return session.runtime?.getStderr().slice(0, rec.stderrLength) ?? "";
}

/** Everything drawn up to and including step `rec`. */
export function getJavaDebugStagePackets(
  session: JavaDebugSession,
  rec: DebugStepRecord,
): readonly CommandBatchPacket[] {
  return session.turtleEngine.getPackets().slice(0, rec.stagePacketCount);
}

/**
 * Line where a breakpoint on `line` takes effect: `line` itself or, if nothing is executed there,
 * the next line of the file with code. `null` if there is none.
 */
export function resolveJavaBreakpointLine(
  session: JavaDebugSession,
  uri: string,
  line: number,
): number | null {
  let next: number | null = null;
  for (const l of session.codeLines.get(uri) ?? []) {
    if (l >= line && (next === null || l < next)) next = l;
  }
  return next;
}

export interface ResolvedJavaBreakpoints {
  readonly breakpoints: JavaBreakpoints;
  /** Breakpoints without any line to stop at. They stay where they are. */
  readonly unreachable: readonly SourceLocation[];
}

/** Moves all breakpoints in the files of the session to lines where stepping can stop. */
export function resolveJavaBreakpoints(
  session: JavaDebugSession,
  breakpoints: JavaBreakpoints,
): ResolvedJavaBreakpoints {
  const resolved = new Map<string, ReadonlySet<number>>();
  const unreachable: SourceLocation[] = [];
  for (const [uri, lines] of breakpoints) {
    if (!session.sources.has(uri)) {
      resolved.set(uri, lines);
      continue;
    }
    const moved = new Set<number>();
    for (const line of lines) {
      const target = resolveJavaBreakpointLine(session, uri, line);
      if (target === null) unreachable.push({ uri, line });
      moved.add(target ?? line);
    }
    resolved.set(uri, moved);
  }
  return { breakpoints: resolved, unreachable };
}

/**
 * `true` while the project still contains every file of the session with the same text. Files
 * added since then do not matter.
 */
export function isJavaDebugSessionCurrent(
  session: JavaDebugSession,
  files: readonly SourceFileInput[],
): boolean {
  const current = new Map(files.map((f) => [f.uri, f.source]));
  for (const [uri, lines] of session.sources) {
    const source = current.get(uri);
    if (source === undefined || splitLines(source).join("\n") !== lines.join("\n")) {
      return false;
    }
  }
  return true;
}

/**
 * Initializes a Java Time-Travel debug session that stops at the first line of `main`. Initial
 * values of static fields are already set at that point. If they call constructors or methods
 * with a breakpoint, the session stops there first.
 */
export function startJavaDebugSession(options: {
  readonly source: string;
  readonly uri: string;
  readonly extraFiles?: readonly SourceFileInput[];
  readonly compilationMode?: CompilationUnitMode;
  readonly stdinLines?: readonly string[];
  readonly showVmDetails?: boolean;
  readonly breakpoints?: JavaBreakpoints;
  readonly databasePort?: JavaDatabasePort;
  readonly onDispose?: () => void;
}): StartJavaDebugResult {
  let disposed = false;
  const safeDispose = (): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    options.onDispose?.();
  };

  try {
    const compilationMode =
      options.compilationMode ??
      ((options.extraFiles?.length ?? 0) > 0 ? "standard" : detectJavaCompilationMode(options.source));
    const turtleEngine = new TurtleEngine();
    // Always pass the URI: lines, breakpoints and editor tabs are matched by it.
    const debugInputs: readonly SourceFileInput[] = [
      { uri: options.uri, source: options.source },
      ...(options.extraFiles ?? []),
    ];

    // stepBudget: 0 initializes RegisterVm at step 0 without running to $entry end!
    const res = compileAndRunJavaWithStdlib(debugInputs, {
      compilationMode,
      debug: true,
      stepBudget: 0,
      ...(options.stdinLines && options.stdinLines.length > 0
        ? { stdinLines: options.stdinLines }
        : {}),
      turtlePort: turtleEngine,
      ...(options.databasePort !== undefined ? { databasePort: options.databasePort } : {}),
    });

    if (!res.compiled || !res.vm || !res.artifact) {
      safeDispose();
      return {
        ok: false,
        diagnostics: res.diagnostics,
        stdout: res.stdout,
        stderr: res.stderr,
        exitStatus: res.exitStatus,
        trap: res.trap ?? null,
        stagePackets: [],
        hasStageOutput: false,
        session: null,
      };
    }

    const artifact = res.artifact;
    const lines = new LineEntryTracker(res.vm, artifact);
    const codeLines = new Map<string, Set<number>>();
    for (const { uri, line } of lines.listLocations()) {
      codeLines.set(uri, (codeLines.get(uri) ?? new Set()).add(line));
    }
    const session: JavaDebugSession = {
      vm: res.vm,
      lines,
      codeLines,
      variables: new LocalVariableTracker(res.vm, artifact),
      artifact,
      readString: res.readString,
      runtime: res.runtime,
      turtleEngine,
      sources: new Map(debugInputs.map((f) => [f.uri, splitLines(f.source)])),
      stepPoints: artifact.lineTable.functions.map((fn) => new Map(fn.steps.map((s) => [s.pc, s]))),
      steps: [],
      currentIndex: -1,
      ...(options.onDispose !== undefined ? { onDispose: safeDispose } : {}),
    };

    const showVmDetails = options.showVmDetails ?? false;
    let hit: SourceLocation | undefined;
    if (!showVmDetails) {
      const { vm, stepPoints } = session;
      const mainId = artifact.program.functions.findIndex((f) => f.name === artifact.mainMethodId);
      const { breakpoints } = resolveJavaBreakpoints(session, options.breakpoints ?? new Map());
      const atFirstStop = (): boolean => {
        if (vm.currentFunctionId === mainId && stepPoints[mainId]!.has(vm.currentPc)) return true;
        hit = lines.entered.find((where) => hasBreakpoint(breakpoints, where));
        return hit !== undefined;
      };
      for (
        let guard = 0;
        guard < MAX_VM_STEPS_PER_SOURCE_STEP && !vm.isHalted && !atFirstStop();
        guard += 1
      ) {
        runInstruction(session);
      }
    }
    const first = recordStep(session, { minCallDepth: 0, returned: false, showVmDetails, hit });

    return {
      ok: true,
      diagnostics: res.diagnostics,
      stdout: getJavaDebugStdout(session, first),
      stderr: session.runtime?.getStderr() ?? "",
      exitStatus: session.vm.trap !== null ? "trap" : "ok",
      trap: session.vm.trap,
      stagePackets: getJavaDebugStagePackets(session, first),
      hasStageOutput: first.hasStageOutput,
      session,
    };
  } catch (err) {
    safeDispose();
    throw err;
  }
}

/**
 * Advances the Java debug session by one source step (or one bytecode step when `showVmDetails`
 * is enabled), or up to a breakpoint before that. After going back it first replays the recorded
 * steps.
 */
export function stepJavaDebugForward(
  session: JavaDebugSession,
  options: { readonly showVmDetails?: boolean; readonly breakpoints?: JavaBreakpoints } = {},
): DebugStepRecord {
  if (session.currentIndex < session.steps.length - 1) {
    session.currentIndex += 1;
    return session.steps[session.currentIndex]!;
  }
  const from = session.steps[session.currentIndex]!;
  if (session.vm.isHalted) {
    return from;
  }
  if (options.showVmDetails === true) {
    runInstruction(session);
    return recordStep(session, {
      minCallDepth: Math.min(from.callDepth, session.vm.currentCallDepth),
      returned: false,
      showVmDetails: true,
    });
  }
  const progress = advanceToNextStep(session, options.breakpoints ?? new Map());
  return recordStep(session, { ...progress, showVmDetails: false });
}

/** Moves back to the previous recorded step, which also shows its own changes again. */
export function stepJavaDebugBack(session: JavaDebugSession): DebugStepRecord | null {
  session.currentIndex = Math.max(0, session.currentIndex - 1);
  return session.steps[session.currentIndex] ?? null;
}

export interface JavaDebugContinueResult {
  readonly step: DebugStepRecord;
  /** `true` if the program is still running and only paused because the run got too long. */
  readonly paused: boolean;
}

/**
 * Continues until a breakpoint line is reached or the program ends. Very long runs pause after
 * `MAX_RECORDED_SOURCE_STEPS` steps, or earlier with very many objects, and can be continued from there.
 */
export function continueJavaDebugSession(
  session: JavaDebugSession,
  options: {
    readonly breakpoints?: JavaBreakpoints;
    readonly showVmDetails?: boolean;
  } = {},
): JavaDebugContinueResult {
  const { breakpoints } = resolveJavaBreakpoints(session, options.breakpoints ?? new Map());
  const firstVmStep = session.vm.executedSteps;
  let step = session.steps[session.currentIndex]!;
  let objects = 0;

  for (let n = 0; n < MAX_RECORDED_SOURCE_STEPS && !step.halted && objects < MAX_OBJECTS_FOR_CONTINUE; n += 1) {
    if (session.vm.executedSteps - firstVmStep >= MAX_VM_STEPS_FOR_CONTINUE) {
      break;
    }
    step = stepJavaDebugForward(session, { ...options, breakpoints });
    objects += step.heapSnapshot.totalLiveObjects;
    // While repeating recorded steps, a line in the middle of a statement stops at that statement.
    if (step.enteredLines.some((where) => hasBreakpoint(breakpoints, where))) {
      return { step, paused: false };
    }
  }
  return { step, paused: !step.halted };
}

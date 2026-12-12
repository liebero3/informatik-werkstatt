/**
 * Source-Line Java Debugger & Change-Highlight Engine (Issue #121).
 *
 * Pure clean-room helper layer on top of `@oide/java-engine` `RegisterVm` +
 * `captureHeapSnapshot`. Maps bytecode execution to user source lines, skips
 * internal `$entry` / stdlib plumbing by default (toggleable via `showVmDetails`),
 * computes variable & heap-object diffs for both forward and backward stepping,
 * and maintains per-variable watch timelines.
 *
 * Zero DOM dependencies, zero browser storage, zero `innerHTML`.
 */

import { decodeOp, OpCode } from "@oide/java-engine/bytecode";
import type {
  CompiledJavaArtifact,
  JavaExecutionExitStatus,
} from "@oide/java-engine/compiler";
import {
  captureHeapSnapshot,
  detectPointerIncidents,
  type HeapObjectSnapshot,
  type HeapSnapshot,
  type HeapStackFrame,
  type HeapValue,
  type PointerIncident,
} from "@oide/java-engine/inspector";
import {
  compileAndRunJavaWithStdlib,
  detectJavaCompilationMode,
} from "@oide/java-engine/stdlib";
import type { CompilationUnitMode, Diagnostic } from "@oide/java-engine/contracts";
import type { SourceFileInput } from "@oide/java-engine/semantics";
import type { HeapStats, RegisterVm, VmTrap } from "@oide/java-engine/vm";
import { TurtleEngine } from "@oide/stage/core";
import type { CommandBatchPacket } from "@oide/contracts/stage-protocol";

export interface JavaSourceMethodInfo {
  readonly className: string;
  readonly methodName: string;
  readonly qualifiedName: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly executableLines: readonly number[];
  readonly lineTexts: ReadonlyMap<number, string>;
}

export interface JavaSourceIndex {
  readonly lines: readonly string[];
  readonly methodsByQualified: ReadonlyMap<string, JavaSourceMethodInfo>;
  readonly methodsByShortName: ReadonlyMap<string, readonly JavaSourceMethodInfo[]>;
  readonly userClassNames: ReadonlySet<string>;
}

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
  readonly line: number | null;
  readonly lineText: string;
  readonly isInternalVmFrame: boolean;
  readonly halted: boolean;
  readonly trap: VmTrap | null;
  readonly heapStats: HeapStats;
  readonly heapSnapshot: HeapSnapshot;
  readonly pointerIncidents: readonly PointerIncident[];
  readonly variableDiffs: readonly DebugVariableDiff[];
  readonly heapDiffs: readonly HeapObjectDiff[];
  readonly stdout: string;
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

const MAX_VM_STEPS_PER_SOURCE_STEP = 12_000;
const MAX_VM_STEPS_FOR_CONTINUE = 250_000;
const MAX_RECORDED_SOURCE_STEPS = 2_000;

const CLASS_DECL_RE = /\b(?:class|record|enum)\s+([A-Za-z_][A-Za-z0-9_]*)\b/;
const METHOD_DECL_RE =
  /^\s*(?:(?:public|private|protected|static|final|synchronized|abstract|default)\s+)*(?:<[^>]+>\s+)?(?:[A-Za-z_][A-Za-z0-9_<>\[\].,?\s]*\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\([^;]*\)\s*(?:throws\s+[A-Za-z0-9_.,\s]+)?\{?/;
const CONTROL_KEYWORD_RE = /^(?:if|for|while|switch|catch|synchronized|try|else|do)$/;

function stripLineComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === "\\" && (inSingle || inDouble)) {
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (!inSingle && !inDouble && ch === "/" && line[i + 1] === "/") {
      return line.slice(0, i);
    }
  }
  return line;
}

function countBracesOutsideStrings(code: string): { open: number; close: number } {
  let inSingle = false;
  let inDouble = false;
  let open = 0;
  let close = 0;
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i]!;
    if (ch === "\\" && (inSingle || inDouble)) {
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (!inSingle && !inDouble) {
      if (ch === "{") open += 1;
      else if (ch === "}") close += 1;
    }
  }
  return { open, close };
}

function isExecutableJavaLine(trimmed: string): boolean {
  if (trimmed.length === 0) return false;
  if (trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) return false;
  if (trimmed === "{" || trimmed === "}" || trimmed === "};" || trimmed === "else" || trimmed === "else {") {
    return false;
  }
  if (trimmed.startsWith("import ") || trimmed.startsWith("package ") || trimmed.startsWith("@")) {
    return false;
  }
  return true;
}

/**
 * Extracts user class names, method ranges, and executable statement line numbers
 * from Java source text (supporting both standard classes and JEP-512 compact source).
 */
export function buildJavaSourceIndex(
  source: string,
  defaultClassName = "Main",
): JavaSourceIndex {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const methodsByQualified = new Map<string, JavaSourceMethodInfo>();
  const methodsByShortName = new Map<string, JavaSourceMethodInfo[]>();
  const userClassNames = new Set<string>();

  const classStack: { name: string; depth: number }[] = [];
  let braceDepth = 0;
  let inBlockComment = false;

  interface ActiveMethod {
    className: string;
    methodName: string;
    startLine: number;
    bodyDepth: number;
    enteredBody: boolean;
    executableLines: number[];
    lineTexts: Map<number, string>;
  }
  let activeMethod: ActiveMethod | null = null;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNo = idx + 1;
    const rawLine = lines[idx]!;
    let clean = rawLine;

    if (inBlockComment) {
      const endIdx = clean.indexOf("*/");
      if (endIdx === -1) {
        continue;
      }
      clean = clean.slice(endIdx + 2);
      inBlockComment = false;
    }
    const blockStart = clean.indexOf("/*");
    if (blockStart !== -1) {
      const blockEnd = clean.indexOf("*/", blockStart + 2);
      if (blockEnd === -1) {
        clean = clean.slice(0, blockStart);
        inBlockComment = true;
      } else {
        clean = clean.slice(0, blockStart) + clean.slice(blockEnd + 2);
      }
    }

    const noComment = stripLineComment(clean);
    const trimmed = noComment.trim();
    const { open, close } = countBracesOutsideStrings(noComment);

    if (activeMethod === null) {
      const classMatch = CLASS_DECL_RE.exec(trimmed);
      if (classMatch && !trimmed.endsWith(";")) {
        const clsName = classMatch[1]!;
        userClassNames.add(clsName);
        classStack.push({ name: clsName, depth: braceDepth + (open > 0 ? 1 : 0) });
      } else if (trimmed.includes("(") && !trimmed.endsWith(";")) {
        const methodMatch = METHOD_DECL_RE.exec(trimmed);
        const candidateName = methodMatch?.[1];
        if (candidateName && !CONTROL_KEYWORD_RE.test(candidateName)) {
          const currentClass = classStack[classStack.length - 1]?.name ?? defaultClassName;
          if (classStack.length === 0) {
            userClassNames.add(defaultClassName);
          }
          const isConstructor = candidateName === currentClass;
          const normalizedMethod = isConstructor ? "<init>" : candidateName;
          const enteredBody = open > 0;
          activeMethod = {
            className: currentClass,
            methodName: normalizedMethod,
            startLine: lineNo,
            bodyDepth: braceDepth + 1,
            enteredBody,
            executableLines: [],
            lineTexts: new Map([[lineNo, rawLine.trim()]]),
          };
          // Single-line method like `public boolean isGreater(Patient other) { return this.id > other.id; }`
          if (enteredBody && close >= open) {
            const inner = trimmed.slice(trimmed.indexOf("{") + 1, trimmed.lastIndexOf("}")).trim();
            if (inner.length > 0) {
              activeMethod.executableLines.push(lineNo);
            }
            const qualifiedName = `${activeMethod.className}.${activeMethod.methodName}`;
            const info: JavaSourceMethodInfo = {
              className: activeMethod.className,
              methodName: activeMethod.methodName,
              qualifiedName,
              startLine: activeMethod.startLine,
              endLine: lineNo,
              executableLines:
                activeMethod.executableLines.length > 0 ? activeMethod.executableLines : [lineNo],
              lineTexts: activeMethod.lineTexts,
            };
            methodsByQualified.set(qualifiedName, info);
            const list = methodsByShortName.get(info.methodName) ?? [];
            list.push(info);
            methodsByShortName.set(info.methodName, list);
            activeMethod = null;
          }
        }
      }
    } else {
      if (!activeMethod.enteredBody && open > 0) {
        activeMethod.enteredBody = true;
      }
      if (isExecutableJavaLine(trimmed)) {
        activeMethod.executableLines.push(lineNo);
        activeMethod.lineTexts.set(lineNo, rawLine.trim());
      }
      const nextDepth = braceDepth + open - close;
      if (activeMethod.enteredBody && nextDepth < activeMethod.bodyDepth) {
        const qualifiedName = `${activeMethod.className}.${activeMethod.methodName}`;
        const info: JavaSourceMethodInfo = {
          className: activeMethod.className,
          methodName: activeMethod.methodName,
          qualifiedName,
          startLine: activeMethod.startLine,
          endLine: lineNo,
          executableLines:
            activeMethod.executableLines.length > 0
              ? activeMethod.executableLines
              : [activeMethod.startLine],
          lineTexts: activeMethod.lineTexts,
        };
        methodsByQualified.set(qualifiedName, info);
        const list = methodsByShortName.get(info.methodName) ?? [];
        list.push(info);
        methodsByShortName.set(info.methodName, list);
        activeMethod = null;
      }
    }

    braceDepth = Math.max(0, braceDepth + open - close);
    while (classStack.length > 0 && braceDepth < classStack[classStack.length - 1]!.depth) {
      classStack.pop();
    }
  }

  return {
    lines,
    methodsByQualified,
    methodsByShortName,
    userClassNames,
  };
}

/**
 * Resolves a VM function name (e.g. `Main.main`, `Main.main(String[])`, `Patient.<init>`, `$entry`)
 * to a user method in `sourceIndex`, returning `null` for internal VM or stdlib functions.
 */
export function resolveUserMethodForVmFunction(
  vmFunctionName: string,
  sourceIndex: JavaSourceIndex,
): JavaSourceMethodInfo | null {
  if (
    vmFunctionName === "$entry" ||
    vmFunctionName.includes("<clinit>") ||
    vmFunctionName.startsWith("fn#")
  ) {
    return null;
  }
  const withoutSig = vmFunctionName.replace(/\(.*$/, "").trim();
  const direct = sourceIndex.methodsByQualified.get(withoutSig);
  if (direct !== undefined) {
    return direct;
  }

  const dotIdx = withoutSig.lastIndexOf(".");
  if (dotIdx !== -1) {
    const cls = withoutSig.slice(0, dotIdx);
    const shortName = withoutSig.slice(dotIdx + 1);
    if (sourceIndex.userClassNames.has(cls)) {
      const candidates = sourceIndex.methodsByShortName.get(shortName);
      if (candidates && candidates.length > 0) {
        return candidates.find((c) => c.className === cls) ?? candidates[0]!;
      }
    }
    return null;
  }

  const byShort = sourceIndex.methodsByShortName.get(withoutSig);
  if (byShort && byShort.length === 1) {
    return byShort[0]!;
  }
  return null;
}

export function isInternalVmFunctionName(
  vmFunctionName: string,
  sourceIndex: JavaSourceIndex,
): boolean {
  return resolveUserMethodForVmFunction(vmFunctionName, sourceIndex) === null;
}

export function formatHeapValueDe(value: HeapValue): string {
  switch (value.kind) {
    case "null":
      return "null";
    case "prim":
      return String(value.value);
    case "string":
      return `"${value.value}"`;
    case "ref":
      return `Objekt #${value.objId}`;
  }
}

function findPrimaryDisplayFrame(
  snapshot: HeapSnapshot,
  sourceIndex: JavaSourceIndex,
  showVmDetails: boolean,
): HeapStackFrame | null {
  if (snapshot.stackFrames.length === 0) {
    return null;
  }
  if (showVmDetails) {
    return snapshot.stackFrames[snapshot.stackFrames.length - 1] ?? null;
  }
  for (let i = snapshot.stackFrames.length - 1; i >= 0; i -= 1) {
    const frame = snapshot.stackFrames[i]!;
    if (!isInternalVmFunctionName(frame.methodName, sourceIndex)) {
      return frame;
    }
  }
  return snapshot.stackFrames[snapshot.stackFrames.length - 1] ?? null;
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
 * Computes synchronized variable diffs and affected heap objects between two snapshots.
 */
export function diffJavaSnapshots(
  prevSnap: HeapSnapshot | null,
  currSnap: HeapSnapshot,
  sourceIndex: JavaSourceIndex,
  showVmDetails: boolean,
): {
  readonly variableDiffs: readonly DebugVariableDiff[];
  readonly heapDiffs: readonly HeapObjectDiff[];
} {
  const currFrame = findPrimaryDisplayFrame(currSnap, sourceIndex, showVmDetails);
  const prevFrame =
    prevSnap !== null ? findPrimaryDisplayFrame(prevSnap, sourceIndex, showVmDetails) : null;

  const prevLocalsByName = new Map<string, string>();
  if (prevFrame !== null && currFrame !== null && prevFrame.functionId === currFrame.functionId) {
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
          status: prevFrame !== null && prevFrame.functionId === currFrame.functionId ? "created" : "unchanged",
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
 * Estimates the 1-based source line within a user method from PC progress,
 * changed variables, and loop back-edges.
 */
function resolveLineForUserMethod(
  method: JavaSourceMethodInfo,
  pc: number,
  codeLength: number,
  prevPc: number | null,
  changedVarNames: readonly string[],
): number {
  const execLines = method.executableLines;
  if (execLines.length === 0) {
    return method.startLine;
  }

  // If a variable changed and uniquely matches an assignment/update line in this method, prefer it.
  if (changedVarNames.length > 0) {
    const ratio = codeLength > 1 ? Math.min(1, Math.max(0, pc / (codeLength - 1))) : 0;
    const expectedIdx = Math.round(ratio * (execLines.length - 1));
    let bestLine: number | null = null;
    let bestDist = Number.POSITIVE_INFINITY;

    for (let i = 0; i < execLines.length; i += 1) {
      const lineNo = execLines[i]!;
      const text = method.lineTexts.get(lineNo) ?? "";
      const matchesVar = changedVarNames.some((varName) => {
        const escaped = varName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        return new RegExp(`\\b${escaped}\\b`).test(text);
      });
      if (matchesVar) {
        const dist = Math.abs(i - expectedIdx);
        if (dist < bestDist) {
          bestDist = dist;
          bestLine = lineNo;
        }
      }
    }
    if (bestLine !== null) {
      return bestLine;
    }
  }

  // Detect backward jump (loop iteration): snap to nearest preceding for/while header if present.
  if (prevPc !== null && pc < prevPc) {
    const ratio = codeLength > 1 ? Math.min(1, Math.max(0, pc / (codeLength - 1))) : 0;
    const idx = Math.min(execLines.length - 1, Math.max(0, Math.floor(ratio * execLines.length)));
    for (let i = idx; i >= 0; i -= 1) {
      const lineNo = execLines[i]!;
      const text = method.lineTexts.get(lineNo) ?? "";
      if (/^\s*(?:for|while|do)\b/.test(text)) {
        return lineNo;
      }
    }
  }

  const ratio = codeLength > 1 ? Math.min(1, Math.max(0, pc / (codeLength - 1))) : 0;
  const lineIndex = Math.min(
    execLines.length - 1,
    Math.max(0, Math.floor(ratio * execLines.length)),
  );
  return execLines[lineIndex]!;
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
  readonly artifact: CompiledJavaArtifact;
  readonly readString: ((objId: number) => string | null) | undefined;
  readonly runtime: { readonly getStdout: () => string; readonly getStderr: () => string } | undefined;
  readonly turtleEngine: TurtleEngine;
  readonly sourceIndex: JavaSourceIndex;
  readonly functionNames: readonly string[];
  readonly steps: DebugStepRecord[];
  currentIndex: number;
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

function captureStepRecord(
  session: JavaDebugSession,
  sourceStepIndex: number,
  prevSnap: HeapSnapshot | null,
  prevPc: number | null,
  showVmDetails: boolean,
): DebugStepRecord {
  const { vm, artifact, readString, sourceIndex, functionNames } = session;
  const fnId = vm.currentFunctionId;
  const fnName = functionNames[fnId] ?? `fn#${fnId}`;
  const fnCode = artifact.program.functions[fnId];
  const userMethod = resolveUserMethodForVmFunction(fnName, sourceIndex);
  const isInternal = userMethod === null;

  const rawSnap = captureHeapSnapshot(vm, artifact, {
    ...(readString !== undefined ? { readString } : {}),
  });
  const { variableDiffs, heapDiffs } = diffJavaSnapshots(
    prevSnap,
    rawSnap,
    sourceIndex,
    showVmDetails,
  );
  const changedNames = variableDiffs
    .filter((v) => v.status === "changed" || v.status === "created")
    .map((v) => v.name);

  const line =
    userMethod !== null
      ? resolveLineForUserMethod(
          userMethod,
          vm.currentPc,
          fnCode?.code.length ?? 1,
          prevPc,
          changedNames,
        )
      : null;

  const enrichedSnap: HeapSnapshot =
    line !== null ? { ...rawSnap, line } : rawSnap;

  const runtimeError = vm.trap ? `${vm.trap.kind}: ${vm.trap.message}` : undefined;
  const pointerIncidents = detectPointerIncidents(prevSnap, enrichedSnap, {
    ...(runtimeError !== undefined ? { runtimeError } : {}),
  });

  const lineText =
    line !== null ? (sourceIndex.lines[line - 1] ?? "").trim() : `${fnName} (PC ${vm.currentPc})`;

  const displayMethodName =
    userMethod !== null
      ? userMethod.className.startsWith("$")
        ? userMethod.methodName
        : userMethod.qualifiedName
      : fnName;

  return {
    sourceStepIndex,
    vmStepIndex: vm.executedSteps,
    pc: vm.currentPc,
    functionId: fnId,
    functionName: fnName,
    displayMethodName,
    callDepth: vm.currentCallDepth,
    line,
    lineText,
    isInternalVmFrame: isInternal,
    halted: vm.isHalted,
    trap: vm.trap,
    heapStats: vm.heap.getStats(),
    heapSnapshot: enrichedSnap,
    pointerIncidents,
    variableDiffs,
    heapDiffs,
    stdout: session.runtime?.getStdout() ?? "",
  };
}

/**
 * Initializes a Java Time-Travel debug session starting cleanly at the first
 * meaningful user source line (never at step 15 in `$entry`!).
 */
export function startJavaDebugSession(options: {
  readonly source: string;
  readonly uri: string;
  readonly extraFiles?: readonly SourceFileInput[];
  readonly compilationMode?: CompilationUnitMode;
  readonly stdinLines?: readonly string[];
  readonly showVmDetails?: boolean;
}): StartJavaDebugResult {
  const compilationMode =
    options.compilationMode ??
    ((options.extraFiles?.length ?? 0) > 0 ? "standard" : detectJavaCompilationMode(options.source));
  const turtleEngine = new TurtleEngine();
  const debugInputs: string | readonly SourceFileInput[] =
    (options.extraFiles?.length ?? 0) > 0
      ? [{ uri: options.uri, source: options.source }, ...(options.extraFiles ?? [])]
      : options.source;

  // stepBudget: 0 initializes RegisterVm at step 0 without running to $entry end!
  const res = compileAndRunJavaWithStdlib(debugInputs, {
    compilationMode,
    debug: true,
    stepBudget: 0,
    ...(options.stdinLines && options.stdinLines.length > 0
      ? { stdinLines: options.stdinLines }
      : {}),
    turtlePort: turtleEngine,
  });

  if (!res.compiled || !res.vm || !res.artifact) {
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

  const sourceIndex = buildJavaSourceIndex(options.source, res.artifact.entryClassName);
  const functionNames = res.artifact.program.functions.map((f) => f.name);
  const session: JavaDebugSession = {
    vm: res.vm,
    artifact: res.artifact,
    readString: res.readString,
    runtime: res.runtime,
    turtleEngine,
    sourceIndex,
    functionNames,
    steps: [],
    currentIndex: -1,
  };

  // Advance past $entry / static initialization until we enter the first user method.
  const showVmDetails = options.showVmDetails ?? false;
  if (!showVmDetails) {
    let guard = 0;
    while (
      guard < MAX_VM_STEPS_PER_SOURCE_STEP &&
      !session.vm.isHalted &&
      session.vm.trap === null
    ) {
      const curFn = functionNames[session.vm.currentFunctionId] ?? "";
      if (!isInternalVmFunctionName(curFn, sourceIndex)) {
        break;
      }
      session.vm.stepForward();
      guard += 1;
    }
  }

  const initialRecord = captureStepRecord(session, 1, null, null, showVmDetails);
  session.steps.push(initialRecord);
  session.currentIndex = 0;

  const packets = turtleEngine.getPackets();
  const drewAnything =
    turtleEngine.drawnSegments.length > 0 ||
    turtleEngine.filledPolygons.length > 0 ||
    turtleEngine.dots.length > 0 ||
    turtleEngine.texts.length > 0;

  return {
    ok: true,
    diagnostics: res.diagnostics,
    stdout: session.runtime?.getStdout() ?? "",
    stderr: session.runtime?.getStderr() ?? "",
    exitStatus: session.vm.trap !== null ? "trap" : "ok",
    trap: session.vm.trap,
    stagePackets: packets,
    hasStageOutput: drewAnything,
    session,
  };
}

/**
 * Advances the Java debug session by one meaningful source step (or one bytecode step
 * when `showVmDetails` is enabled). Reuses already-recorded future steps if rewound.
 */
export function stepJavaDebugForward(
  session: JavaDebugSession,
  options: {
    readonly showVmDetails?: boolean;
    readonly breakpoints?: ReadonlySet<number>;
  } = {},
): DebugStepRecord {
  const showVmDetails = options.showVmDetails ?? false;

  // If we stepped back earlier, replay forward along recorded timeline cleanly.
  if (session.currentIndex < session.steps.length - 1) {
    const target = session.steps[session.currentIndex + 1]!;
    while (
      session.vm.executedSteps < target.vmStepIndex &&
      !session.vm.isHalted &&
      session.vm.trap === null
    ) {
      session.vm.stepForward();
    }
    session.currentIndex += 1;
    return target;
  }

  const prevRecord = session.steps[session.currentIndex] ?? null;
  if (session.vm.isHalted || session.vm.trap !== null) {
    return prevRecord!;
  }

  if (showVmDetails) {
    session.vm.stepForward();
    const rec = captureStepRecord(
      session,
      session.steps.length + 1,
      prevRecord?.heapSnapshot ?? null,
      prevRecord?.pc ?? null,
      true,
    );
    if (session.steps.length < MAX_RECORDED_SOURCE_STEPS) {
      session.steps.push(rec);
      session.currentIndex = session.steps.length - 1;
    }
    return rec;
  }

  const startFnId = session.vm.currentFunctionId;
  const startLine = prevRecord?.line ?? null;
  const startDepth = session.vm.currentCallDepth;
  const startStdoutLen = session.runtime?.getStdout().length ?? 0;
  let lastUserPc = prevRecord?.pc ?? null;

  let guard = 0;
  while (
    guard < MAX_VM_STEPS_PER_SOURCE_STEP &&
    !session.vm.isHalted &&
    session.vm.trap === null
  ) {
    const fnCode = session.artifact.program.functions[session.vm.currentFunctionId];
    const instr = fnCode?.code[session.vm.currentPc] ?? 0;
    const op = decodeOp(instr);

    session.vm.stepForward();
    guard += 1;

    if (session.vm.isHalted || session.vm.trap !== null) {
      break;
    }

    const curFnId = session.vm.currentFunctionId;
    const curFnName = session.functionNames[curFnId] ?? "";
    const userMethod = resolveUserMethodForVmFunction(curFnName, session.sourceIndex);

    // Skip internal stdlib / $entry frames unless we returned all the way out.
    if (userMethod === null) {
      continue;
    }

    // Stop immediately on entering a different user method or returning to caller.
    if (curFnId !== startFnId || session.vm.currentCallDepth !== startDepth) {
      break;
    }

    // Stop after host calls (e.g. println / turtle) or object/field/array mutations or backward jumps.
    const curStdoutLen = session.runtime?.getStdout().length ?? 0;
    const stdoutGrew = curStdoutLen > startStdoutLen;
    const jumpedBack = lastUserPc !== null && session.vm.currentPc < lastUserPc;
    const isInterestingOp =
      op === OpCode.CALL ||
      op === OpCode.CALL_HOST ||
      op === OpCode.NEW_OBJ ||
      op === OpCode.SET_FIELD ||
      op === OpCode.IASTORE ||
      op === OpCode.DASTORE ||
      op === OpCode.AASTORE ||
      op === OpCode.LASTORE;

    if (stdoutGrew || jumpedBack || isInterestingOp) {
      const candidate = captureStepRecord(
        session,
        session.steps.length + 1,
        prevRecord?.heapSnapshot ?? null,
        lastUserPc,
        false,
      );
      const hasVarChange = candidate.variableDiffs.some(
        (v) => v.status === "changed" || v.status === "created",
      );
      const hasHeapChange = candidate.heapDiffs.length > 0;
      const hitBreakpoint =
        candidate.line !== null && (options.breakpoints?.has(candidate.line) ?? false);
      if (
        hitBreakpoint ||
        stdoutGrew ||
        jumpedBack ||
        hasVarChange ||
        hasHeapChange ||
        (candidate.line !== null && candidate.line !== startLine)
      ) {
        if (session.steps.length < MAX_RECORDED_SOURCE_STEPS) {
          session.steps.push(candidate);
          session.currentIndex = session.steps.length - 1;
        }
        return candidate;
      }
    }

    const estLine = resolveLineForUserMethod(
      userMethod,
      session.vm.currentPc,
      fnCode?.code.length ?? 1,
      lastUserPc,
      [],
    );
    lastUserPc = session.vm.currentPc;
    if (estLine !== startLine) {
      break;
    }
  }

  const nextRec = captureStepRecord(
    session,
    session.steps.length + 1,
    prevRecord?.heapSnapshot ?? null,
    prevRecord?.pc ?? null,
    false,
  );
  if (session.steps.length < MAX_RECORDED_SOURCE_STEPS) {
    session.steps.push(nextRec);
    session.currentIndex = session.steps.length - 1;
  }
  return nextRec;
}

/**
 * Steps backward to the previous recorded source step (rewinding RegisterVm via delta ringbuffer)
 * so both the current state and the previous change remain visible.
 */
export function stepJavaDebugBack(session: JavaDebugSession): DebugStepRecord | null {
  if (session.currentIndex <= 0) {
    return session.steps[0] ?? null;
  }
  const target = session.steps[session.currentIndex - 1]!;
  while (session.vm.executedSteps > target.vmStepIndex) {
    const ok = session.vm.stepBack();
    if (!ok) {
      break;
    }
  }
  session.currentIndex -= 1;
  return target;
}

/**
 * Continues execution until a breakpoint line is reached or the program halts/traps.
 */
export function continueJavaDebugSession(
  session: JavaDebugSession,
  options: {
    readonly breakpoints?: ReadonlySet<number>;
    readonly showVmDetails?: boolean;
  } = {},
): DebugStepRecord {
  const bps = options.breakpoints;
  const hasBreakpoints = bps !== undefined && bps.size > 0;
  let stepsTaken = 0;
  let current = session.steps[session.currentIndex]!;

  while (
    !session.vm.isHalted &&
    session.vm.trap === null &&
    stepsTaken < 600 &&
    session.vm.executedSteps < MAX_VM_STEPS_FOR_CONTINUE
  ) {
    current = stepJavaDebugForward(session, {
      ...(options.showVmDetails !== undefined ? { showVmDetails: options.showVmDetails } : {}),
      ...(bps !== undefined ? { breakpoints: bps } : {}),
    });
    stepsTaken += 1;
    if (hasBreakpoints && current.line !== null && bps.has(current.line)) {
      break;
    }
    if (current.halted || current.trap !== null) {
      break;
    }
  }

  return current;
}

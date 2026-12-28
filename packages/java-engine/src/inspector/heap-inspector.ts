/**
 * Live-Heap Introspection & "Zeiger-Unfall-Kamera" Forensic Analyzer
 * (`@oide/java-engine/inspector`).
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types,
 * zero `node:*` imports. Produces 100% JSON-serializable `HeapSnapshot` and
 * `PointerIncident[]` objects in O(V + E).
 */

import {
  ValueTag,
  type CompiledProgram,
} from "../bytecode/isa.js";
import type { CompiledJavaArtifact, LocalSlotDebugInfo } from "../compiler/compiler.js";
import { functionLineOf } from "../compiler/function-classes.js";
import { readWrapped, type WrappedValue } from "../compiler/host-wrappers.js";
import { typeToString, withQualifiedNames, WRAPPER_TYPES } from "../semantics/index.js";
import {
  HeapRecordKind,
  NULL_OBJ_ID,
  type HeapObjectRecord,
  type HeapRecord,
  type ObjId,
  type RegisterVm,
} from "../vm/index.js";
import type { LocalVariableTracker } from "./local-variable-tracker.js";

// ---------------------------------------------------------------------------
// Public JSON-Serializable Snapshot & Incident Contracts
// ---------------------------------------------------------------------------

export type HeapValue =
  | { readonly kind: "null" }
  | {
      readonly kind: "prim";
      readonly type: "byte" | "short" | "int" | "long" | "double" | "boolean" | "char";
      readonly value: number | string | boolean;
    }
  | {
      readonly kind: "ref";
      readonly objId: number;
      /** What an object like `Integer` or `Double` holds. */
      readonly wrapped?: { readonly className: string; readonly text: string };
    }
  | { readonly kind: "string"; readonly objId: number; readonly value: string };

type HeapPrimitive = Extract<HeapValue, { kind: "prim" }>;

export interface HeapStackSlot {
  readonly name: string;
  readonly reg: number;
  readonly value: HeapValue;
}

export interface HeapStackFrame {
  readonly depth: number;
  readonly functionId: number;
  readonly methodName: string;
  readonly pc: number;
  readonly locals: readonly HeapStackSlot[];
}

export type HeapObjectKind =
  | "nrw_queue"
  | "nrw_stack"
  | "nrw_list"
  | "nrw_binary_tree"
  | "nrw_graph"
  | "linked_node"
  | "array_1d"
  /** Made by a lambda expression or method reference. */
  | "function"
  | "object_graph";

export interface HeapFieldEntry {
  readonly name: string;
  readonly value: HeapValue;
}

export interface HeapObjectSnapshot {
  readonly objId: number;
  readonly className: string;
  readonly kind: HeapObjectKind;
  readonly fields: readonly HeapFieldEntry[];
  readonly elements?: readonly HeapValue[];
  readonly arrayLength?: number;
  readonly reachable: boolean;
  readonly tombstone: boolean;
  readonly adtSummary?: string;
  readonly adtElements?: readonly string[];
  readonly adtCurrentIndex?: number;
}

export interface HeapSnapshot {
  readonly stepIndex: number;
  readonly line: number;
  readonly methodName: string;
  readonly stackFrames: readonly HeapStackFrame[];
  readonly objects: readonly HeapObjectSnapshot[];
  readonly truncated: boolean;
  readonly totalLiveObjects: number;
}

export interface HeapSnapshotOptions {
  /** Maximum number of heap objects included in the snapshot (default: 200). */
  readonly maxObjects?: number;
  /** Maximum array elements previewed per array (default: 16). */
  readonly maxArrayPreview?: number;
  /** Maximum elements traversed for NRW ADT summaries (default: 32). */
  readonly maxAdtElements?: number;
  /** Optional runtime string reader (for dynamically concatenated strings). */
  readonly readString?: (objId: number) => string | null;
  /** Optional source line number for the current snapshot. */
  readonly line?: number;
  /** Leaves out the frames of the standard library; what they refer to still counts as reachable. */
  readonly hideLibraryFrames?: boolean;
  /**
   * Knows which variables have a value. Without it, variables are shown behind their first
   * assignment in the code, whether it was executed or not.
   */
  readonly variables?: LocalVariableTracker;
}

export type PointerIncidentKind =
  | "ORPHANED_SUBCHAIN"
  | "NULL_DEREF_IMMINENT"
  | "ALIASING_MUTATION"
  | "CYCLE_DETECTED"
  | "DANGLING_TAIL_OR_HEAD"
  | "ARRAY_OOB";

export interface PointerIncidentEdge {
  readonly fromObjId: number;
  readonly toObjId: number;
  readonly fieldName: string;
}

export interface PointerIncident {
  readonly kind: PointerIncidentKind;
  readonly severity: "error" | "warning" | "info";
  readonly titleDe: string;
  readonly messageDe: string;
  readonly suggestionDe: string;
  readonly affectedObjectIds: readonly number[];
  readonly affectedEdges?: readonly PointerIncidentEdge[];
  readonly aliasLabels?: readonly string[];
  readonly line?: number;
  /** Source file of `line`, if the caller knows it. */
  readonly uri?: string;
  readonly canStepBack?: boolean;
}

export interface PointerIncidentContext {
  readonly runtimeError?: string;
  readonly line?: number;
}

// ---------------------------------------------------------------------------
// Internal Helpers
// ---------------------------------------------------------------------------

const STRING_CLASS_ID = 0;
const STATICS_CLASS_ID = 1;
/**
 * Enum constants hold their name and position in `$name` and `$ordinal`, exceptions their text
 * and cause in `$message` and `$cause`. All other fields like this the library needs for itself.
 */
const SHOWN_LIBRARY_FIELD = /^\$(name|ordinal|message|cause)$/;

function isBookkeeping(fieldName: string | undefined): boolean {
  // Static fields have the name of their class in front.
  const name = fieldName?.slice(fieldName.lastIndexOf(".") + 1);
  return name?.startsWith("$") === true && !SHOWN_LIBRARY_FIELD.test(name);
}

/**
 * `$Node` and the like: classes that only the library knows. The classes of lambda expressions do
 * not appear in the program either.
 */
function isLibraryInternal(className: string): boolean {
  return (className.startsWith("$") && className !== COMPACT_CLASS) || functionLineOf(className) !== null;
}

const FORWARD_POINTER_FIELDS = new Set<string>([
  "next",
  "nextNode",
  "left",
  "right",
  "head",
  "tail",
  "first",
  "last",
  "node",
]);

function isCompiledArtifact(
  programOrArtifact: CompiledProgram | CompiledJavaArtifact,
): programOrArtifact is CompiledJavaArtifact {
  return "program" in programOrArtifact && "classNamesById" in programOrArtifact;
}

function readStringValue(
  objId: ObjId,
  vm: RegisterVm,
  stringLiterals: readonly string[],
  customReader?: (objId: number) => string | null,
): string | null {
  if (objId === NULL_OBJ_ID) return null;
  if (customReader !== undefined) {
    const s = customReader(objId);
    if (s !== null) return s;
  }
  const rec = vm.heap.getObjectInfo(objId);
  if (rec === null || rec.kind !== HeapRecordKind.OBJECT || rec.classId !== STRING_CLASS_ID) {
    return null;
  }
  const idx = rec.fieldsNum[0]! | 0;
  return stringLiterals[idx] ?? `String#${objId}`;
}

/** An `int` of the VM as the value of its declared Java type. */
function decodeInt(num: number, declaredType: string | undefined): HeapPrimitive {
  if (declaredType === "char") {
    return { kind: "prim", type: "char", value: String.fromCharCode(num) };
  }
  if (declaredType === "boolean") {
    return { kind: "prim", type: "boolean", value: num !== 0 };
  }
  return { kind: "prim", type: declaredType === "byte" || declaredType === "short" ? declaredType : "int", value: num | 0 };
}

const CHAR_ESCAPES: Readonly<Record<string, string>> = {
  "\0": "\\0",
  "\b": "\\b",
  "\t": "\\t",
  "\n": "\\n",
  "\f": "\\f",
  "\r": "\\r",
  "'": "\\'",
  "\\": "\\\\",
};

/** A primitive value as it is written in Java, e.g. `'A'`, `true` or `42`. */
export function formatPrimitiveValue(value: HeapPrimitive): string {
  const text = String(value.value);
  return value.type === "char" ? `'${CHAR_ESCAPES[text] ?? text}'` : text;
}

/** Class the compiler creates for a file without a class declaration. */
const COMPACT_CLASS = "$CompactMain";

function displayClassName(className: string): string {
  return className === COMPACT_CLASS ? "Hauptprogramm" : withQualifiedNames(className);
}

/** Without the `$` that keeps classes of the library apart from own ones: `$KeySet` -> `KeySet`. */
function shownClassName(className: string): string {
  const line = functionLineOf(className);
  if (line !== null) return line === 0 ? "Funktion" : `Funktion (Zeile ${line})`;
  return isLibraryInternal(className) ? className.slice(1) : className;
}

/** Readable name of a compiled function, e.g. `Zaehler.doppelt(int)` -> `Zaehler.doppelt`. */
export function formatJavaMethodNameDe(functionName: string): string {
  if (functionName === "$entry") {
    return "Startwerte";
  }
  const withoutSignature = functionName.replace(/\(.*$/, "");
  if (withoutSignature.endsWith(".<lambda>")) {
    const place = formatJavaMethodNameDe(withoutSignature.slice(0, -".<lambda>".length)).replace(/ \(.*$/, "");
    return `${place} (Lambda)`;
  }
  const dot = withoutSignature.lastIndexOf(".");
  const className = withoutSignature.slice(0, dot);
  const methodName = withoutSignature.slice(dot + 1);
  if (methodName === "<init>") {
    return className === COMPACT_CLASS ? "Startwerte" : `${displayClassName(className)} (Konstruktor)`;
  }
  if (methodName === "<clinit>") return `${displayClassName(className)} (Startwerte)`;
  if (methodName === "<static>") return `${displayClassName(className)} (static-Block)`;
  return className === COMPACT_CLASS ? methodName : withQualifiedNames(withoutSignature);
}

function primitiveOf({ type, value }: WrappedValue): HeapPrimitive {
  if (type === "char") return { kind: "prim", type, value: String.fromCharCode(value) };
  return { kind: "prim", type, value: type === "long" || !Number.isFinite(Number(value)) ? String(value) : value };
}

function decodeVmValue(
  tag: number,
  num: number,
  long: bigint,
  vm: RegisterVm,
  stringLiterals: readonly string[],
  customReader?: (objId: number) => string | null,
  declaredType?: string,
): HeapValue {
  switch (tag) {
    case ValueTag.INT:
      return decodeInt(num, declaredType);
    case ValueTag.LONG:
      return { kind: "prim", type: "long", value: long.toString() };
    case ValueTag.DOUBLE:
      return { kind: "prim", type: "double", value: Number.isFinite(num) ? num : String(num) };
    case ValueTag.REF: {
      const objId = num | 0;
      if (objId <= NULL_OBJ_ID) {
        return { kind: "null" };
      }
      const strVal = readStringValue(objId, vm, stringLiterals, customReader);
      if (strVal !== null) {
        return { kind: "string", objId, value: strVal };
      }
      const rec = vm.heap.getObjectInfo(objId);
      const wrapped = rec?.kind === HeapRecordKind.OBJECT ? readWrapped(rec) : null;
      if (wrapped === null) return { kind: "ref", objId };
      const text = formatPrimitiveValue(primitiveOf(wrapped));
      return { kind: "ref", objId, wrapped: { className: typeToString(WRAPPER_TYPES[wrapped.type]), text } };
    }
    default:
      return { kind: "null" };
  }
}

function formatCompactValue(
  val: HeapValue,
  vm: RegisterVm,
  classNames: readonly string[],
  classFieldNames: readonly (readonly string[])[],
  classFieldTypes: readonly (readonly string[])[],
  stringLiterals: readonly string[],
  customReader?: (objId: number) => string | null,
): string {
  switch (val.kind) {
    case "null":
      return "null";
    case "prim":
      return formatPrimitiveValue(val);
    case "string":
      return val.value;
    case "ref": {
      if (val.wrapped !== undefined) return val.wrapped.text;
      const rec = vm.heap.getObjectInfo(val.objId);
      if (rec === null) return `#${val.objId}`;
      if (rec.kind !== HeapRecordKind.OBJECT) {
        return `Array#${val.objId}`;
      }
      const clsName = shownClassName(classNames[rec.classId] ?? `Class#${rec.classId}`);
      const fNames = classFieldNames[rec.classId] ?? [];
      const fTypes = classFieldTypes[rec.classId] ?? [];
      // Show a compact human-readable label for objects with `id`/`name`/`key`/`value`/`content` fields
      for (const preferred of ["id", "name", "key", "value", "content"]) {
        const idx = fNames.indexOf(preferred);
        if (idx >= 0) {
          const fv = readObjectFieldValue(rec, idx, vm, stringLiterals, customReader, fTypes[idx]);
          if (fv.kind === "string") return `${clsName}(${fv.value})`;
          if (fv.kind === "prim") return `${clsName}(${formatPrimitiveValue(fv)})`;
        }
      }
      for (let i = 0; i < rec.fieldsTag.length; i++) {
        const fv = readObjectFieldValue(rec, i, vm, stringLiterals, customReader, fTypes[i]);
        if (fv.kind === "string") return `${clsName}(${fv.value})`;
        if (fv.kind === "prim") return `${clsName}(${formatPrimitiveValue(fv)})`;
      }
      return `${clsName}#${val.objId}`;
    }
  }
}

function readObjectFieldValue(
  rec: HeapObjectRecord,
  fieldIndex: number,
  vm: RegisterVm,
  stringLiterals: readonly string[],
  customReader?: (objId: number) => string | null,
  declaredType?: string,
): HeapValue {
  const tag = rec.fieldsTag[fieldIndex] ?? ValueTag.UNINIT;
  const num = rec.fieldsNum[fieldIndex] ?? 0;
  const long = rec.fieldsLong !== null ? (rec.fieldsLong[fieldIndex] ?? 0n) : 0n;
  return decodeVmValue(tag, num, long, vm, stringLiterals, customReader, declaredType);
}

/**
 * Element types of all arrays of `char`, `boolean`, `byte` and `short`, which the VM stores as `int[]`. They are
 * found through the variables and fields that refer to them.
 */
class NarrowArrayTypes {
  private readonly elementTypes = new Map<ObjId, string>();
  private readonly vm: RegisterVm;

  constructor(vm: RegisterVm) {
    this.vm = vm;
  }

  static covers(declaredType: string | undefined): declaredType is string {
    return declaredType !== undefined && /^(?:char|boolean|byte|short)(?:\[\])+$/.test(declaredType);
  }

  add(objId: ObjId, declaredType: string | undefined): void {
    if (objId <= NULL_OBJ_ID || !NarrowArrayTypes.covers(declaredType)) return;
    if (this.elementTypes.has(objId)) return;
    const elementType = declaredType.slice(0, -2);
    this.elementTypes.set(objId, elementType);
    const rec = this.vm.heap.getObjectInfo(objId);
    if (rec !== null && rec.kind === HeapRecordKind.REF_ARRAY) {
      for (const childId of rec.data) this.add(childId, elementType);
    }
  }

  get(objId: ObjId): string | undefined {
    return this.elementTypes.get(objId);
  }
}

function getFieldRefId(
  rec: HeapObjectRecord,
  fieldNames: readonly string[],
  candidateNames: readonly string[],
): ObjId {
  for (const name of candidateNames) {
    const idx = fieldNames.indexOf(name);
    if (idx >= 0 && rec.fieldsTag[idx] === ValueTag.REF) {
      return (rec.fieldsNum[idx] ?? 0) | 0;
    }
  }
  return NULL_OBJ_ID;
}

function getFieldValueByNames(
  rec: HeapObjectRecord,
  fieldNames: readonly string[],
  fieldTypes: readonly string[] | undefined,
  candidateNames: readonly string[],
  vm: RegisterVm,
  stringLiterals: readonly string[],
  customReader?: (objId: number) => string | null,
): HeapValue | null {
  for (const name of candidateNames) {
    const idx = fieldNames.indexOf(name);
    if (idx >= 0) {
      return readObjectFieldValue(rec, idx, vm, stringLiterals, customReader, fieldTypes?.[idx]);
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// NRW Data-Structure Recognition & Summaries
// ---------------------------------------------------------------------------

interface AdtRecognition {
  readonly kind: HeapObjectKind;
  readonly adtSummary?: string;
  readonly adtElements?: readonly string[];
  readonly adtCurrentIndex?: number;
}

function recognizeObjectAdt(
  rec: HeapObjectRecord,
  className: string,
  fieldNames: readonly string[],
  vm: RegisterVm,
  classNames: readonly string[],
  classFieldNames: readonly (readonly string[])[],
  classFieldTypes: readonly (readonly string[])[],
  stringLiterals: readonly string[],
  maxAdtElements: number,
  customReader?: (objId: number) => string | null,
): AdtRecognition {
  if (functionLineOf(className) !== null) return { kind: "function" };
  const hasField = (name: string) => fieldNames.includes(name);

  // 1. NRW Queue (or custom Queue with head & tail)
  if (
    className === "Queue" ||
    (hasField("head") && hasField("tail") && !hasField("current"))
  ) {
    const elements: string[] = [];
    const visited = new Set<ObjId>();
    let curId = getFieldRefId(rec, fieldNames, ["head", "first"]);
    let hasCycle = false;

    while (curId > NULL_OBJ_ID && elements.length < maxAdtElements) {
      if (visited.has(curId)) {
        hasCycle = true;
        break;
      }
      visited.add(curId);
      const nodeRec = vm.heap.getObjectInfo(curId);
      if (nodeRec === null || nodeRec.kind !== HeapRecordKind.OBJECT) break;
      const nodeFields = classFieldNames[nodeRec.classId] ?? [];
      const contentVal = getFieldValueByNames(
        nodeRec,
        nodeFields,
        classFieldTypes[nodeRec.classId],
        ["content", "value", "data", "item"],
        vm,
        stringLiterals,
        customReader,
      );
      elements.push(
        contentVal
          ? formatCompactValue(contentVal, vm, classNames, classFieldNames, classFieldTypes, stringLiterals, customReader)
          : `#${curId}`,
      );
      curId = getFieldRefId(nodeRec, nodeFields, ["next", "nextNode"]);
    }

    const cycleSuffix = hasCycle ? " ⚠ Zyklus" : "";
    const truncatedSuffix = curId > NULL_OBJ_ID && !hasCycle ? ", …" : "";
    return {
      kind: "nrw_queue",
      adtSummary: `vorn [${elements.join(", ")}${truncatedSuffix}] hinten${cycleSuffix}`,
      adtElements: elements,
    };
  }

  // 2. NRW Stack
  if (className === "Stack") {
    const elements: string[] = [];
    const visited = new Set<ObjId>();
    let curId = getFieldRefId(rec, fieldNames, ["head", "top"]);
    let hasCycle = false;

    while (curId > NULL_OBJ_ID && elements.length < maxAdtElements) {
      if (visited.has(curId)) {
        hasCycle = true;
        break;
      }
      visited.add(curId);
      const nodeRec = vm.heap.getObjectInfo(curId);
      if (nodeRec === null || nodeRec.kind !== HeapRecordKind.OBJECT) break;
      const nodeFields = classFieldNames[nodeRec.classId] ?? [];
      const contentVal = getFieldValueByNames(
        nodeRec,
        nodeFields,
        classFieldTypes[nodeRec.classId],
        ["content", "value", "data"],
        vm,
        stringLiterals,
        customReader,
      );
      elements.push(
        contentVal
          ? formatCompactValue(contentVal, vm, classNames, classFieldNames, classFieldTypes, stringLiterals, customReader)
          : `#${curId}`,
      );
      curId = getFieldRefId(nodeRec, nodeFields, ["next", "nextNode"]);
    }

    const cycleSuffix = hasCycle ? " ⚠ Zyklus" : "";
    return {
      kind: "nrw_stack",
      adtSummary: `oben [${elements.join(", ")}]${cycleSuffix}`,
      adtElements: elements,
    };
  }

  // 3. NRW List
  if (
    className === "List" ||
    (hasField("first") && hasField("last") && hasField("current"))
  ) {
    const elements: string[] = [];
    const formatted: string[] = [];
    const visited = new Set<ObjId>();
    const currentId = getFieldRefId(rec, fieldNames, ["current"]);
    let curId = getFieldRefId(rec, fieldNames, ["first"]);
    let currentIndex = -1;
    let hasCycle = false;

    while (curId > NULL_OBJ_ID && elements.length < maxAdtElements) {
      if (visited.has(curId)) {
        hasCycle = true;
        break;
      }
      visited.add(curId);
      const nodeRec = vm.heap.getObjectInfo(curId);
      if (nodeRec === null || nodeRec.kind !== HeapRecordKind.OBJECT) break;
      const nodeFields = classFieldNames[nodeRec.classId] ?? [];
      const contentVal = getFieldValueByNames(
        nodeRec,
        nodeFields,
        classFieldTypes[nodeRec.classId],
        ["content", "value", "data"],
        vm,
        stringLiterals,
        customReader,
      );
      const label = contentVal
        ? formatCompactValue(contentVal, vm, classNames, classFieldNames, classFieldTypes, stringLiterals, customReader)
        : `#${curId}`;
      if (curId === currentId) {
        currentIndex = elements.length;
        formatted.push(`>${label}<`);
      } else {
        formatted.push(label);
      }
      elements.push(label);
      curId = getFieldRefId(nodeRec, nodeFields, ["next", "nextNode"]);
    }

    const noAccessNote = currentId === NULL_OBJ_ID ? " (current → null)" : "";
    const cycleSuffix = hasCycle ? " ⚠ Zyklus" : "";
    return {
      kind: "nrw_list",
      adtSummary: `[${formatted.join(", ")}]${noAccessNote}${cycleSuffix}`,
      adtElements: elements,
      ...(currentIndex >= 0 ? { adtCurrentIndex: currentIndex } : {}),
    };
  }

  // 4. NRW BinaryTree / BinarySearchTree
  if (className === "BinaryTree" || className === "BinarySearchTree") {
    const visited = new Set<ObjId>();
    let nodeCount = 0;
    let rootLabel: string | null = null;

    const stack: ObjId[] = [rec.objId];
    while (stack.length > 0 && nodeCount < 256) {
      const treeId = stack.pop()!;
      if (treeId <= NULL_OBJ_ID || visited.has(treeId)) continue;
      visited.add(treeId);

      const treeRec = vm.heap.getObjectInfo(treeId);
      if (treeRec === null || treeRec.kind !== HeapRecordKind.OBJECT) continue;
      const treeFields = classFieldNames[treeRec.classId] ?? [];
      const btNodeId = getFieldRefId(treeRec, treeFields, ["node"]);
      if (btNodeId <= NULL_OBJ_ID || visited.has(btNodeId)) continue;
      visited.add(btNodeId);

      const btNode = vm.heap.getObjectInfo(btNodeId);
      if (btNode === null || btNode.kind !== HeapRecordKind.OBJECT) continue;
      const btFields = classFieldNames[btNode.classId] ?? [];
      nodeCount++;

      if (rootLabel === null) {
        const contentVal = getFieldValueByNames(
          btNode,
          btFields,
          classFieldTypes[btNode.classId],
          ["content"],
          vm,
          stringLiterals,
          customReader,
        );
        rootLabel = contentVal
          ? formatCompactValue(contentVal, vm, classNames, classFieldNames, classFieldTypes, stringLiterals, customReader)
          : `#${btNodeId}`;
      }

      const rightId = getFieldRefId(btNode, btFields, ["right"]);
      const leftId = getFieldRefId(btNode, btFields, ["left"]);
      if (rightId > NULL_OBJ_ID) stack.push(rightId);
      if (leftId > NULL_OBJ_ID) stack.push(leftId);
    }

    return {
      kind: "nrw_binary_tree",
      adtSummary:
        nodeCount === 0
          ? "leer (0 Knoten)"
          : `Wurzel: ${rootLabel ?? "?"} (${nodeCount} Knoten)`,
    };
  }

  // 5. NRW Graph
  if (className === "Graph" && hasField("vertices") && hasField("edges")) {
    const countList = (listObjId: ObjId): number => {
      if (listObjId <= NULL_OBJ_ID) return 0;
      const listRec = vm.heap.getObjectInfo(listObjId);
      if (listRec === null || listRec.kind !== HeapRecordKind.OBJECT) return 0;
      const lf = classFieldNames[listRec.classId] ?? [];
      let cur = getFieldRefId(listRec, lf, ["first"]);
      let count = 0;
      const seen = new Set<ObjId>();
      while (cur > NULL_OBJ_ID && !seen.has(cur) && count < 256) {
        seen.add(cur);
        const n = vm.heap.getObjectInfo(cur);
        if (n === null || n.kind !== HeapRecordKind.OBJECT) break;
        count++;
        cur = getFieldRefId(n, classFieldNames[n.classId] ?? [], ["next", "nextNode"]);
      }
      return count;
    };

    const vCount = countList(getFieldRefId(rec, fieldNames, ["vertices"]));
    const eCount = countList(getFieldRefId(rec, fieldNames, ["edges"]));
    return {
      kind: "nrw_graph",
      adtSummary: `${vCount} Knoten, ${eCount} Kanten`,
    };
  }

  // 6. Linked Node (NRW internal nodes or user-defined linked Node)
  if (
    className.endsWith("Node") ||
    hasField("next") ||
    hasField("nextNode") ||
    (hasField("left") && hasField("right"))
  ) {
    return { kind: "linked_node" };
  }

  return { kind: "object_graph" };
}

// ---------------------------------------------------------------------------
// Public API: `captureHeapSnapshot`
// ---------------------------------------------------------------------------

/**
 * Capture a pure, JSON-serializable snapshot of the live VM call stack and heap
 * (bounded to `maxObjects`, default 200, for `< 1 ms` interactive stepping).
 */
export function captureHeapSnapshot(
  vm: RegisterVm,
  programOrArtifact: CompiledProgram | CompiledJavaArtifact,
  options: HeapSnapshotOptions = {},
): HeapSnapshot {
  const maxObjects = options.maxObjects ?? 200;
  const maxArrayPreview = options.maxArrayPreview ?? 16;
  const maxAdtElements = options.maxAdtElements ?? 32;

  const isArtifact = isCompiledArtifact(programOrArtifact);
  const program = isArtifact ? programOrArtifact.program : programOrArtifact;
  const stringLiterals = isArtifact ? programOrArtifact.stringLiterals : [];
  const classNames = isArtifact
    ? programOrArtifact.classNamesById.map(displayClassName)
    : program.classes.map((c) => c.name);
  const classFieldNames: readonly (readonly string[])[] = isArtifact
    ? programOrArtifact.classFieldNamesById
    : program.classes.map((c) => c.fieldKinds.map((_, i) => `field${i}`));
  const classFieldTypes = isArtifact ? programOrArtifact.classFieldTypesById : [];
  const narrowArrays = new NarrowArrayTypes(vm);
  const functionLocalSlots: Readonly<Record<number, readonly LocalSlotDebugInfo[]>> = isArtifact
    ? programOrArtifact.functionLocalSlotsById
    : {};

  // 1. Capture call stack frames & root references
  const rawFrames = vm.getCallStackSnapshot();
  const rootObjIds = new Set<ObjId>();
  const stackFrames: HeapStackFrame[] = [];

  for (const frame of rawFrames) {
    const regVals = vm.getLocalRegisterValues(frame.depth);
    const localSlots = functionLocalSlots[frame.functionId];
    const locals: HeapStackSlot[] = [];

    // Everything any register refers to is alive, whether it has a name or not.
    for (const rv of regVals) {
      const id = rv.tag === ValueTag.REF ? rv.num | 0 : NULL_OBJ_ID;
      if (id > NULL_OBJ_ID) rootObjIds.add(id);
    }

    const isHidden =
      isArtifact &&
      // Generated by the compiler, e.g. to find the overriding method.
      (localSlots === undefined ||
        (options.hideLibraryFrames === true &&
          !programOrArtifact.lineTable.functions[frame.functionId]!.fromSource));
    if (isHidden) continue;

    if (localSlots !== undefined) {
      // Waiting frames store the pc after their CALL, where a scope may already have ended.
      const pc = frame.depth === vm.currentCallDepth ? frame.pc : frame.pc - 1;
      // Deduplicate by reg (keep last bound name for a slot if shadowed); out-of-scope slots hold
      // temporaries or values of other variables
      const byReg = new Map<number, LocalSlotDebugInfo>();
      for (const slot of localSlots) {
        const hasValue =
          options.variables?.hasValue(frame.depth, slot) ??
          (pc >= slot.fromPc &&
            pc < slot.toPc &&
            (slot.stores === undefined || slot.stores.some((s) => s.toPc <= pc)));
        if (hasValue && slot.reg >= 0 && slot.reg < regVals.length) {
          byReg.set(slot.reg, slot);
        }
      }
      for (const [reg, { name, type }] of byReg.entries()) {
        const rv = regVals[reg]!;
        if (rv.tag === ValueTag.UNINIT) continue;
        const val = decodeVmValue(
          rv.tag,
          rv.num,
          rv.long,
          vm,
          stringLiterals,
          options.readString,
          type,
        );
        if (val.kind === "ref") narrowArrays.add(val.objId, type);
        locals.push({ name, reg, value: val });
      }
    } else {
      for (let r = 0; r < regVals.length; r++) {
        const rv = regVals[r]!;
        if (rv.tag === ValueTag.UNINIT) continue;
        const val = decodeVmValue(
          rv.tag,
          rv.num,
          rv.long,
          vm,
          stringLiterals,
          options.readString,
        );
        if (frame.functionName !== "$entry") {
          locals.push({ name: `r${r}`, reg: r, value: val });
        }
      }
    }

    if (frame.functionName !== "$entry" || rawFrames.length === 1) {
      stackFrames.push({
        depth: frame.depth,
        functionId: frame.functionId,
        methodName: isArtifact ? formatJavaMethodNameDe(frame.functionName) : frame.functionName,
        pc: frame.pc,
        locals,
      });
    }
  }

  // 2. Iterative BFS from stack roots to compute exact reachability
  const reachableIds = new Set<ObjId>();
  const bfsQueue: ObjId[] = [];
  for (const rId of rootObjIds) {
    if (!reachableIds.has(rId)) {
      reachableIds.add(rId);
      bfsQueue.push(rId);
    }
  }

  let qHead = 0;
  while (qHead < bfsQueue.length) {
    const id = bfsQueue[qHead++]!;
    const rec = vm.heap.getObjectInfo(id);
    if (rec === null || rec.tombstone) continue;

    if (rec.kind === HeapRecordKind.OBJECT) {
      const refIndices = rec.refFieldIndices;
      for (let i = 0; i < refIndices.length; i++) {
        const childId = rec.fieldsNum[refIndices[i]!]! | 0;
        if (childId > NULL_OBJ_ID && !reachableIds.has(childId)) {
          reachableIds.add(childId);
          bfsQueue.push(childId);
        }
      }
    } else if (rec.kind === HeapRecordKind.REF_ARRAY) {
      for (let i = 0; i < rec.data.length; i++) {
        const childId = rec.data[i]!;
        if (childId > NULL_OBJ_ID && !reachableIds.has(childId)) {
          reachableIds.add(childId);
          bfsQueue.push(childId);
        }
      }
    }
  }

  // 3. Materialize HeapObjectSnapshots (reachable first, then unreachable/ghosts)
  const allIds = vm.heap.getAllObjectIds();
  const classesWithNarrowArrays = new Set(
    classFieldTypes.flatMap((types, id) => (types.some(NarrowArrayTypes.covers) ? [id] : [])),
  );
  if (classesWithNarrowArrays.size > 0) {
    for (const id of allIds) {
      const rec = vm.heap.getObjectInfo(id);
      if (rec?.kind !== HeapRecordKind.OBJECT || !classesWithNarrowArrays.has(rec.classId)) continue;
      for (const i of rec.refFieldIndices) {
        narrowArrays.add(rec.fieldsNum[i]! | 0, classFieldTypes[rec.classId]![i]);
      }
    }
  }
  // `for (x : list)` holds an iterator no variable refers to. The library alone knows about it.
  const internalIds = new Set(
    allIds.filter((id) => {
      const rec = vm.heap.getObjectInfo(id);
      if (rec?.kind !== HeapRecordKind.OBJECT || rec.classId === STATICS_CLASS_ID) return false;
      return isLibraryInternal(classNames[rec.classId] ?? "");
    }),
  );
  const shownIds = new Set<ObjId>();
  if (internalIds.size > 0) {
    const pending: ObjId[] = [
      ...allIds.filter((id) => !internalIds.has(id)),
      ...stackFrames.flatMap((f) => f.locals.flatMap(({ value }) => (value.kind === "ref" ? [value.objId] : []))),
    ];
    for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
      if (id <= NULL_OBJ_ID || shownIds.has(id)) continue;
      shownIds.add(id);
      const rec = vm.heap.getObjectInfo(id);
      if (rec?.kind === HeapRecordKind.REF_ARRAY) {
        for (const childId of rec.data) if (internalIds.has(childId)) pending.push(childId);
      } else if (rec?.kind === HeapRecordKind.OBJECT) {
        for (const i of rec.refFieldIndices) {
          const childId = rec.fieldsNum[i]! | 0;
          if (internalIds.has(childId) && !isBookkeeping(classFieldNames[rec.classId]?.[i])) pending.push(childId);
        }
      }
    }
  }

  const orderedIds: ObjId[] = [];
  const unreachableIds: ObjId[] = [];
  for (const id of allIds) {
    const rec = vm.heap.getObjectInfo(id);
    if (rec === null || (internalIds.has(id) && !shownIds.has(id))) continue;
    // Skip internal String and $Statics wrapper objects from top-level graph
    if (
      rec.kind === HeapRecordKind.OBJECT &&
      (rec.classId === STRING_CLASS_ID || rec.classId === STATICS_CLASS_ID)
    ) {
      continue;
    }
    if (reachableIds.has(id) && !rec.tombstone) {
      orderedIds.push(id);
    } else {
      unreachableIds.push(id);
    }
  }

  const combinedIds = [...orderedIds, ...unreachableIds];
  const truncated = combinedIds.length > maxObjects;
  const selectedIds = combinedIds.slice(0, maxObjects);

  const objects: HeapObjectSnapshot[] = [];
  for (const id of selectedIds) {
    const rec = vm.heap.getObjectInfo(id);
    if (rec === null) continue;
    const isReachable = reachableIds.has(id) && !rec.tombstone;
    objects.push(
      serializeHeapRecord(
        rec,
        isReachable,
        vm,
        classNames,
        classFieldNames,
        classFieldTypes,
        narrowArrays,
        stringLiterals,
        maxArrayPreview,
        maxAdtElements,
        options.readString,
      ),
    );
  }

  return {
    stepIndex: vm.executedSteps,
    line: options.line ?? 0,
    methodName: stackFrames[stackFrames.length - 1]?.methodName ?? "",
    stackFrames,
    objects,
    truncated,
    totalLiveObjects: vm.heap.getStats().liveObjects,
  };
}

function serializeHeapRecord(
  rec: HeapRecord,
  reachable: boolean,
  vm: RegisterVm,
  classNames: readonly string[],
  classFieldNames: readonly (readonly string[])[],
  classFieldTypes: readonly (readonly string[])[],
  narrowArrays: NarrowArrayTypes,
  stringLiterals: readonly string[],
  maxArrayPreview: number,
  maxAdtElements: number,
  customReader?: (objId: number) => string | null,
): HeapObjectSnapshot {
  if (rec.kind === HeapRecordKind.OBJECT) {
    const className = classNames[rec.classId] ?? `Class#${rec.classId}`;
    const fieldNames = classFieldNames[rec.classId] ?? [];
    const fields: HeapFieldEntry[] = [];
    for (let i = 0; i < rec.fieldsTag.length; i++) {
      if (isBookkeeping(fieldNames[i])) continue;
      const fName = fieldNames[i]?.replace(SHOWN_LIBRARY_FIELD, "$1") ?? `field${i}`;
      const type = classFieldTypes[rec.classId]?.[i];
      const val = readObjectFieldValue(rec, i, vm, stringLiterals, customReader, type);
      fields.push({ name: fName, value: val });
    }

    const adt = recognizeObjectAdt(
      rec,
      className,
      fieldNames,
      vm,
      classNames,
      classFieldNames,
      classFieldTypes,
      stringLiterals,
      maxAdtElements,
      customReader,
    );

    return {
      objId: rec.objId,
      className: shownClassName(className),
      kind: adt.kind,
      fields,
      reachable,
      tombstone: rec.tombstone,
      ...(adt.adtSummary !== undefined ? { adtSummary: adt.adtSummary } : {}),
      ...(adt.adtElements !== undefined ? { adtElements: adt.adtElements } : {}),
      ...(adt.adtCurrentIndex !== undefined ? { adtCurrentIndex: adt.adtCurrentIndex } : {}),
    };
  }

  // Array records
  const elements: HeapValue[] = [];
  const previewParts: string[] = [];
  let className = "Object[]";
  let totalLen = 0;

  if (rec.kind === HeapRecordKind.INT_ARRAY) {
    const elementType = narrowArrays.get(rec.objId);
    className = `${elementType ?? "int"}[]`;
    totalLen = rec.data.length;
    const count = Math.min(totalLen, maxArrayPreview);
    for (let i = 0; i < count; i++) {
      const val = decodeInt(rec.data[i]!, elementType);
      elements.push(val);
      previewParts.push(formatPrimitiveValue(val));
    }
  } else if (rec.kind === HeapRecordKind.DOUBLE_ARRAY) {
    className = "double[]";
    totalLen = rec.data.length;
    const count = Math.min(totalLen, maxArrayPreview);
    for (let i = 0; i < count; i++) {
      const v = rec.data[i]!;
      elements.push({ kind: "prim", type: "double", value: Number.isFinite(v) ? v : String(v) });
      previewParts.push(String(v));
    }
  } else if (rec.kind === HeapRecordKind.LONG_ARRAY) {
    className = "long[]";
    totalLen = rec.data.length;
    const count = Math.min(totalLen, maxArrayPreview);
    for (let i = 0; i < count; i++) {
      const v = rec.data[i]!.toString();
      elements.push({ kind: "prim", type: "long", value: v });
      previewParts.push(v);
    }
  } else {
    className = "Object[]";
    totalLen = rec.data.length;
    const count = Math.min(totalLen, maxArrayPreview);
    for (let i = 0; i < count; i++) {
      const refId = rec.data[i]!;
      const val = decodeVmValue(ValueTag.REF, refId, 0n, vm, stringLiterals, customReader);
      elements.push(val);
      previewParts.push(
        formatCompactValue(val, vm, classNames, classFieldNames, classFieldTypes, stringLiterals, customReader),
      );
    }
  }

  const suffix = totalLen > maxArrayPreview ? `, … (+${totalLen - maxArrayPreview})` : "";
  return {
    objId: rec.objId,
    className,
    kind: "array_1d",
    fields: [],
    elements,
    arrayLength: totalLen,
    reachable,
    tombstone: rec.tombstone,
    adtSummary: `[${previewParts.join(", ")}${suffix}]`,
  };
}

// ---------------------------------------------------------------------------
// Public API: `detectPointerIncidents` (Pure O(V + E) Forensic Analysis)
// ---------------------------------------------------------------------------

function serializeFieldsFingerprint(obj: HeapObjectSnapshot): string {
  const parts: string[] = [];
  if (obj.adtSummary !== undefined) {
    parts.push(`adt:${obj.adtSummary}`);
  }
  for (const f of obj.fields) {
    if (f.value.kind === "null") parts.push(`${f.name}=null`);
    else if (f.value.kind === "prim") parts.push(`${f.name}=${f.value.value}`);
    else if (f.value.kind === "string") parts.push(`${f.name}="${f.value.value}"`);
    else parts.push(`${f.name}=#${f.value.objId}`);
  }
  if (obj.elements) {
    parts.push(`len=${obj.arrayLength ?? obj.elements.length}`);
    for (let i = 0; i < obj.elements.length; i++) {
      const e = obj.elements[i]!;
      parts.push(
        e.kind === "null"
          ? "null"
          : e.kind === "prim"
            ? String(e.value)
            : e.kind === "string"
              ? `"${e.value}"`
              : `#${e.objId}`,
      );
    }
  }
  return parts.join("|");
}

/**
 * Pure O(V + E) forensic detector for the 6 core student pointer incidents:
 * 1. `ORPHANED_SUBCHAIN`
 * 2. `NULL_DEREF_IMMINENT`
 * 3. `ALIASING_MUTATION`
 * 4. `CYCLE_DETECTED`
 * 5. `DANGLING_TAIL_OR_HEAD`
 * 6. `ARRAY_OOB`
 */
export function detectPointerIncidents(
  prev: HeapSnapshot | null,
  curr: HeapSnapshot,
  context: PointerIncidentContext = {},
): readonly PointerIncident[] {
  const incidents: PointerIncident[] = [];
  const line = context.line ?? (curr.line > 0 ? curr.line : undefined);

  const currById = new Map<number, HeapObjectSnapshot>();
  for (const obj of curr.objects) {
    currById.set(obj.objId, obj);
  }

  // 1. NULL_DEREF_IMMINENT & 6. ARRAY_OOB from runtimeError
  if (context.runtimeError !== undefined && context.runtimeError.length > 0) {
    const errLower = context.runtimeError.toLowerCase();
    if (errLower.includes("nullpointerexception") || errLower.includes("null reference")) {
      incidents.push({
        kind: "NULL_DEREF_IMMINENT",
        severity: "error",
        titleDe: "NullPointerException (Zeiger zeigt ins Leere)",
        messageDe: `Es wurde versucht, auf ein Feld oder eine Methode über eine null-Referenz zuzugreifen (${context.runtimeError}).`,
        suggestionDe:
          "Nutze „◀ −1 Step Rückblende“, um den Zustand direkt vor dem Absturz zu sehen, und prüfe vorher mit `!isEmpty()` oder `!= null`.",
        affectedObjectIds: [],
        ...(line !== undefined ? { line } : {}),
        canStepBack: curr.stepIndex > 0,
      });
    } else if (
      errLower.includes("arrayindexoutofboundsexception") ||
      errLower.includes("index out of bounds")
    ) {
      incidents.push({
        kind: "ARRAY_OOB",
        severity: "error",
        titleDe: "Array-Index außerhalb der Grenzen (ArrayIndexOutOfBounds)",
        messageDe: `Ungültiger Array-Zugriff: ${context.runtimeError}. Gültige Indizes liegen immer zwischen 0 und length - 1.`,
        suggestionDe:
          "Prüfe die Schleifenbedingung (`i < arr.length` statt `i <= arr.length`) und nutze die Rückblende.",
        affectedObjectIds: [],
        ...(line !== undefined ? { line } : {}),
        canStepBack: curr.stepIndex > 0,
      });
    }
  }

  const isForwardStep = prev !== null && curr.stepIndex > prev.stepIndex;

  // 2. ORPHANED_SUBCHAIN: previously reachable object(s) became unreachable (forward step only)
  if (isForwardStep) {
    const orphanedIds: number[] = [];
    for (const prevObj of prev.objects) {
      // `list.forEach(x -> ...)`: nobody needs the function any more.
      if (!prevObj.reachable || prevObj.kind === "function") continue;
      const nowObj = currById.get(prevObj.objId);
      if (nowObj === undefined || !nowObj.reachable) {
        orphanedIds.push(prevObj.objId);
      }
    }

    if (orphanedIds.length > 0) {
      const sampleClasses = orphanedIds
        .slice(0, 3)
        .map((id) => {
          const o = currById.get(id) ?? prev.objects.find((p) => p.objId === id);
          return `${o?.className ?? "Objekt"}#${id}`;
        })
        .join(", ");
      incidents.push({
        kind: "ORPHANED_SUBCHAIN",
        severity: "warning",
        titleDe: `Abgehängte Kette / Verwaiste Objekte (${orphanedIds.length})`,
        messageDe: `${orphanedIds.length} zuvor erreichbare(s) Objekt(e) (${sampleClasses}${orphanedIds.length > 3 ? ", …" : ""}) sind nach der letzten Zeiger-Zuweisung von keiner Variable mehr erreichbar.`,
        suggestionDe:
          "Prüfe die Reihenfolge deiner Zeiger-Zuweisungen (erst `neu.next = ...`, dann `head = neu`) oder nutze die Rückblende.",
        affectedObjectIds: orphanedIds,
        ...(line !== undefined ? { line } : {}),
        canStepBack: curr.stepIndex > 0,
      });
    }
  }

  // 3. CYCLE_DETECTED: 3-color DFS along forward pointer fields (`next`, `nextNode`, `left`, `right`, ...)
  {
    // 0 = white, 1 = gray, 2 = black
    const color = new Map<number, number>();
    const parentEdge = new Map<number, PointerIncidentEdge>();
    const cycleNodes = new Set<number>();
    const cycleEdges: PointerIncidentEdge[] = [];

    for (const obj of curr.objects) {
      if (!obj.reachable || color.has(obj.objId)) continue;

      // Iterative 3-color DFS
      interface DfsFrame {
        readonly objId: number;
        edgeIdx: number;
        readonly outEdges: readonly PointerIncidentEdge[];
      }

      const buildOutEdges = (id: number): PointerIncidentEdge[] => {
        const o = currById.get(id);
        if (!o || !o.reachable) return [];
        const edges: PointerIncidentEdge[] = [];
        for (const f of o.fields) {
          if (f.value.kind === "ref" && FORWARD_POINTER_FIELDS.has(f.name)) {
            edges.push({ fromObjId: id, toObjId: f.value.objId, fieldName: f.name });
          }
        }
        return edges;
      };

      color.set(obj.objId, 1);
      const stack: DfsFrame[] = [
        { objId: obj.objId, edgeIdx: 0, outEdges: buildOutEdges(obj.objId) },
      ];

      while (stack.length > 0) {
        const top = stack[stack.length - 1]!;
        if (top.edgeIdx >= top.outEdges.length) {
          color.set(top.objId, 2);
          stack.pop();
          continue;
        }
        const edge = top.outEdges[top.edgeIdx++]!;
        const targetColor = color.get(edge.toObjId) ?? 0;

        if (targetColor === 1) {
          // Back-edge -> directed cycle!
          cycleEdges.push(edge);
          cycleNodes.add(edge.fromObjId);
          cycleNodes.add(edge.toObjId);
          // Trace back to cycle start
          let trace = edge.fromObjId;
          let guard = 0;
          while (trace !== edge.toObjId && guard < 128) {
            const pe = parentEdge.get(trace);
            if (!pe) break;
            cycleEdges.push(pe);
            cycleNodes.add(pe.fromObjId);
            trace = pe.fromObjId;
            guard++;
          }
        } else if (targetColor === 0 && currById.has(edge.toObjId)) {
          color.set(edge.toObjId, 1);
          parentEdge.set(edge.toObjId, edge);
          stack.push({
            objId: edge.toObjId,
            edgeIdx: 0,
            outEdges: buildOutEdges(edge.toObjId),
          });
        }
      }
    }

    if (cycleEdges.length > 0) {
      const affectedIds = Array.from(cycleNodes);
      incidents.push({
        kind: "CYCLE_DETECTED",
        severity: "error",
        titleDe: "Zyklus in verketteter Struktur erkannt!",
        messageDe: `Vorwärts-Zeiger bilden eine Schleife über ${affectedIds.length} Objekt(e) (${affectedIds.map((id) => `#${id}`).join(" → ")}). Eine Durchlauf-Schleife (\`while (cur != null)\`) würde unendlich laufen.`,
        suggestionDe:
          "Überprüfe die `.next`- / `.left`- / `.right`-Zuweisungen, damit der letzte Knoten auf `null` zeigt.",
        affectedObjectIds: affectedIds,
        affectedEdges: cycleEdges,
        ...(line !== undefined ? { line } : {}),
        canStepBack: curr.stepIndex > 0,
      });
    }
  }

  // 4. DANGLING_TAIL_OR_HEAD: broken Queue / List invariants
  for (const obj of curr.objects) {
    if (!obj.reachable) continue;
    const fieldMap = new Map<string, HeapValue>();
    for (const f of obj.fields) fieldMap.set(f.name, f.value);

    const checkPair = (headName: string, tailName: string) => {
      const headVal = fieldMap.get(headName);
      const tailVal = fieldMap.get(tailName);
      if (!headVal || !tailVal) return;

      const headNull = headVal.kind === "null";
      const tailNull = tailVal.kind === "null";

      if (headNull && !tailNull && tailVal.kind === "ref") {
        incidents.push({
          kind: "DANGLING_TAIL_OR_HEAD",
          severity: "error",
          titleDe: `Invariante verletzt: '${headName}' ist null, aber '${tailName}' zeigt noch auf #${tailVal.objId}`,
          messageDe: `In ${obj.className}#${obj.objId} ist '${headName} == null' (Struktur gilt als leer), aber '${tailName}' verweist noch auf ein altes Objekt.`,
          suggestionDe: `Setze beim Entfernen des letzten Elements auch '${tailName} = null;'.`,
          affectedObjectIds: [obj.objId, tailVal.objId],
          affectedEdges: [{ fromObjId: obj.objId, toObjId: tailVal.objId, fieldName: tailName }],
          ...(line !== undefined ? { line } : {}),
          canStepBack: curr.stepIndex > 0,
        });
      } else if (!headNull && tailNull && headVal.kind === "ref") {
        incidents.push({
          kind: "DANGLING_TAIL_OR_HEAD",
          severity: "error",
          titleDe: `Invariante verletzt: '${tailName}' ist null, aber '${headName}' zeigt auf #${headVal.objId}`,
          messageDe: `In ${obj.className}#${obj.objId} zeigt '${headName}' auf #${headVal.objId}, während '${tailName}' null ist.`,
          suggestionDe: `Aktualisiere '${tailName}' immer gemeinsam mit '${headName}', wenn das erste Element eingefügt wird.`,
          affectedObjectIds: [obj.objId, headVal.objId],
          affectedEdges: [{ fromObjId: obj.objId, toObjId: headVal.objId, fieldName: headName }],
          ...(line !== undefined ? { line } : {}),
          canStepBack: curr.stepIndex > 0,
        });
      } else if (!tailNull && tailVal.kind === "ref") {
        const tailNode = currById.get(tailVal.objId);
        if (tailNode) {
          const nextField = tailNode.fields.find(
            (f) => (f.name === "next" || f.name === "nextNode") && f.value.kind === "ref",
          );
          if (nextField && nextField.value.kind === "ref") {
            incidents.push({
              kind: "DANGLING_TAIL_OR_HEAD",
              severity: "warning",
              titleDe: `Veralteter '${tailName}'-Zeiger (${tailName}.${nextField.name} != null)`,
              messageDe: `In ${obj.className}#${obj.objId} zeigt '${tailName}' (#${tailVal.objId}) noch über '${nextField.name}' auf #${nextField.value.objId} und ist nicht das echte Ende.`,
              suggestionDe: `Aktualisiere '${tailName}' beim Anhängen auf den neuen Endknoten.`,
              affectedObjectIds: [obj.objId, tailVal.objId, nextField.value.objId],
              affectedEdges: [
                { fromObjId: tailVal.objId, toObjId: nextField.value.objId, fieldName: nextField.name },
              ],
              ...(line !== undefined ? { line } : {}),
              canStepBack: curr.stepIndex > 0,
            });
          }
        }
      }
    };

    checkPair("head", "tail");
    checkPair("first", "last");
  }

  // 5. ALIASING_MUTATION: two distinct variables in the SAME stack frame (or two distinct
  //    user objects' fields) alias the same mutable object AND it mutated on a forward step.
  //    Never conflates a caller variable with a callee's `this` / parameter across frames.
  if (isForwardStep) {
    const prevById = new Map<number, HeapObjectSnapshot>();
    for (const o of prev.objects) prevById.set(o.objId, o);

    const aliasGroups = new Map<number, Set<string>>();

    // 5a. Same-frame local variable aliases
    for (const frame of curr.stackFrames) {
      const perFrame = new Map<number, Set<string>>();
      for (const local of frame.locals) {
        if (local.value.kind !== "ref") continue;
        let set = perFrame.get(local.value.objId);
        if (!set) {
          set = new Set<string>();
          perFrame.set(local.value.objId, set);
        }
        set.add(local.name);
      }
      for (const [objId, names] of perFrame.entries()) {
        if (names.size < 2) continue;
        let target = aliasGroups.get(objId);
        if (!target) {
          target = new Set<string>();
          aliasGroups.set(objId, target);
        }
        for (const n of names) target.add(n);
      }
    }

    // 5b. Distinct reachable user-object field aliases (e.g. `box1.shared` and `box2.shared`)
    const fieldOwners = new Map<number, Map<number, string>>();
    for (const obj of curr.objects) {
      if (!obj.reachable || obj.kind !== "object_graph") continue;
      for (const f of obj.fields) {
        if (f.value.kind !== "ref") continue;
        const targetObj = currById.get(f.value.objId);
        if (!targetObj || targetObj.kind === "linked_node") continue;
        let owners = fieldOwners.get(f.value.objId);
        if (!owners) {
          owners = new Map<number, string>();
          fieldOwners.set(f.value.objId, owners);
        }
        if (!owners.has(obj.objId)) {
          owners.set(obj.objId, `${obj.className}#${obj.objId}.${f.name}`);
        }
      }
    }
    for (const [objId, owners] of fieldOwners.entries()) {
      if (owners.size < 2) continue;
      let target = aliasGroups.get(objId);
      if (!target) {
        target = new Set<string>();
        aliasGroups.set(objId, target);
      }
      for (const lbl of owners.values()) target.add(lbl);
    }

    for (const [objId, labelsSet] of aliasGroups.entries()) {
      if (labelsSet.size < 2) continue;
      const currObj = currById.get(objId);
      const prevObj = prevById.get(objId);
      if (!currObj || !prevObj) continue;

      const prevFp = serializeFieldsFingerprint(prevObj);
      const currFp = serializeFieldsFingerprint(currObj);
      if (prevFp !== currFp) {
        const aliasLabels = Array.from(labelsSet);
        incidents.push({
          kind: "ALIASING_MUTATION",
          severity: "info",
          titleDe: `Aliasing-Effekt: ${aliasLabels.join(" und ")} teilen sich dasselbe Objekt`,
          messageDe: `Das gemeinsame Objekt ${currObj.className}#${objId} wurde verändert. Da ${aliasLabels.join(" & ")} auf dieselbe Heap-Adresse zeigen, sehen beide Variablen die Änderung sofort.`,
          suggestionDe:
            "In Java kopiert `b = a;` nur die Referenz, nicht das Objekt. Erstelle bei Bedarf eine echte Kopie.",
          affectedObjectIds: [objId],
          aliasLabels,
          ...(line !== undefined ? { line } : {}),
          canStepBack: curr.stepIndex > 0,
        });
      }
    }
  }

  return incidents;
}

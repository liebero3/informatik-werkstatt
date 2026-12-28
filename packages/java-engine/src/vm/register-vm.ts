import {
  BytecodeVerifyError,
  ValueTag,
  verifyProgram,
  type ClassDescriptor,
  type CompiledProgram,
  type ExceptionHandler,
  type FunctionCode,
  type ValueTagValue,
} from "../bytecode/isa.js";
import {
  buildClassLayouts,
  HeapArena,
  HeapRecordKind,
  heapTagOf,
  NULL_OBJ_ID,
  type ClassLayout,
  type HeapArenaOptions,
  type HeapDoubleArrayRecord,
  type HeapIntArrayRecord,
  type HeapLongArrayRecord,
  type HeapObjectRecord,
  type HeapRefArrayRecord,
  type ObjId,
} from "./heap-arena.js";

const INT32_MIN = -2147483648;
const INT32_MAX = 2147483647;
const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;
const INT64_MIN_FLOAT = -9223372036854775808;
const INT64_MAX_FLOAT = 9223372036854775808;

// Compile-time literal mirrors of `OpCode` so V8/JSC always emits an O(1) jump
// table for the hot dispatch `switch` (even under Vitest SSR module transforms).
const OP_NOP = 0;
const OP_MOV = 1;
const OP_LOAD_INT_IMM = 2;
const OP_LOAD_CONST = 3;
const OP_LOAD_NULL = 4;
const OP_IADD = 10;
const OP_ISUB = 11;
const OP_IMUL = 12;
const OP_IDIV = 13;
const OP_IREM = 14;
const OP_INEG = 15;
const OP_IADD_IMM = 16;
const OP_IAND = 17;
const OP_IOR = 18;
const OP_IXOR = 19;
const OP_ISHL = 20;
const OP_ISHR = 21;
const OP_IUSHR = 22;
const OP_LADD = 30;
const OP_LSUB = 31;
const OP_LMUL = 32;
const OP_LDIV = 33;
const OP_LREM = 34;
const OP_LNEG = 35;
const OP_I2L = 36;
const OP_L2I = 37;
const OP_LAND = 38;
const OP_LOR = 39;
const OP_DADD = 40;
const OP_DSUB = 41;
const OP_DMUL = 42;
const OP_DDIV = 43;
const OP_DNEG = 44;
const OP_I2D = 45;
const OP_D2I = 46;
const OP_DREM = 47;
const OP_L2D = 48;
const OP_D2L = 49;
const OP_JMP = 50;
const OP_JMP_IF_ZERO = 51;
const OP_JMP_IF_NZ = 52;
const OP_JMP_ILT = 53;
const OP_JMP_ILE = 54;
const OP_JMP_IEQ = 55;
const OP_JMP_INE = 56;
const OP_JMP_REF_EQ = 57;
const OP_JMP_REF_NE = 58;
const OP_JMP_DLT = 59;
const OP_JMP_DLE = 60;
const OP_LCMP = 61;
const OP_DCMP = 62;
const OP_LXOR = 63;
const OP_LSHL = 64;
const OP_LSHR = 65;
const OP_LUSHR = 66;
const OP_NEW_OBJ = 70;
const OP_GET_FIELD = 71;
const OP_SET_FIELD = 72;
const OP_NEW_INT_ARRAY = 73;
const OP_NEW_DOUBLE_ARRAY = 74;
const OP_NEW_REF_ARRAY = 75;
const OP_ARRAY_LEN = 76;
const OP_IALOAD = 77;
const OP_IASTORE = 78;
const OP_DALOAD = 79;
const OP_DASTORE = 80;
const OP_AALOAD = 81;
const OP_AASTORE = 82;
const OP_GET_CLASS_ID = 83;
const OP_NEW_LONG_ARRAY = 84;
const OP_LALOAD = 85;
const OP_LASTORE = 86;
const OP_GET_HEAP_TAG = 87;
const OP_CALL = 90;
const OP_RET = 91;
const OP_RET_VOID = 92;
const OP_CALL_HOST = 93;
const OP_HALT = 94;
const OP_THROW = 95;

export const OUT_OF_MEMORY_MESSAGE =
  "Der Speicher ist voll. Das Programm legt zu viele oder zu große Objekte, Listen oder Texte an. Vielleicht enthält es eine Endlosschleife.";

const HOST_CALLS_PER_SLICE = 256;
const TAG_UNINIT = ValueTag.UNINIT;
const TAG_INT = ValueTag.INT;
const TAG_LONG = ValueTag.LONG;
const TAG_DOUBLE = ValueTag.DOUBLE;
const TAG_REF = ValueTag.REF;

const REC_OBJECT = HeapRecordKind.OBJECT;
const REC_INT_ARRAY = HeapRecordKind.INT_ARRAY;
const REC_DOUBLE_ARRAY = HeapRecordKind.DOUBLE_ARRAY;
const REC_REF_ARRAY = HeapRecordKind.REF_ARRAY;
const REC_LONG_ARRAY = HeapRecordKind.LONG_ARRAY;

export const VmYield = {
  Halted: "Halted",
  StepLimit: "StepLimit",
  Trapped: "Trapped",
  WaitingForInput: "WaitingForInput",
} as const;

export type VmYieldKind = (typeof VmYield)[keyof typeof VmYield];

export const VmTrapKind = {
  NullPointerException: "NullPointerException",
  IndexOutOfBoundsException: "IndexOutOfBoundsException",
  ArrayIndexOutOfBoundsException: "ArrayIndexOutOfBoundsException",
  StringIndexOutOfBoundsException: "StringIndexOutOfBoundsException",
  NegativeArraySizeException: "NegativeArraySizeException",
  ArithmeticException: "ArithmeticException",
  ArrayStoreException: "ArrayStoreException",
  ClassCastException: "ClassCastException",
  ConcurrentModificationException: "ConcurrentModificationException",
  IllegalArgumentException: "IllegalArgumentException",
  IllegalStateException: "IllegalStateException",
  InputMismatchException: "InputMismatchException",
  NoSuchElementException: "NoSuchElementException",
  NumberFormatException: "NumberFormatException",
  StackOverflowError: "StackOverflowError",
  OutOfMemoryError: "OutOfMemoryError",
  InvalidFieldAccess: "InvalidFieldAccess",
  HostCallError: "HostCallError",
  AssertionFailedError: "AssertionFailedError",
  UnsupportedOperationException: "UnsupportedOperationException",
  PatternSyntaxException: "PatternSyntaxException",
  DuplicateFormatFlagsException: "DuplicateFormatFlagsException",
  FormatFlagsConversionMismatchException: "FormatFlagsConversionMismatchException",
  IllegalFormatArgumentIndexException: "IllegalFormatArgumentIndexException",
  IllegalFormatCodePointException: "IllegalFormatCodePointException",
  IllegalFormatConversionException: "IllegalFormatConversionException",
  IllegalFormatFlagsException: "IllegalFormatFlagsException",
  IllegalFormatPrecisionException: "IllegalFormatPrecisionException",
  IllegalFormatWidthException: "IllegalFormatWidthException",
  MissingFormatArgumentException: "MissingFormatArgumentException",
  MissingFormatWidthException: "MissingFormatWidthException",
  UnknownFormatConversionException: "UnknownFormatConversionException",
} as const;

export type VmTrapKindValue = (typeof VmTrapKind)[keyof typeof VmTrapKind];

/** Limits of the workshop and faults of the engine: they end the program, no `catch` or `finally` runs. */
const FINAL_TRAP_KINDS: ReadonlySet<string> = new Set<VmTrapKindValue>([
  VmTrapKind.OutOfMemoryError,
  VmTrapKind.HostCallError,
  VmTrapKind.InvalidFieldAccess,
]);

export interface VmTrap {
  /** Name of the exception class, for the learner's own exceptions theirs. */
  readonly kind: string;
  /** Empty if the exception has none. */
  readonly message: string;
  readonly functionId: number;
  readonly pc: number;
  /**
   * What `getMessage()` gives in Java, if that differs from `message`; `null` for no message.
   */
  readonly javaMessage?: string | null;
  /** A limit of the workshop that has the name of an exception; no `catch` or `finally` runs. */
  readonly isFinal?: boolean;
  /** Calls active when the exception was created, innermost last; missing if they are still active. */
  readonly origin?: readonly VmCodePosition[];
  /** Whether nobody caught an `AssertionError` of Java; missing in programs without exception classes. */
  readonly isFailedAssertion?: boolean;
}

/** `pc` of a waiting call is the one after its `CALL`, as in `VmCallFrameSnapshot`. */
export interface VmCodePosition {
  readonly functionId: number;
  readonly pc: number;
}

/** Connects the VM with the exception classes of the running program. */
export interface VmExceptionSupport {
  /** Class of the exception object for a runtime error of the VM. */
  classIdOf(kind: string): number | null;
  /** Creates that object; `null` if there is no memory left. */
  create(trap: VmTrap, vm: RegisterVm): ObjId | null;
  /** What to report when nobody catches `objId`. `message`: result of `getMessage()`, if known. */
  describeUncaught(objId: ObjId, message: ObjId | null, vm: RegisterVm): Pick<VmTrap, "kind" | "message" | "origin" | "isFailedAssertion">;
  /** Function that ends with `HALT` and gives `getMessage()` of its argument, which stays in its first register. */
  readonly messageFunctionId: number;
}

export interface VmValueSnapshot {
  readonly tag: ValueTagValue;
  readonly num: number;
  readonly long: bigint;
}

export interface VmCallFrameSnapshot {
  readonly depth: number;
  readonly functionId: number;
  readonly functionName: string;
  readonly pc: number;
  readonly regBase: number;
  readonly maxRegs: number;
}

export interface VmRunResult {
  readonly yield: VmYieldKind;
  readonly stepsExecuted: number;
  readonly totalSteps: number;
  readonly returnValue?: VmValueSnapshot;
  readonly trap?: VmTrap;
  readonly inputPrompt?: string;
}

export interface HostCallContext {
  readonly vm: RegisterVm;
  readonly heap: HeapArena;
  readonly argc: number;
  readIntArg(index: number): number;
  readLongArg(index: number): bigint;
  readDoubleArg(index: number): number;
  readRefArg(index: number): ObjId;
  readTagArg(index: number): ValueTagValue;
}

export type HostCallReturn =
  | { readonly kind: "void" }
  | { readonly kind: "int"; readonly value: number }
  | { readonly kind: "long"; readonly value: bigint }
  | { readonly kind: "double"; readonly value: number }
  | { readonly kind: "ref"; readonly value: ObjId }
  | {
      readonly kind: "trap";
      readonly trapKind: VmTrapKindValue;
      readonly message: string;
      /** See `VmTrap`. */
      readonly javaMessage?: string | null;
      readonly isFinal?: boolean;
    }
  | { readonly kind: "suspend_input"; readonly prompt?: string };

export type HostFunction = (ctx: HostCallContext) => HostCallReturn;

export class VmReentrancyError extends Error {
  constructor(message = "Host intrinsic attempted synchronous re-entry into Java VM") {
    super(message);
    this.name = "VmReentrancyError";
  }
}

export interface RegisterVmOptions {
  /** Total register slots across all stacked overlapping frames (default: 32_768). */
  readonly registerCapacity?: number;
  /** Maximum call stack depth (default: 1024). */
  readonly maxCallDepth?: number;
  /** Pre-allocated ringbuffer capacity for time-travel debug deltas (default: 65_536). */
  readonly deltaRingCapacity?: number;
  /** HeapArena configuration (including `gcEveryNAllocs` stress hook). */
  readonly heap?: HeapArenaOptions;
  /** Host functions indexed by `CALL_HOST` `c` operand. */
  readonly hostFunctions?: readonly HostFunction[];
  /** Without it nothing can be caught: every runtime error ends the program. */
  readonly exceptions?: VmExceptionSupport;
  /** Skip static bytecode verification (default: `false`, fail-closed). */
  readonly skipVerification?: boolean;
}

// ---------------------------------------------------------------------------
// Compact Pre-Allocated Delta Ringbuffer (Zero-Alloc Time-Travel)
// ---------------------------------------------------------------------------

const DeltaKind = {
  PC_STATE: 1,
  REG: 2,
  FIELD: 3,
  INT_ELEM: 4,
  DOUBLE_ELEM: 5,
  REF_ELEM: 6,
  FRAME_SLOT: 7,
  LONG_ELEM: 8,
} as const;

class DeltaRingBuffer {
  readonly capacity: number;
  private readonly stepId: Uint32Array;
  private readonly kind: Uint8Array;
  private readonly objId: Int32Array;
  private readonly index: Int32Array;
  private readonly prevNum: Float64Array;
  private readonly prevLong: BigInt64Array;
  private readonly prevTag: Uint8Array;
  private readonly extraA: Int32Array;
  private readonly extraB: Int32Array;
  private readonly extraC: Int32Array;

  private writePos = 0;
  private count = 0;

  constructor(capacity: number) {
    this.capacity = Math.max(64, capacity | 0);
    this.stepId = new Uint32Array(this.capacity);
    this.kind = new Uint8Array(this.capacity);
    this.objId = new Int32Array(this.capacity);
    this.index = new Int32Array(this.capacity);
    this.prevNum = new Float64Array(this.capacity);
    this.prevLong = new BigInt64Array(this.capacity);
    this.prevTag = new Uint8Array(this.capacity);
    this.extraA = new Int32Array(this.capacity);
    this.extraB = new Int32Array(this.capacity);
    this.extraC = new Int32Array(this.capacity);
  }

  get length(): number {
    return this.count;
  }

  clear(): void {
    this.writePos = 0;
    this.count = 0;
  }

  private pushSlot(): number {
    const slot = this.writePos;
    this.writePos = (slot + 1) % this.capacity;
    if (this.count < this.capacity) {
      this.count += 1;
    }
    return slot;
  }

  recordPcState(
    step: number,
    pc: number,
    funcId: number,
    regBase: number,
    callDepth: number,
  ): void {
    const s = this.pushSlot();
    this.stepId[s] = step;
    this.kind[s] = DeltaKind.PC_STATE;
    this.index[s] = pc;
    this.extraA[s] = funcId;
    this.extraB[s] = regBase;
    this.extraC[s] = callDepth;
  }

  recordReg(
    step: number,
    absReg: number,
    prevNum: number,
    prevLong: bigint,
    prevTag: number,
  ): void {
    const s = this.pushSlot();
    this.stepId[s] = step;
    this.kind[s] = DeltaKind.REG;
    this.index[s] = absReg;
    this.prevNum[s] = prevNum;
    this.prevLong[s] = prevLong;
    this.prevTag[s] = prevTag;
  }

  recordField(
    step: number,
    objId: ObjId,
    fieldIdx: number,
    prevNum: number,
    prevLong: bigint,
    prevTag: number,
  ): void {
    const s = this.pushSlot();
    this.stepId[s] = step;
    this.kind[s] = DeltaKind.FIELD;
    this.objId[s] = objId;
    this.index[s] = fieldIdx;
    this.prevNum[s] = prevNum;
    this.prevLong[s] = prevLong;
    this.prevTag[s] = prevTag;
  }

  recordIntElem(step: number, objId: ObjId, elemIdx: number, prevVal: number): void {
    const s = this.pushSlot();
    this.stepId[s] = step;
    this.kind[s] = DeltaKind.INT_ELEM;
    this.objId[s] = objId;
    this.index[s] = elemIdx;
    this.prevNum[s] = prevVal;
  }

  recordDoubleElem(step: number, objId: ObjId, elemIdx: number, prevVal: number): void {
    const s = this.pushSlot();
    this.stepId[s] = step;
    this.kind[s] = DeltaKind.DOUBLE_ELEM;
    this.objId[s] = objId;
    this.index[s] = elemIdx;
    this.prevNum[s] = prevVal;
  }

  recordRefElem(step: number, objId: ObjId, elemIdx: number, prevRef: ObjId): void {
    const s = this.pushSlot();
    this.stepId[s] = step;
    this.kind[s] = DeltaKind.REF_ELEM;
    this.objId[s] = objId;
    this.index[s] = elemIdx;
    this.prevNum[s] = prevRef;
  }

  recordLongElem(step: number, objId: ObjId, elemIdx: number, prevLong: bigint): void {
    const s = this.pushSlot();
    this.stepId[s] = step;
    this.kind[s] = DeltaKind.LONG_ELEM;
    this.objId[s] = objId;
    this.index[s] = elemIdx;
    this.prevLong[s] = prevLong;
  }

  recordFrameSlot(
    step: number,
    depth: number,
    prevFuncId: number,
    prevReturnPc: number,
    prevRegBase: number,
  ): void {
    const s = this.pushSlot();
    this.stepId[s] = step;
    this.kind[s] = DeltaKind.FRAME_SLOT;
    this.index[s] = depth;
    this.extraA[s] = prevFuncId;
    this.extraB[s] = prevReturnPc;
    this.extraC[s] = prevRegBase;
  }

  peekStepId(): number {
    if (this.count === 0) {
      return -1;
    }
    const last = (this.writePos - 1 + this.capacity) % this.capacity;
    return this.stepId[last]!;
  }

  /**
   * Verifies that all records for `targetStep`—specifically its initial
   * `PC_STATE` boundary record—are still present in the ringbuffer and have
   * not been truncated by wraparound.
   */
  hasCompleteStep(targetStep: number): boolean {
    let remaining = this.count;
    let cursor = (this.writePos - 1 + this.capacity) % this.capacity;
    while (remaining > 0) {
      if (this.stepId[cursor] !== targetStep) {
        return false;
      }
      if (this.kind[cursor] === DeltaKind.PC_STATE) {
        return true;
      }
      cursor = (cursor - 1 + this.capacity) % this.capacity;
      remaining -= 1;
    }
    return false;
  }

  /** Drops truncated trailing records belonging to an incomplete wrapped step. */
  discardStep(targetStep: number): void {
    while (this.count > 0 && this.peekStepId() === targetStep) {
      this.popLatest();
    }
  }

  popLatest(): number {
    const last = (this.writePos - 1 + this.capacity) % this.capacity;
    this.writePos = last;
    this.count -= 1;
    return last;
  }

  getKind(slot: number): number {
    return this.kind[slot]!;
  }

  getObjId(slot: number): number {
    return this.objId[slot]!;
  }

  getIndex(slot: number): number {
    return this.index[slot]!;
  }

  getPrevNum(slot: number): number {
    return this.prevNum[slot]!;
  }

  getPrevLong(slot: number): bigint {
    return this.prevLong[slot]!;
  }

  getPrevTag(slot: number): number {
    return this.prevTag[slot]!;
  }

  getExtraA(slot: number): number {
    return this.extraA[slot]!;
  }

  getExtraB(slot: number): number {
    return this.extraB[slot]!;
  }

  getExtraC(slot: number): number {
    return this.extraC[slot]!;
  }
}

// ---------------------------------------------------------------------------
// Dual-Loop 32-Bit Register VM
// ---------------------------------------------------------------------------

/**
 * Clean-room Dual-Loop 32-Bit Register VM with:
 * - Dual-Lane SoA RegisterFile (`Float64Array` + `BigInt64Array` + `Uint8Array`)
 * - Overlapping register windows for zero-copy `CALL` / `RET`
 * - `HeapArena` + Non-Moving Mark-Sweep GC
 * - Fast-Loop (`runFast`) with zero debug-recording overhead & cooperative step budget
 * - Debug-Loop (`runDebug` / `stepForward` / `stepBack`) with pre-allocated delta ringbuffer
 * - Strict Re-Entrancy Guard (`VmReentrancyError`)
 */
export class RegisterVm {
  readonly program: CompiledProgram;
  readonly heap: HeapArena;

  // Dual-Lane SoA RegisterFile
  readonly regsNum: Float64Array;
  readonly regsLong: BigInt64Array;
  readonly regsTag: Uint8Array;
  readonly registerCapacity: number;

  // Pre-flattened constant pool
  private readonly constNum: Float64Array;
  private readonly constLong: BigInt64Array;
  private readonly constTag: Uint8Array;

  // Precomputed class layouts & function table
  private readonly classLayouts: readonly ClassLayout[];
  private readonly functions: readonly FunctionCode[];
  private readonly hostFunctions: readonly HostFunction[];

  // Flat pre-allocated call stack (zero GC allocations on CALL/RET)
  private readonly maxCallDepth: number;
  private readonly frameFuncId: Int32Array;
  private readonly frameReturnPc: Int32Array;
  private readonly frameRegBase: Int32Array;

  // Live execution state
  private funcId: number;
  private pc = 0;
  private regBase = 0;
  private callDepth = 0;
  private totalSteps = 0;
  private halted = false;
  private lastTrap: VmTrap | null = null;
  private lastReturnValue: VmValueSnapshot | null = null;

  // Re-entrancy guard
  private inHostCall = false;
  /** Host calls until `runSlice` returns; 0 = unlimited (all other run modes). */
  private hostCallsLeft = 0;

  private readonly exceptions: VmExceptionSupport | null;
  /** Object of the last `THROW`, while it is on its way to a handler. */
  private thrownObjId: ObjId = NULL_OBJ_ID;

  // Time-travel debug delta ringbuffer
  private readonly deltaRing: DeltaRingBuffer;
  private debugStepSeq = 0;

  constructor(program: CompiledProgram, options: RegisterVmOptions = {}) {
    if (!options.skipVerification) {
      const verification = verifyProgram(program);
      if (!verification.ok) {
        throw new BytecodeVerifyError(verification.errors);
      }
    }

    this.program = program;
    this.functions = program.functions;
    this.classLayouts = buildClassLayouts(program.classes);
    this.hostFunctions = options.hostFunctions ?? [];
    this.exceptions = options.exceptions ?? null;
    this.heap = new HeapArena(options.heap);

    this.registerCapacity = options.registerCapacity ?? 32_768;
    this.maxCallDepth = options.maxCallDepth ?? 1024;
    if (!Number.isInteger(this.maxCallDepth) || this.maxCallDepth < 1) {
      throw new RangeError(`maxCallDepth (${this.maxCallDepth}) must be an integer >= 1`);
    }
    const entryFn = this.functions[program.entryFunctionId];
    if (entryFn === undefined) {
      throw new RangeError(`Entry function id ${program.entryFunctionId} is out of bounds`);
    }
    if (!Number.isInteger(this.registerCapacity) || this.registerCapacity < entryFn.maxRegs) {
      throw new RangeError(
        `registerCapacity (${this.registerCapacity}) must be >= entry function maxRegs (${entryFn.maxRegs})`,
      );
    }

    this.regsNum = new Float64Array(this.registerCapacity);
    this.regsLong = new BigInt64Array(this.registerCapacity);
    this.regsTag = new Uint8Array(this.registerCapacity);

    this.frameFuncId = new Int32Array(this.maxCallDepth);
    this.frameReturnPc = new Int32Array(this.maxCallDepth);
    this.frameRegBase = new Int32Array(this.maxCallDepth);

    // Flatten constant pool into SoA typed arrays.
    const constCount = program.constants.length;
    this.constNum = new Float64Array(constCount);
    this.constLong = new BigInt64Array(constCount);
    this.constTag = new Uint8Array(constCount);
    for (let i = 0; i < constCount; i++) {
      const entry = program.constants[i]!;
      if (entry.kind === "int") {
        this.constNum[i] = entry.value | 0;
        this.constTag[i] = TAG_INT;
      } else if (entry.kind === "long") {
        this.constLong[i] = entry.value;
        this.constTag[i] = TAG_LONG;
      } else {
        this.constNum[i] = entry.value;
        this.constTag[i] = TAG_DOUBLE;
      }
    }

    this.deltaRing = new DeltaRingBuffer(options.deltaRingCapacity ?? 65_536);
    this.funcId = program.entryFunctionId;
    this.frameFuncId[0] = this.funcId;
    this.frameReturnPc[0] = -1;
    this.frameRegBase[0] = 0;
  }

  get currentPc(): number {
    return this.pc;
  }

  get currentFunctionId(): number {
    return this.funcId;
  }

  get currentRegBase(): number {
    return this.regBase;
  }

  get currentCallDepth(): number {
    return this.callDepth;
  }

  get isHalted(): boolean {
    return this.halted;
  }

  get executedSteps(): number {
    return this.totalSteps;
  }

  get trap(): VmTrap | null {
    return this.lastTrap;
  }

  /** Read a register in the current active frame. */
  getRegister(localIndex: number): VmValueSnapshot {
    const abs = this.regBase + localIndex;
    return {
      tag: this.regsTag[abs] as ValueTagValue,
      num: this.regsNum[abs]!,
      long: this.regsLong[abs]!,
    };
  }

  /** Read-only class table from the compiled bytecode program. */
  getClassTable(): readonly ClassDescriptor[] {
    return this.program.classes;
  }

  /** Read-only snapshot of all active call frames (`0..callDepth`). */
  getCallStackSnapshot(): readonly VmCallFrameSnapshot[] {
    const frames: VmCallFrameSnapshot[] = [];
    for (let d = 0; d < this.callDepth; d++) {
      const fId = this.frameFuncId[d]!;
      const fn = this.functions[fId];
      frames.push({
        depth: d,
        functionId: fId,
        functionName: fn?.name ?? `fn#${fId}`,
        pc: this.frameReturnPc[d]!,
        regBase: this.frameRegBase[d]!,
        maxRegs: fn?.maxRegs ?? 0,
      });
    }
    const topFn = this.functions[this.funcId];
    frames.push({
      depth: this.callDepth,
      functionId: this.funcId,
      functionName: topFn?.name ?? `fn#${this.funcId}`,
      pc: this.pc,
      regBase: this.regBase,
      maxRegs: topFn?.maxRegs ?? 0,
    });
    return frames;
  }

  /** Read-only snapshot of local register values for the active frame (or a specific frame depth). */
  getLocalRegisterValues(frameDepth: number = this.callDepth): readonly VmValueSnapshot[] {
    if (!Number.isInteger(frameDepth) || frameDepth < 0 || frameDepth > this.callDepth) {
      return [];
    }
    const isTop = frameDepth === this.callDepth;
    const fId = isTop ? this.funcId : this.frameFuncId[frameDepth];
    const base = isTop ? this.regBase : this.frameRegBase[frameDepth];
    if (fId === undefined || base === undefined) return [];
    const fn = this.functions[fId];
    if (!fn) return [];
    const count = Math.min(fn.maxRegs, this.registerCapacity - base);
    const out: VmValueSnapshot[] = [];
    for (let i = 0; i < count; i++) {
      const abs = base + i;
      out.push({
        tag: this.regsTag[abs] as ValueTagValue,
        num: this.regsNum[abs]!,
        long: this.regsLong[abs]!,
      });
    }
    return out;
  }

  /**
   * Trigger a Mark-Sweep GC cycle scanning live register roots across ALL
   * active call frames `0..callDepth`.
   */
  collectGarbage(): number {
    // Nearly full memory means one collection per few objects: let the caller check the clock.
    this.requestYield();
    const functions = this.functions;
    const frameFuncId = this.frameFuncId;
    const frameRegBase = this.frameRegBase;
    const callDepth = this.callDepth;
    const activeFuncId = this.funcId;
    const activeRegBase = this.regBase;
    const regCap = this.registerCapacity;
    const regsTag = this.regsTag;
    const regsNum = this.regsNum;

    function* iterRoots(): Iterable<ObjId> {
      for (let d = 0; d < callDepth; d++) {
        const fBase = frameRegBase[d]!;
        const fEnd = Math.min(regCap, fBase + functions[frameFuncId[d]!]!.maxRegs);
        for (let i = fBase; i < fEnd; i++) {
          if (regsTag[i] === TAG_REF) {
            const id = regsNum[i]! | 0;
            if (id > 0) {
              yield id;
            }
          }
        }
      }
      const topEnd = Math.min(regCap, activeRegBase + functions[activeFuncId]!.maxRegs);
      for (let i = activeRegBase; i < topEnd; i++) {
        if (regsTag[i] === TAG_REF) {
          const id = regsNum[i]! | 0;
          if (id > 0) {
            yield id;
          }
        }
      }
    }

    return this.heap.collect(iterRoots());
  }

  private assertNotReentrant(): void {
    if (this.inHostCall) {
      throw new VmReentrancyError();
    }
  }

  private makeTrap(
    kind: VmTrapKindValue,
    message: string,
    fnId: number,
    pc: number,
    { javaMessage, isFinal }: Pick<VmTrap, "javaMessage" | "isFinal"> = {},
  ): VmTrap {
    const trap: VmTrap = {
      kind,
      message,
      functionId: fnId,
      pc,
      ...(javaMessage !== undefined ? { javaMessage } : {}),
      ...(isFinal ? { isFinal } : {}),
    };
    this.lastTrap = trap;
    this.halted = true;
    return trap;
  }

  /** Stops at a `THROW`; `settleTrap` looks for the handler. */
  private makeThrow(objId: ObjId, fnId: number, pc: number): VmTrap {
    if (objId === NULL_OBJ_ID) {
      return this.makeTrap(VmTrapKind.NullPointerException, "Cannot throw null", fnId, pc);
    }
    this.thrownObjId = objId;
    return this.makeTrap(VmTrapKind.HostCallError, "Uncaught exception", fnId, pc);
  }

  /** Active calls from the innermost to the outermost, at most `limit`. */
  captureCallStack(limit: number): VmCodePosition[] {
    const positions: VmCodePosition[] = [{ functionId: this.funcId, pc: this.pc }];
    for (let d = this.callDepth - 1; d >= 0 && positions.length < limit; d--) {
      positions.push({ functionId: this.frameFuncId[d]!, pc: this.frameReturnPc[d]! });
    }
    return positions;
  }

  /** First argument of the call `depth` calls above the current one (`0` = the current one). */
  getReceiverOfCall(depth: number): ObjId {
    const base = depth === 0 ? this.regBase : this.frameRegBase[this.callDepth - depth];
    return base !== undefined && this.regsTag[base] === TAG_REF ? this.regsNum[base]! | 0 : NULL_OBJ_ID;
  }

  /**
   * Whether the program goes on although the running loop has ended with `result`: an exception
   * that is caught, or one that nobody catches and whose `getMessage()` runs now, as an ordinary
   * call with the same limits and steps as all others. `deltaStep`: see `invokeHost`.
   */
  private goesOnAfter(result: VmRunResult, deltaStep: number): boolean {
    if (result.yield === VmYield.Trapped) return this.settleTrap(deltaStep);
    if (result.yield === VmYield.Halted && this.funcId === this.exceptions?.messageFunctionId) {
      this.endReport(this.callDepth, result.returnValue!.num | 0, this.exceptions, deltaStep);
    }
    return false;
  }

  /**
   * The program has stopped with a trap. Goes on in the innermost handler that catches it and
   * returns `true`; if there is none, the calls stay as they are and `lastTrap` says what was thrown.
   */
  private settleTrap(deltaStep: number): boolean {
    const trap = this.lastTrap!;
    const exceptions = this.exceptions;
    if (exceptions === null) return false;
    let objId = this.thrownObjId;
    this.thrownObjId = NULL_OBJ_ID;
    const isThrown = objId !== NULL_OBJ_ID;
    if (!isThrown && (trap.isFinal || FINAL_TRAP_KINDS.has(trap.kind))) return false;

    const thrown = isThrown ? this.heap.get(objId) : null;
    const classId = thrown?.kind === REC_OBJECT ? thrown.classId : exceptions.classIdOf(trap.kind);
    const found = this.findHandler(classId, exceptions.messageFunctionId);
    if (found.handler === null) {
      if (found.depth >= 0) {
        // `getMessage()` of an exception nobody has caught fails itself: only its text is missing.
        this.endReport(found.depth, null, exceptions, deltaStep);
        return false;
      }
      return isThrown && this.startReport(objId, exceptions, deltaStep);
    }
    if (!isThrown) {
      if (this.heap.shouldCollect()) this.collectGarbage();
      let created = exceptions.create(trap, this);
      if (created === null) {
        this.collectGarbage();
        created = exceptions.create(trap, this);
      }
      if (created === null) {
        this.makeTrap(VmTrapKind.OutOfMemoryError, OUT_OF_MEMORY_MESSAGE, trap.functionId, trap.pc);
        return false;
      }
      objId = created;
    }
    this.endCallsInside(found.depth, deltaStep);
    this.setReference(this.regBase + found.handler.reg, objId, deltaStep);
    this.pc = found.handler.handlerPc;
    this.halted = false;
    this.lastTrap = null;
    return true;
  }

  /** Without a handler, `depth` is that of the call to `messageFunctionId`, or -1. */
  private findHandler(
    classId: number | null,
    messageFunctionId: number,
  ): { readonly depth: number; readonly handler: ExceptionHandler | null } {
    let functionId = this.funcId;
    let pc = this.pc;
    for (let depth = this.callDepth; ; ) {
      if (functionId === messageFunctionId) return { depth, handler: null };
      for (const handler of this.functions[functionId]!.handlers ?? []) {
        const isAround = handler.fromPc <= pc && pc < handler.toPc;
        if (isAround && classId !== null && handler.classIds?.has(classId) !== false) return { depth, handler };
      }
      depth -= 1;
      if (depth < 0) return { depth, handler: null };
      functionId = this.frameFuncId[depth]!;
      pc = this.frameReturnPc[depth]! - 1;
    }
  }

  private recordRegister(abs: number, deltaStep: number): void {
    if (deltaStep > 0) {
      this.deltaRing.recordReg(deltaStep, abs, this.regsNum[abs]!, this.regsLong[abs]!, this.regsTag[abs]!);
    }
  }

  private setReference(abs: number, objId: ObjId, deltaStep: number): void {
    this.recordRegister(abs, deltaStep);
    this.regsNum[abs] = objId;
    this.regsTag[abs] = TAG_REF;
  }

  private clearRegisters(from: number, to: number, deltaStep: number): void {
    for (let abs = from; abs < to; abs++) {
      if (this.regsTag[abs] === TAG_UNINIT) continue;
      this.recordRegister(abs, deltaStep);
      this.regsTag[abs] = TAG_UNINIT;
    }
  }

  /** Ends all calls inside the one at `depth`. Like a return, so their registers keep no objects alive. */
  private endCallsInside(depth: number, deltaStep: number): void {
    if (depth === this.callDepth) return;
    let from = this.regBase;
    let to = from + this.functions[this.funcId]!.maxRegs;
    for (let d = this.callDepth - 1; d > depth; d--) {
      from = this.frameRegBase[d]!;
      to = Math.max(to, from + this.functions[this.frameFuncId[d]!]!.maxRegs);
    }
    this.clearRegisters(from, to, deltaStep);
    this.funcId = this.frameFuncId[depth]!;
    this.pc = this.frameReturnPc[depth]! - 1;
    this.regBase = this.frameRegBase[depth]!;
    this.callDepth = depth;
  }

  /**
   * Calls `getMessage()` of an exception nobody has caught, as Java does to report it. Returns
   * `false` if there is no room for the call; then the program ends without the text.
   */
  private startReport(objId: ObjId, exceptions: VmExceptionSupport, deltaStep: number): boolean {
    const { callDepth, regBase } = this;
    const base = regBase + this.functions[this.funcId]!.maxRegs;
    const end = base + this.functions[exceptions.messageFunctionId]!.maxRegs;
    if (callDepth + 1 >= this.maxCallDepth || end > this.registerCapacity) {
      this.reportUncaught(objId, null, exceptions);
      return false;
    }
    if (deltaStep > 0) {
      this.deltaRing.recordFrameSlot(
        deltaStep,
        callDepth,
        this.frameFuncId[callDepth]!,
        this.frameReturnPc[callDepth]!,
        this.frameRegBase[callDepth]!,
      );
    }
    this.frameFuncId[callDepth] = this.funcId;
    this.frameReturnPc[callDepth] = this.pc + 1;
    this.frameRegBase[callDepth] = regBase;
    this.clearRegisters(base, end, deltaStep);
    this.setReference(base, objId, deltaStep);
    this.callDepth = callDepth + 1;
    this.funcId = exceptions.messageFunctionId;
    this.regBase = base;
    this.pc = 0;
    this.halted = false;
    this.lastTrap = null;
    return true;
  }

  /** `depth`: call that `startReport` has made. The program ends where the exception was thrown. */
  private endReport(depth: number, message: ObjId | null, exceptions: VmExceptionSupport, deltaStep: number): void {
    const objId = this.getReceiverOfCall(this.callDepth - depth);
    this.endCallsInside(depth - 1, deltaStep);
    this.reportUncaught(objId, message, exceptions);
  }

  private reportUncaught(objId: ObjId, message: ObjId | null, exceptions: VmExceptionSupport): void {
    this.lastTrap = { ...exceptions.describeUncaught(objId, message, this), functionId: this.funcId, pc: this.pc };
    this.lastReturnValue = null;
    this.halted = true;
  }

  private invokeHost(
    argBase: number,
    argc: number,
    hostIdx: number,
    fnId: number,
    pc: number,
    recordDeltaStep: number,
  ):
    | { readonly kind: "ok" }
    | { readonly kind: "trap"; readonly trap: VmTrap }
    | { readonly kind: "suspend_input"; readonly prompt?: string } {
    const hostFn = this.hostFunctions[hostIdx];
    if (hostFn === undefined) {
      return {
        kind: "trap",
        trap: this.makeTrap(
          VmTrapKind.HostCallError,
          `Unregistered host function #${hostIdx}`,
          fnId,
          pc,
        ),
      };
    }

    const base = this.regBase + argBase;
    const regsNum = this.regsNum;
    const regsLong = this.regsLong;
    const regsTag = this.regsTag;

    const ctx: HostCallContext = {
      vm: this,
      heap: this.heap,
      argc,
      readIntArg(index: number): number {
        return regsNum[base + index]! | 0;
      },
      readLongArg(index: number): bigint {
        return regsLong[base + index]!;
      },
      readDoubleArg(index: number): number {
        return regsNum[base + index]!;
      },
      readRefArg(index: number): ObjId {
        return regsNum[base + index]! | 0;
      },
      readTagArg(index: number): ValueTagValue {
        return regsTag[base + index] as ValueTagValue;
      },
    };

    let ret: HostCallReturn;
    this.inHostCall = true;
    try {
      ret = hostFn(ctx);
      if (ret.kind === "trap" && ret.trapKind === VmTrapKind.OutOfMemoryError) {
        // Host allocations never collect garbage themselves: free unused objects, then retry.
        this.collectGarbage();
        ret = hostFn(ctx);
      }
    } catch (err: unknown) {
      if (err instanceof VmReentrancyError) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      return {
        kind: "trap",
        trap: this.makeTrap(VmTrapKind.HostCallError, msg, fnId, pc),
      };
    } finally {
      this.inHostCall = false;
    }

    if (ret.kind === "trap") {
      return {
        kind: "trap",
        trap: this.makeTrap(ret.trapKind, ret.message, fnId, pc, ret),
      };
    }

    if (ret.kind === "suspend_input") {
      return ret.prompt !== undefined
        ? { kind: "suspend_input", prompt: ret.prompt }
        : { kind: "suspend_input" };
    }

    if (ret.kind !== "void") {
      if (recordDeltaStep > 0) {
        this.deltaRing.recordReg(
          recordDeltaStep,
          base,
          regsNum[base]!,
          regsLong[base]!,
          regsTag[base]!,
        );
      }
      if (ret.kind === "int") {
        regsNum[base] = ret.value | 0;
        regsTag[base] = TAG_INT;
      } else if (ret.kind === "long") {
        regsLong[base] = ret.value;
        regsTag[base] = TAG_LONG;
      } else if (ret.kind === "double") {
        regsNum[base] = ret.value;
        regsTag[base] = TAG_DOUBLE;
      } else {
        regsNum[base] = ret.value | 0;
        regsTag[base] = TAG_REF;
      }
    }
    return { kind: "ok" };
  }

  /**
   * Like `runFast`, but also returns (with `VmYield.StepLimit`) after at most
   * `HOST_CALLS_PER_SLICE` host calls or when a host function calls `requestYield()`.
   * Lets the caller check clock and memory between slices.
   */
  runSlice(stepBudget: number): VmRunResult {
    this.hostCallsLeft = HOST_CALLS_PER_SLICE;
    const result = this.runFast(stepBudget);
    this.hostCallsLeft = 0;
    return result;
  }

  /** Ends the current `runSlice` after the running instruction; no effect in other run modes. */
  requestYield(): void {
    if (this.hostCallsLeft > 0) this.hostCallsLeft = 1;
  }

  // -------------------------------------------------------------------------
  // Fast-Loop (Zero Debug-Recording Overhead, Cooperative Step Budget)
  // -------------------------------------------------------------------------

  runFast(stepBudget = 50_000_000): VmRunResult {
    this.assertNotReentrant();
    const wasHalted = this.halted;
    let result = this.runFastLoop(stepBudget);
    let steps = result.stepsExecuted;
    while (!wasHalted && this.goesOnAfter(result, 0)) {
      // A caught exception counts like a host call, so the caller of `runSlice` still sees the clock.
      const isSliceOver = this.hostCallsLeft > 0 && --this.hostCallsLeft === 0;
      result = this.runFastLoop(isSliceOver ? 0 : stepBudget - steps);
      steps += result.stepsExecuted;
    }
    return this.endOfRun(result, steps);
  }

  private endOfRun(result: VmRunResult, stepsExecuted: number): VmRunResult {
    if (this.lastTrap !== null && result.trap !== this.lastTrap) {
      return { yield: VmYield.Trapped, stepsExecuted, totalSteps: this.totalSteps, trap: this.lastTrap };
    }
    return result.stepsExecuted === stepsExecuted ? result : { ...result, stepsExecuted };
  }

  private runFastLoop(stepBudget: number): VmRunResult {
    if (this.halted) {
      if (this.lastTrap !== null) {
        return {
          yield: VmYield.Trapped,
          stepsExecuted: 0,
          totalSteps: this.totalSteps,
          trap: this.lastTrap,
        };
      }
      return this.lastReturnValue !== null
        ? {
            yield: VmYield.Halted,
            stepsExecuted: 0,
            totalSteps: this.totalSteps,
            returnValue: this.lastReturnValue,
          }
        : {
            yield: VmYield.Halted,
            stepsExecuted: 0,
            totalSteps: this.totalSteps,
          };
    }

    const regsNum = this.regsNum;
    const regsLong = this.regsLong;
    const regsTag = this.regsTag;
    const constNum = this.constNum;
    const constLong = this.constLong;
    const constTag = this.constTag;
    const functions = this.functions;
    const classLayouts = this.classLayouts;
    const frameFuncId = this.frameFuncId;
    const frameReturnPc = this.frameReturnPc;
    const frameRegBase = this.frameRegBase;
    const maxCallDepth = this.maxCallDepth;
    const regCap = this.registerCapacity;
    const heap = this.heap;

    let funcId = this.funcId;
    let fn = functions[funcId]!;
    let code = fn.code;
    let pc = this.pc;
    let regBase = this.regBase;
    let callDepth = this.callDepth;
    let steps = 0;

    const syncState = (): void => {
      this.funcId = funcId;
      this.pc = pc;
      this.regBase = regBase;
      this.callDepth = callDepth;
      this.totalSteps += steps;
    };

    const failTrap = (kind: VmTrapKindValue, message: string, java?: Pick<VmTrap, "javaMessage">): VmRunResult => {
      syncState();
      const trap = this.makeTrap(kind, message, funcId, pc, java);
      return {
        yield: VmYield.Trapped,
        stepsExecuted: steps,
        totalSteps: this.totalSteps,
        trap,
      };
    };

    while (steps < stepBudget) {
      const instr = code[pc]!;
      const op = instr & 0xff;
      steps += 1;

      switch (op) {
        case OP_NOP:
          pc += 1;
          break;

        case OP_MOV: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const src = regBase + ((instr >>> 16) & 0xff);
          const tag = regsTag[src]!;
          regsTag[dst] = tag;
          if (tag === TAG_LONG) {
            regsLong[dst] = regsLong[src]!;
          } else {
            regsNum[dst] = regsNum[src]!;
          }
          pc += 1;
          break;
        }

        case OP_LOAD_INT_IMM: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          regsNum[dst] = instr >> 16;
          regsTag[dst] = TAG_INT;
          pc += 1;
          break;
        }

        case OP_LOAD_CONST: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const bx = instr >>> 16;
          const tag = constTag[bx]!;
          regsTag[dst] = tag;
          if (tag === TAG_LONG) {
            regsLong[dst] = constLong[bx]!;
          } else {
            regsNum[dst] = constNum[bx]!;
          }
          pc += 1;
          break;
        }

        case OP_LOAD_NULL: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          regsNum[dst] = NULL_OBJ_ID;
          regsTag[dst] = TAG_REF;
          pc += 1;
          break;
        }

        // --- 32-bit int arithmetic ---
        case OP_IADD: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const b = regBase + ((instr >>> 16) & 0xff);
          const c = regBase + (instr >>> 24);
          regsNum[dst] = (regsNum[b]! + regsNum[c]!) | 0;
          regsTag[dst] = TAG_INT;
          pc += 1;
          break;
        }

        case OP_ISUB: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const b = regBase + ((instr >>> 16) & 0xff);
          const c = regBase + (instr >>> 24);
          regsNum[dst] = (regsNum[b]! - regsNum[c]!) | 0;
          regsTag[dst] = TAG_INT;
          pc += 1;
          break;
        }

        case OP_IMUL: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const b = regBase + ((instr >>> 16) & 0xff);
          const c = regBase + (instr >>> 24);
          regsNum[dst] = Math.imul(regsNum[b]!, regsNum[c]!);
          regsTag[dst] = TAG_INT;
          pc += 1;
          break;
        }

        case OP_IDIV: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const lhs = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          const rhs = regsNum[regBase + (instr >>> 24)]! | 0;
          if (rhs === 0) {
            return failTrap(VmTrapKind.ArithmeticException, "/ by zero");
          }
          regsNum[dst] = lhs === INT32_MIN && rhs === -1 ? INT32_MIN : (lhs / rhs) | 0;
          regsTag[dst] = TAG_INT;
          pc += 1;
          break;
        }

        case OP_IREM: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const lhs = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          const rhs = regsNum[regBase + (instr >>> 24)]! | 0;
          if (rhs === 0) {
            return failTrap(VmTrapKind.ArithmeticException, "/ by zero");
          }
          regsNum[dst] = lhs === INT32_MIN && rhs === -1 ? 0 : (lhs % rhs) | 0;
          regsTag[dst] = TAG_INT;
          pc += 1;
          break;
        }

        case OP_INEG: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const src = regBase + ((instr >>> 16) & 0xff);
          regsNum[dst] = -regsNum[src]! | 0;
          regsTag[dst] = TAG_INT;
          pc += 1;
          break;
        }

        case OP_IADD_IMM: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          regsNum[dst] = (regsNum[dst]! + (instr >> 16)) | 0;
          regsTag[dst] = TAG_INT;
          pc += 1;
          break;
        }

        case OP_IAND: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          regsNum[dst] =
            regsNum[regBase + ((instr >>> 16) & 0xff)]! & regsNum[regBase + (instr >>> 24)]!;
          regsTag[dst] = TAG_INT;
          pc += 1;
          break;
        }

        case OP_IOR: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          regsNum[dst] =
            regsNum[regBase + ((instr >>> 16) & 0xff)]! | regsNum[regBase + (instr >>> 24)]!;
          regsTag[dst] = TAG_INT;
          pc += 1;
          break;
        }

        case OP_IXOR: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          regsNum[dst] =
            regsNum[regBase + ((instr >>> 16) & 0xff)]! ^ regsNum[regBase + (instr >>> 24)]!;
          regsTag[dst] = TAG_INT;
          pc += 1;
          break;
        }

        case OP_ISHL: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          regsNum[dst] =
            regsNum[regBase + ((instr >>> 16) & 0xff)]! <<
            (regsNum[regBase + (instr >>> 24)]! & 31);
          regsTag[dst] = TAG_INT;
          pc += 1;
          break;
        }

        case OP_ISHR: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          regsNum[dst] =
            regsNum[regBase + ((instr >>> 16) & 0xff)]! >>
            (regsNum[regBase + (instr >>> 24)]! & 31);
          regsTag[dst] = TAG_INT;
          pc += 1;
          break;
        }

        case OP_IUSHR: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          regsNum[dst] =
            (regsNum[regBase + ((instr >>> 16) & 0xff)]! >>>
              (regsNum[regBase + (instr >>> 24)]! & 31)) |
            0;
          regsTag[dst] = TAG_INT;
          pc += 1;
          break;
        }

        // --- 64-bit long arithmetic ---
        case OP_LADD: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          regsLong[dst] =
            regsLong[regBase + ((instr >>> 16) & 0xff)]! + regsLong[regBase + (instr >>> 24)]!;
          regsTag[dst] = TAG_LONG;
          pc += 1;
          break;
        }

        case OP_LSUB: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          regsLong[dst] =
            regsLong[regBase + ((instr >>> 16) & 0xff)]! - regsLong[regBase + (instr >>> 24)]!;
          regsTag[dst] = TAG_LONG;
          pc += 1;
          break;
        }

        case OP_LMUL: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          regsLong[dst] =
            regsLong[regBase + ((instr >>> 16) & 0xff)]! * regsLong[regBase + (instr >>> 24)]!;
          regsTag[dst] = TAG_LONG;
          pc += 1;
          break;
        }

        case OP_LDIV: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const lhs = regsLong[regBase + ((instr >>> 16) & 0xff)]!;
          const rhs = regsLong[regBase + (instr >>> 24)]!;
          if (rhs === 0n) {
            return failTrap(VmTrapKind.ArithmeticException, "/ by zero");
          }
          regsLong[dst] = lhs === INT64_MIN && rhs === -1n ? INT64_MIN : lhs / rhs;
          regsTag[dst] = TAG_LONG;
          pc += 1;
          break;
        }

        case OP_LREM: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const lhs = regsLong[regBase + ((instr >>> 16) & 0xff)]!;
          const rhs = regsLong[regBase + (instr >>> 24)]!;
          if (rhs === 0n) {
            return failTrap(VmTrapKind.ArithmeticException, "/ by zero");
          }
          regsLong[dst] = lhs === INT64_MIN && rhs === -1n ? 0n : lhs % rhs;
          regsTag[dst] = TAG_LONG;
          pc += 1;
          break;
        }

        case OP_LNEG: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          regsLong[dst] = -regsLong[regBase + ((instr >>> 16) & 0xff)]!;
          regsTag[dst] = TAG_LONG;
          pc += 1;
          break;
        }

        case OP_I2L: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          regsLong[dst] = BigInt(regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0);
          regsTag[dst] = TAG_LONG;
          pc += 1;
          break;
        }

        case OP_L2I: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          regsNum[dst] = Number(BigInt.asIntN(32, regsLong[regBase + ((instr >>> 16) & 0xff)]!));
          regsTag[dst] = TAG_INT;
          pc += 1;
          break;
        }

        case OP_LAND: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          regsLong[dst] =
            regsLong[regBase + ((instr >>> 16) & 0xff)]! & regsLong[regBase + (instr >>> 24)]!;
          regsTag[dst] = TAG_LONG;
          pc += 1;
          break;
        }

        case OP_LOR: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          regsLong[dst] =
            regsLong[regBase + ((instr >>> 16) & 0xff)]! | regsLong[regBase + (instr >>> 24)]!;
          regsTag[dst] = TAG_LONG;
          pc += 1;
          break;
        }

        case OP_LXOR: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          regsLong[dst] =
            regsLong[regBase + ((instr >>> 16) & 0xff)]! ^ regsLong[regBase + (instr >>> 24)]!;
          regsTag[dst] = TAG_LONG;
          pc += 1;
          break;
        }

        case OP_LSHL: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const lhs = regsLong[regBase + ((instr >>> 16) & 0xff)]!;
          const shift = BigInt(regsNum[regBase + (instr >>> 24)]! & 63);
          regsLong[dst] = BigInt.asIntN(64, lhs << shift);
          regsTag[dst] = TAG_LONG;
          pc += 1;
          break;
        }

        case OP_LSHR: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const lhs = regsLong[regBase + ((instr >>> 16) & 0xff)]!;
          const shift = BigInt(regsNum[regBase + (instr >>> 24)]! & 63);
          regsLong[dst] = lhs >> shift;
          regsTag[dst] = TAG_LONG;
          pc += 1;
          break;
        }

        case OP_LUSHR: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const lhs = regsLong[regBase + ((instr >>> 16) & 0xff)]!;
          const shift = BigInt(regsNum[regBase + (instr >>> 24)]! & 63);
          regsLong[dst] = BigInt.asIntN(64, BigInt.asUintN(64, lhs) >> shift);
          regsTag[dst] = TAG_LONG;
          pc += 1;
          break;
        }

        // --- 64-bit double arithmetic ---
        case OP_DADD: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          regsNum[dst] =
            regsNum[regBase + ((instr >>> 16) & 0xff)]! + regsNum[regBase + (instr >>> 24)]!;
          regsTag[dst] = TAG_DOUBLE;
          pc += 1;
          break;
        }

        case OP_DSUB: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          regsNum[dst] =
            regsNum[regBase + ((instr >>> 16) & 0xff)]! - regsNum[regBase + (instr >>> 24)]!;
          regsTag[dst] = TAG_DOUBLE;
          pc += 1;
          break;
        }

        case OP_DMUL: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          regsNum[dst] =
            regsNum[regBase + ((instr >>> 16) & 0xff)]! * regsNum[regBase + (instr >>> 24)]!;
          regsTag[dst] = TAG_DOUBLE;
          pc += 1;
          break;
        }

        case OP_DDIV: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          regsNum[dst] =
            regsNum[regBase + ((instr >>> 16) & 0xff)]! / regsNum[regBase + (instr >>> 24)]!;
          regsTag[dst] = TAG_DOUBLE;
          pc += 1;
          break;
        }

        case OP_DNEG: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          regsNum[dst] = -regsNum[regBase + ((instr >>> 16) & 0xff)]!;
          regsTag[dst] = TAG_DOUBLE;
          pc += 1;
          break;
        }

        case OP_I2D: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          regsNum[dst] = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          regsTag[dst] = TAG_DOUBLE;
          pc += 1;
          break;
        }

        case OP_D2I: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const v = regsNum[regBase + ((instr >>> 16) & 0xff)]!;
          let out: number;
          if (Number.isNaN(v)) {
            out = 0;
          } else if (v <= INT32_MIN) {
            out = INT32_MIN;
          } else if (v >= INT32_MAX) {
            out = INT32_MAX;
          } else {
            out = Math.trunc(v) | 0;
          }
          regsNum[dst] = out;
          regsTag[dst] = TAG_INT;
          pc += 1;
          break;
        }

        case OP_DREM: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          regsNum[dst] =
            regsNum[regBase + ((instr >>> 16) & 0xff)]! % regsNum[regBase + (instr >>> 24)]!;
          regsTag[dst] = TAG_DOUBLE;
          pc += 1;
          break;
        }

        case OP_L2D: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          regsNum[dst] = Number(regsLong[regBase + ((instr >>> 16) & 0xff)]!);
          regsTag[dst] = TAG_DOUBLE;
          pc += 1;
          break;
        }

        case OP_D2L: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const v = regsNum[regBase + ((instr >>> 16) & 0xff)]!;
          let out: bigint;
          if (Number.isNaN(v)) {
            out = 0n;
          } else if (v <= INT64_MIN_FLOAT) {
            out = INT64_MIN;
          } else if (v >= INT64_MAX_FLOAT) {
            out = INT64_MAX;
          } else {
            out = BigInt(Math.trunc(v));
          }
          regsLong[dst] = out;
          regsTag[dst] = TAG_LONG;
          pc += 1;
          break;
        }

        // --- Fused comparisons & jumps ---
        case OP_JMP:
          pc = (pc + (instr >> 8)) | 0;
          break;

        case OP_JMP_IF_ZERO:
          pc =
            (regsNum[regBase + ((instr >>> 8) & 0xff)]! | 0) === 0
              ? (pc + (instr >> 16)) | 0
              : pc + 1;
          break;

        case OP_JMP_IF_NZ:
          pc =
            (regsNum[regBase + ((instr >>> 8) & 0xff)]! | 0) !== 0
              ? (pc + (instr >> 16)) | 0
              : pc + 1;
          break;

        case OP_JMP_ILT:
          pc =
            (regsNum[regBase + ((instr >>> 8) & 0xff)]! | 0) <
            (regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0)
              ? (pc + (instr >> 24)) | 0
              : pc + 1;
          break;

        case OP_JMP_ILE:
          pc =
            (regsNum[regBase + ((instr >>> 8) & 0xff)]! | 0) <=
            (regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0)
              ? (pc + (instr >> 24)) | 0
              : pc + 1;
          break;

        case OP_JMP_IEQ:
          pc =
            (regsNum[regBase + ((instr >>> 8) & 0xff)]! | 0) ===
            (regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0)
              ? (pc + (instr >> 24)) | 0
              : pc + 1;
          break;

        case OP_JMP_INE:
          pc =
            (regsNum[regBase + ((instr >>> 8) & 0xff)]! | 0) !==
            (regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0)
              ? (pc + (instr >> 24)) | 0
              : pc + 1;
          break;

        case OP_JMP_REF_EQ:
          pc =
            regsNum[regBase + ((instr >>> 8) & 0xff)] ===
            regsNum[regBase + ((instr >>> 16) & 0xff)]
              ? (pc + (instr >> 24)) | 0
              : pc + 1;
          break;

        case OP_JMP_REF_NE:
          pc =
            regsNum[regBase + ((instr >>> 8) & 0xff)] !==
            regsNum[regBase + ((instr >>> 16) & 0xff)]
              ? (pc + (instr >> 24)) | 0
              : pc + 1;
          break;

        case OP_JMP_DLT:
          pc =
            regsNum[regBase + ((instr >>> 8) & 0xff)]! <
            regsNum[regBase + ((instr >>> 16) & 0xff)]!
              ? (pc + (instr >> 24)) | 0
              : pc + 1;
          break;

        case OP_JMP_DLE:
          pc =
            regsNum[regBase + ((instr >>> 8) & 0xff)]! <=
            regsNum[regBase + ((instr >>> 16) & 0xff)]!
              ? (pc + (instr >> 24)) | 0
              : pc + 1;
          break;

        case OP_LCMP: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const lhs = regsLong[regBase + ((instr >>> 16) & 0xff)]!;
          const rhs = regsLong[regBase + (instr >>> 24)]!;
          regsNum[dst] = lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
          regsTag[dst] = TAG_INT;
          pc += 1;
          break;
        }

        case OP_DCMP: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const lhs = regsNum[regBase + ((instr >>> 16) & 0xff)]!;
          const rhs = regsNum[regBase + (instr >>> 24)]!;
          regsNum[dst] =
            Number.isNaN(lhs) || Number.isNaN(rhs) ? 2 : lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
          regsTag[dst] = TAG_INT;
          pc += 1;
          break;
        }

        // --- Heap objects & arrays ---
        case OP_NEW_OBJ: {
          if (heap.shouldCollect()) {
            this.funcId = funcId;
            this.pc = pc;
            this.regBase = regBase;
            this.callDepth = callDepth;
            this.collectGarbage();
          }
          const layout = classLayouts[instr >>> 16]!;
          let obj = heap.allocObject(layout);
          if (obj === null) {
            this.funcId = funcId;
            this.pc = pc;
            this.regBase = regBase;
            this.callDepth = callDepth;
            this.collectGarbage();
            obj = heap.allocObject(layout);
            if (obj === null) {
              return failTrap(VmTrapKind.OutOfMemoryError, OUT_OF_MEMORY_MESSAGE);
            }
          }
          const dst = regBase + ((instr >>> 8) & 0xff);
          regsNum[dst] = obj.objId;
          regsTag[dst] = TAG_REF;
          if (this.hostCallsLeft === 1) stepBudget = steps;
          pc += 1;
          break;
        }

        case OP_GET_FIELD: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const objId = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          const fieldIdx = instr >>> 24;
          const rec = heap.get(objId);
          if (rec === null || rec.kind !== REC_OBJECT) {
            return failTrap(VmTrapKind.NullPointerException, "Cannot read field on null reference");
          }
          if (fieldIdx >= rec.fieldsTag.length) {
            return failTrap(
              VmTrapKind.InvalidFieldAccess,
              `Field index ${fieldIdx} out of bounds for class #${rec.classId} (${rec.fieldsTag.length} fields)`,
            );
          }
          const tag = rec.fieldsTag[fieldIdx]!;
          regsTag[dst] = tag;
          if (tag === TAG_LONG) {
            regsLong[dst] = rec.fieldsLong![fieldIdx]!;
          } else {
            regsNum[dst] = rec.fieldsNum[fieldIdx]!;
          }
          pc += 1;
          break;
        }

        case OP_SET_FIELD: {
          const objId = regsNum[regBase + ((instr >>> 8) & 0xff)]! | 0;
          const fieldIdx = (instr >>> 16) & 0xff;
          const src = regBase + (instr >>> 24);
          const rec = heap.get(objId);
          if (rec === null || rec.kind !== REC_OBJECT) {
            return failTrap(
              VmTrapKind.NullPointerException,
              "Cannot assign field on null reference",
            );
          }
          if (fieldIdx >= rec.fieldsTag.length) {
            return failTrap(
              VmTrapKind.InvalidFieldAccess,
              `Field index ${fieldIdx} out of bounds for class #${rec.classId} (${rec.fieldsTag.length} fields)`,
            );
          }
          const fieldTag = rec.fieldsTag[fieldIdx]!;
          if (fieldTag === TAG_LONG) {
            rec.fieldsLong![fieldIdx] = regsLong[src]!;
          } else {
            rec.fieldsNum[fieldIdx] = regsNum[src]!;
          }
          pc += 1;
          break;
        }

        case OP_NEW_INT_ARRAY: {
          const len = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          if (len < 0) {
            return failTrap(
              VmTrapKind.NegativeArraySizeException,
              `Negative array length ${len}`,
              { javaMessage: String(len) },
            );
          }
          if (heap.shouldCollect()) {
            this.funcId = funcId;
            this.pc = pc;
            this.regBase = regBase;
            this.callDepth = callDepth;
            this.collectGarbage();
          }
          let arr = heap.allocIntArray(len, instr >>> 24);
          if (arr === null) {
            this.funcId = funcId;
            this.pc = pc;
            this.regBase = regBase;
            this.callDepth = callDepth;
            this.collectGarbage();
            arr = heap.allocIntArray(len, instr >>> 24);
            if (arr === null) {
              return failTrap(VmTrapKind.OutOfMemoryError, OUT_OF_MEMORY_MESSAGE);
            }
          }
          const dst = regBase + ((instr >>> 8) & 0xff);
          regsNum[dst] = arr.objId;
          regsTag[dst] = TAG_REF;
          if (this.hostCallsLeft === 1) stepBudget = steps;
          pc += 1;
          break;
        }

        case OP_NEW_DOUBLE_ARRAY: {
          const len = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          if (len < 0) {
            return failTrap(
              VmTrapKind.NegativeArraySizeException,
              `Negative array length ${len}`,
              { javaMessage: String(len) },
            );
          }
          if (heap.shouldCollect()) {
            this.funcId = funcId;
            this.pc = pc;
            this.regBase = regBase;
            this.callDepth = callDepth;
            this.collectGarbage();
          }
          let arr = heap.allocDoubleArray(len);
          if (arr === null) {
            this.funcId = funcId;
            this.pc = pc;
            this.regBase = regBase;
            this.callDepth = callDepth;
            this.collectGarbage();
            arr = heap.allocDoubleArray(len);
            if (arr === null) {
              return failTrap(VmTrapKind.OutOfMemoryError, OUT_OF_MEMORY_MESSAGE);
            }
          }
          const dst = regBase + ((instr >>> 8) & 0xff);
          regsNum[dst] = arr.objId;
          regsTag[dst] = TAG_REF;
          if (this.hostCallsLeft === 1) stepBudget = steps;
          pc += 1;
          break;
        }

        case OP_NEW_REF_ARRAY: {
          const len = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          if (len < 0) {
            return failTrap(
              VmTrapKind.NegativeArraySizeException,
              `Negative array length ${len}`,
              { javaMessage: String(len) },
            );
          }
          if (heap.shouldCollect()) {
            this.funcId = funcId;
            this.pc = pc;
            this.regBase = regBase;
            this.callDepth = callDepth;
            this.collectGarbage();
          }
          let arr = heap.allocRefArray(len, instr >>> 24);
          if (arr === null) {
            this.funcId = funcId;
            this.pc = pc;
            this.regBase = regBase;
            this.callDepth = callDepth;
            this.collectGarbage();
            arr = heap.allocRefArray(len, instr >>> 24);
            if (arr === null) {
              return failTrap(VmTrapKind.OutOfMemoryError, OUT_OF_MEMORY_MESSAGE);
            }
          }
          const dst = regBase + ((instr >>> 8) & 0xff);
          regsNum[dst] = arr.objId;
          regsTag[dst] = TAG_REF;
          if (this.hostCallsLeft === 1) stepBudget = steps;
          pc += 1;
          break;
        }

        case OP_ARRAY_LEN: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const objId = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          const rec = heap.get(objId);
          if (rec === null || rec.kind === REC_OBJECT) {
            return failTrap(
              VmTrapKind.NullPointerException,
              "Cannot read array length on null reference",
            );
          }
          regsNum[dst] = rec.data.length;
          regsTag[dst] = TAG_INT;
          pc += 1;
          break;
        }

        case OP_IALOAD: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const objId = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          const idx = regsNum[regBase + (instr >>> 24)]! | 0;
          const rec = heap.get(objId);
          if (rec === null || rec.kind !== REC_INT_ARRAY) {
            return failTrap(VmTrapKind.NullPointerException, "Cannot load from null int[]");
          }
          if (idx < 0 || idx >= rec.data.length) {
            return failTrap(
              VmTrapKind.ArrayIndexOutOfBoundsException,
              `Index ${idx} out of bounds for length ${rec.data.length}`,
            );
          }
          regsNum[dst] = rec.data[idx]!;
          regsTag[dst] = TAG_INT;
          pc += 1;
          break;
        }

        case OP_IASTORE: {
          const objId = regsNum[regBase + ((instr >>> 8) & 0xff)]! | 0;
          const idx = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          const val = regsNum[regBase + (instr >>> 24)]! | 0;
          const rec = heap.get(objId);
          if (rec === null || rec.kind !== REC_INT_ARRAY) {
            return failTrap(VmTrapKind.NullPointerException, "Cannot store to null int[]");
          }
          if (idx < 0 || idx >= rec.data.length) {
            return failTrap(
              VmTrapKind.ArrayIndexOutOfBoundsException,
              `Index ${idx} out of bounds for length ${rec.data.length}`,
            );
          }
          rec.data[idx] = val;
          pc += 1;
          break;
        }

        case OP_DALOAD: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const objId = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          const idx = regsNum[regBase + (instr >>> 24)]! | 0;
          const rec = heap.get(objId);
          if (rec === null || rec.kind !== REC_DOUBLE_ARRAY) {
            return failTrap(VmTrapKind.NullPointerException, "Cannot load from null double[]");
          }
          if (idx < 0 || idx >= rec.data.length) {
            return failTrap(
              VmTrapKind.ArrayIndexOutOfBoundsException,
              `Index ${idx} out of bounds for length ${rec.data.length}`,
            );
          }
          regsNum[dst] = rec.data[idx]!;
          regsTag[dst] = TAG_DOUBLE;
          pc += 1;
          break;
        }

        case OP_DASTORE: {
          const objId = regsNum[regBase + ((instr >>> 8) & 0xff)]! | 0;
          const idx = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          const val = regsNum[regBase + (instr >>> 24)]!;
          const rec = heap.get(objId);
          if (rec === null || rec.kind !== REC_DOUBLE_ARRAY) {
            return failTrap(VmTrapKind.NullPointerException, "Cannot store to null double[]");
          }
          if (idx < 0 || idx >= rec.data.length) {
            return failTrap(
              VmTrapKind.ArrayIndexOutOfBoundsException,
              `Index ${idx} out of bounds for length ${rec.data.length}`,
            );
          }
          rec.data[idx] = val;
          pc += 1;
          break;
        }

        case OP_AALOAD: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const objId = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          const idx = regsNum[regBase + (instr >>> 24)]! | 0;
          const rec = heap.get(objId);
          if (rec === null || rec.kind !== REC_REF_ARRAY) {
            return failTrap(VmTrapKind.NullPointerException, "Cannot load from null Object[]");
          }
          if (idx < 0 || idx >= rec.data.length) {
            return failTrap(
              VmTrapKind.ArrayIndexOutOfBoundsException,
              `Index ${idx} out of bounds for length ${rec.data.length}`,
            );
          }
          regsNum[dst] = rec.data[idx]!;
          regsTag[dst] = TAG_REF;
          pc += 1;
          break;
        }

        case OP_AASTORE: {
          const objId = regsNum[regBase + ((instr >>> 8) & 0xff)]! | 0;
          const idx = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          const val = regsNum[regBase + (instr >>> 24)]! | 0;
          const rec = heap.get(objId);
          if (rec === null || rec.kind !== REC_REF_ARRAY) {
            return failTrap(VmTrapKind.NullPointerException, "Cannot store to null Object[]");
          }
          if (idx < 0 || idx >= rec.data.length) {
            return failTrap(
              VmTrapKind.ArrayIndexOutOfBoundsException,
              `Index ${idx} out of bounds for length ${rec.data.length}`,
            );
          }
          rec.data[idx] = val;
          pc += 1;
          break;
        }

        case OP_GET_CLASS_ID: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const objId = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          const rec = heap.get(objId);
          if (rec === null || rec.kind !== REC_OBJECT) {
            return failTrap(VmTrapKind.NullPointerException, "Cannot invoke method on null reference");
          }
          regsNum[dst] = rec.classId;
          regsTag[dst] = TAG_INT;
          pc += 1;
          break;
        }

        case OP_NEW_LONG_ARRAY: {
          const len = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          if (len < 0) {
            return failTrap(
              VmTrapKind.NegativeArraySizeException,
              `Negative array length ${len}`,
              { javaMessage: String(len) },
            );
          }
          if (heap.shouldCollect()) {
            this.funcId = funcId;
            this.pc = pc;
            this.regBase = regBase;
            this.callDepth = callDepth;
            this.collectGarbage();
          }
          let arr = heap.allocLongArray(len);
          if (arr === null) {
            this.funcId = funcId;
            this.pc = pc;
            this.regBase = regBase;
            this.callDepth = callDepth;
            this.collectGarbage();
            arr = heap.allocLongArray(len);
            if (arr === null) {
              return failTrap(VmTrapKind.OutOfMemoryError, OUT_OF_MEMORY_MESSAGE);
            }
          }
          const dst = regBase + ((instr >>> 8) & 0xff);
          regsNum[dst] = arr.objId;
          regsTag[dst] = TAG_REF;
          if (this.hostCallsLeft === 1) stepBudget = steps;
          pc += 1;
          break;
        }

        case OP_LALOAD: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const objId = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          const idx = regsNum[regBase + (instr >>> 24)]! | 0;
          const rec = heap.get(objId);
          if (rec === null || rec.kind !== REC_LONG_ARRAY) {
            return failTrap(VmTrapKind.NullPointerException, "Cannot load from null long[]");
          }
          if (idx < 0 || idx >= rec.data.length) {
            return failTrap(
              VmTrapKind.ArrayIndexOutOfBoundsException,
              `Index ${idx} out of bounds for length ${rec.data.length}`,
            );
          }
          regsLong[dst] = rec.data[idx]!;
          regsTag[dst] = TAG_LONG;
          pc += 1;
          break;
        }

        case OP_LASTORE: {
          const objId = regsNum[regBase + ((instr >>> 8) & 0xff)]! | 0;
          const idx = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          const val = regsLong[regBase + (instr >>> 24)]!;
          const rec = heap.get(objId);
          if (rec === null || rec.kind !== REC_LONG_ARRAY) {
            return failTrap(VmTrapKind.NullPointerException, "Cannot store to null long[]");
          }
          if (idx < 0 || idx >= rec.data.length) {
            return failTrap(
              VmTrapKind.ArrayIndexOutOfBoundsException,
              `Index ${idx} out of bounds for length ${rec.data.length}`,
            );
          }
          rec.data[idx] = val;
          pc += 1;
          break;
        }

        case OP_GET_HEAP_TAG: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const objId = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          const tag = heapTagOf(heap.get(objId));
          regsNum[dst] = tag;
          regsTag[dst] = TAG_INT;
          pc += 1;
          break;
        }

        // --- Functions & Host calls ---
        case OP_CALL: {
          const argBase = (instr >>> 8) & 0xff;
          const targetFnId = instr >>> 16;
          const nextDepth = callDepth + 1;
          const callee = functions[targetFnId]!;
          const calleeRegBase = regBase + argBase;

          if (nextDepth >= maxCallDepth || calleeRegBase + callee.maxRegs > regCap) {
            return failTrap(VmTrapKind.StackOverflowError, "Call stack overflow", { javaMessage: null });
          }

          frameFuncId[callDepth] = funcId;
          frameReturnPc[callDepth] = pc + 1;
          frameRegBase[callDepth] = regBase;

          callDepth = nextDepth;
          funcId = targetFnId;
          fn = callee;
          code = callee.code;
          regBase = calleeRegBase;
          pc = 0;

          if (callee.maxRegs > callee.paramCount) {
            regsTag.fill(TAG_UNINIT, regBase + callee.paramCount, regBase + callee.maxRegs);
          }
          break;
        }

        case OP_RET: {
          const srcLocal = (instr >>> 8) & 0xff;
          const srcAbs = regBase + srcLocal;
          const retTag = regsTag[srcAbs]!;
          const retNum = regsNum[srcAbs]!;
          const retLong = regsLong[srcAbs]!;

          if (callDepth === 0) {
            syncState();
            this.halted = true;
            const snapshot: VmValueSnapshot = {
              tag: retTag as ValueTagValue,
              num: retNum,
              long: retLong,
            };
            this.lastReturnValue = snapshot;
            return {
              yield: VmYield.Halted,
              stepsExecuted: steps,
              totalSteps: this.totalSteps,
              returnValue: snapshot,
            };
          }

          // Place return value in callee r[0] === caller r[argBase].
          regsTag[regBase] = retTag;
          if (retTag === TAG_LONG) {
            regsLong[regBase] = retLong;
          } else {
            regsNum[regBase] = retNum;
          }
          if (fn.maxRegs > 1) {
            regsTag.fill(TAG_UNINIT, regBase + 1, regBase + fn.maxRegs);
          }

          callDepth -= 1;
          funcId = frameFuncId[callDepth]!;
          pc = frameReturnPc[callDepth]!;
          regBase = frameRegBase[callDepth]!;
          fn = functions[funcId]!;
          code = fn.code;
          break;
        }

        case OP_RET_VOID: {
          if (callDepth === 0) {
            syncState();
            this.halted = true;
            return {
              yield: VmYield.Halted,
              stepsExecuted: steps,
              totalSteps: this.totalSteps,
            };
          }

          regsTag.fill(TAG_UNINIT, regBase, regBase + fn.maxRegs);
          callDepth -= 1;
          funcId = frameFuncId[callDepth]!;
          pc = frameReturnPc[callDepth]!;
          regBase = frameRegBase[callDepth]!;
          fn = functions[funcId]!;
          code = fn.code;
          break;
        }

        case OP_CALL_HOST: {
          const argBase = (instr >>> 8) & 0xff;
          const argc = (instr >>> 16) & 0xff;
          const hostIdx = instr >>> 24;
          this.funcId = funcId;
          this.pc = pc;
          this.regBase = regBase;
          this.callDepth = callDepth;
          const hostResult = this.invokeHost(argBase, argc, hostIdx, funcId, pc, 0);
          if (hostResult.kind === "trap") {
            this.totalSteps += steps;
            return {
              yield: VmYield.Trapped,
              stepsExecuted: steps,
              totalSteps: this.totalSteps,
              trap: hostResult.trap,
            };
          }
          if (hostResult.kind === "suspend_input") {
            steps -= 1;
            this.totalSteps += steps;
            return {
              yield: VmYield.WaitingForInput,
              stepsExecuted: steps,
              totalSteps: this.totalSteps,
              ...(hostResult.prompt !== undefined ? { inputPrompt: hostResult.prompt } : {}),
            };
          }
          if (this.hostCallsLeft > 0 && --this.hostCallsLeft === 0) stepBudget = steps;
          pc += 1;
          break;
        }

        case OP_HALT: {
          const srcAbs = regBase + ((instr >>> 8) & 0xff);
          syncState();
          this.halted = true;
          const snapshot: VmValueSnapshot = {
            tag: regsTag[srcAbs] as ValueTagValue,
            num: regsNum[srcAbs]!,
            long: regsLong[srcAbs]!,
          };
          this.lastReturnValue = snapshot;
          return {
            yield: VmYield.Halted,
            stepsExecuted: steps,
            totalSteps: this.totalSteps,
            returnValue: snapshot,
          };
        }

        case OP_THROW: {
          syncState();
          const trap = this.makeThrow(regsNum[regBase + ((instr >>> 8) & 0xff)]! | 0, funcId, pc);
          return { yield: VmYield.Trapped, stepsExecuted: steps, totalSteps: this.totalSteps, trap };
        }

        default:
          return failTrap(VmTrapKind.HostCallError, `Unknown opcode ${op}`);
      }
    }

    syncState();
    return {
      yield: VmYield.StepLimit,
      stepsExecuted: steps,
      totalSteps: this.totalSteps,
    };
  }

  // -------------------------------------------------------------------------
  // Debug-Loop (`stepForward`, `runDebug`, `stepBack`) with Delta Ringbuffer
  // -------------------------------------------------------------------------

  stepForward(): VmRunResult {
    return this.runDebug(1);
  }

  runDebug(stepBudget = 1_000_000): VmRunResult {
    this.assertNotReentrant();
    const wasHalted = this.halted;
    let result = this.runDebugLoop(stepBudget);
    let steps = result.stepsExecuted;
    while (!wasHalted && this.goesOnAfter(result, this.debugStepSeq)) {
      result = this.runDebugLoop(stepBudget - steps);
      steps += result.stepsExecuted;
    }
    return this.endOfRun(result, steps);
  }

  private runDebugLoop(stepBudget: number): VmRunResult {
    // Ensure GC in debug/time-travel mode never destructively recycles slots
    // still referenced by the delta ringbuffer.
    this.heap.setDebugTombstones(true);
    if (this.halted) {
      if (this.lastTrap !== null) {
        return {
          yield: VmYield.Trapped,
          stepsExecuted: 0,
          totalSteps: this.totalSteps,
          trap: this.lastTrap,
        };
      }
      return this.lastReturnValue !== null
        ? {
            yield: VmYield.Halted,
            stepsExecuted: 0,
            totalSteps: this.totalSteps,
            returnValue: this.lastReturnValue,
          }
        : {
            yield: VmYield.Halted,
            stepsExecuted: 0,
            totalSteps: this.totalSteps,
          };
    }

    const regsNum = this.regsNum;
    const regsLong = this.regsLong;
    const regsTag = this.regsTag;
    const constNum = this.constNum;
    const constLong = this.constLong;
    const constTag = this.constTag;
    const functions = this.functions;
    const classLayouts = this.classLayouts;
    const delta = this.deltaRing;
    const heap = this.heap;

    let steps = 0;

    const recordRegBeforeWrite = (step: number, absReg: number): void => {
      delta.recordReg(step, absReg, regsNum[absReg]!, regsLong[absReg]!, regsTag[absReg]!);
    };

    const failTrap = (kind: VmTrapKindValue, message: string, java?: Pick<VmTrap, "javaMessage">): VmRunResult => {
      const trap = this.makeTrap(kind, message, this.funcId, this.pc, java);
      return {
        yield: VmYield.Trapped,
        stepsExecuted: steps,
        totalSteps: this.totalSteps,
        trap,
      };
    };

    while (steps < stepBudget) {
      const fn = functions[this.funcId]!;
      const instr = fn.code[this.pc]!;
      const op = instr & 0xff;
      const regBase = this.regBase;

      this.debugStepSeq += 1;
      const stepSeq = this.debugStepSeq;
      delta.recordPcState(stepSeq, this.pc, this.funcId, this.regBase, this.callDepth);

      steps += 1;
      this.totalSteps += 1;

      switch (op) {
        case OP_NOP:
          this.pc += 1;
          break;

        case OP_MOV: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const src = regBase + ((instr >>> 16) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          const tag = regsTag[src]!;
          regsTag[dst] = tag;
          if (tag === TAG_LONG) {
            regsLong[dst] = regsLong[src]!;
          } else {
            regsNum[dst] = regsNum[src]!;
          }
          this.pc += 1;
          break;
        }

        case OP_LOAD_INT_IMM: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] = instr >> 16;
          regsTag[dst] = TAG_INT;
          this.pc += 1;
          break;
        }

        case OP_LOAD_CONST: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const bx = instr >>> 16;
          recordRegBeforeWrite(stepSeq, dst);
          const tag = constTag[bx]!;
          regsTag[dst] = tag;
          if (tag === TAG_LONG) {
            regsLong[dst] = constLong[bx]!;
          } else {
            regsNum[dst] = constNum[bx]!;
          }
          this.pc += 1;
          break;
        }

        case OP_LOAD_NULL: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] = NULL_OBJ_ID;
          regsTag[dst] = TAG_REF;
          this.pc += 1;
          break;
        }

        case OP_IADD: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] =
            (regsNum[regBase + ((instr >>> 16) & 0xff)]! + regsNum[regBase + (instr >>> 24)]!) | 0;
          regsTag[dst] = TAG_INT;
          this.pc += 1;
          break;
        }

        case OP_ISUB: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] =
            (regsNum[regBase + ((instr >>> 16) & 0xff)]! - regsNum[regBase + (instr >>> 24)]!) | 0;
          regsTag[dst] = TAG_INT;
          this.pc += 1;
          break;
        }

        case OP_IMUL: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] = Math.imul(
            regsNum[regBase + ((instr >>> 16) & 0xff)]!,
            regsNum[regBase + (instr >>> 24)]!,
          );
          regsTag[dst] = TAG_INT;
          this.pc += 1;
          break;
        }

        case OP_IDIV: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const lhs = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          const rhs = regsNum[regBase + (instr >>> 24)]! | 0;
          if (rhs === 0) {
            return failTrap(VmTrapKind.ArithmeticException, "/ by zero");
          }
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] = lhs === INT32_MIN && rhs === -1 ? INT32_MIN : (lhs / rhs) | 0;
          regsTag[dst] = TAG_INT;
          this.pc += 1;
          break;
        }

        case OP_IREM: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const lhs = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          const rhs = regsNum[regBase + (instr >>> 24)]! | 0;
          if (rhs === 0) {
            return failTrap(VmTrapKind.ArithmeticException, "/ by zero");
          }
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] = lhs === INT32_MIN && rhs === -1 ? 0 : (lhs % rhs) | 0;
          regsTag[dst] = TAG_INT;
          this.pc += 1;
          break;
        }

        case OP_INEG: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] = -regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          regsTag[dst] = TAG_INT;
          this.pc += 1;
          break;
        }

        case OP_IADD_IMM: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] = (regsNum[dst]! + (instr >> 16)) | 0;
          regsTag[dst] = TAG_INT;
          this.pc += 1;
          break;
        }

        case OP_IAND: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] =
            regsNum[regBase + ((instr >>> 16) & 0xff)]! & regsNum[regBase + (instr >>> 24)]!;
          regsTag[dst] = TAG_INT;
          this.pc += 1;
          break;
        }

        case OP_IOR: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] =
            regsNum[regBase + ((instr >>> 16) & 0xff)]! | regsNum[regBase + (instr >>> 24)]!;
          regsTag[dst] = TAG_INT;
          this.pc += 1;
          break;
        }

        case OP_IXOR: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] =
            regsNum[regBase + ((instr >>> 16) & 0xff)]! ^ regsNum[regBase + (instr >>> 24)]!;
          regsTag[dst] = TAG_INT;
          this.pc += 1;
          break;
        }

        case OP_ISHL: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] =
            regsNum[regBase + ((instr >>> 16) & 0xff)]! <<
            (regsNum[regBase + (instr >>> 24)]! & 31);
          regsTag[dst] = TAG_INT;
          this.pc += 1;
          break;
        }

        case OP_ISHR: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] =
            regsNum[regBase + ((instr >>> 16) & 0xff)]! >>
            (regsNum[regBase + (instr >>> 24)]! & 31);
          regsTag[dst] = TAG_INT;
          this.pc += 1;
          break;
        }

        case OP_IUSHR: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] =
            (regsNum[regBase + ((instr >>> 16) & 0xff)]! >>>
              (regsNum[regBase + (instr >>> 24)]! & 31)) |
            0;
          regsTag[dst] = TAG_INT;
          this.pc += 1;
          break;
        }

        case OP_LADD: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsLong[dst] =
            regsLong[regBase + ((instr >>> 16) & 0xff)]! + regsLong[regBase + (instr >>> 24)]!;
          regsTag[dst] = TAG_LONG;
          this.pc += 1;
          break;
        }

        case OP_LSUB: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsLong[dst] =
            regsLong[regBase + ((instr >>> 16) & 0xff)]! - regsLong[regBase + (instr >>> 24)]!;
          regsTag[dst] = TAG_LONG;
          this.pc += 1;
          break;
        }

        case OP_LMUL: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsLong[dst] =
            regsLong[regBase + ((instr >>> 16) & 0xff)]! * regsLong[regBase + (instr >>> 24)]!;
          regsTag[dst] = TAG_LONG;
          this.pc += 1;
          break;
        }

        case OP_LDIV: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const lhs = regsLong[regBase + ((instr >>> 16) & 0xff)]!;
          const rhs = regsLong[regBase + (instr >>> 24)]!;
          if (rhs === 0n) {
            return failTrap(VmTrapKind.ArithmeticException, "/ by zero");
          }
          recordRegBeforeWrite(stepSeq, dst);
          regsLong[dst] = lhs === INT64_MIN && rhs === -1n ? INT64_MIN : lhs / rhs;
          regsTag[dst] = TAG_LONG;
          this.pc += 1;
          break;
        }

        case OP_LREM: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const lhs = regsLong[regBase + ((instr >>> 16) & 0xff)]!;
          const rhs = regsLong[regBase + (instr >>> 24)]!;
          if (rhs === 0n) {
            return failTrap(VmTrapKind.ArithmeticException, "/ by zero");
          }
          recordRegBeforeWrite(stepSeq, dst);
          regsLong[dst] = lhs === INT64_MIN && rhs === -1n ? 0n : lhs % rhs;
          regsTag[dst] = TAG_LONG;
          this.pc += 1;
          break;
        }

        case OP_LNEG: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsLong[dst] = -regsLong[regBase + ((instr >>> 16) & 0xff)]!;
          regsTag[dst] = TAG_LONG;
          this.pc += 1;
          break;
        }

        case OP_I2L: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsLong[dst] = BigInt(regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0);
          regsTag[dst] = TAG_LONG;
          this.pc += 1;
          break;
        }

        case OP_L2I: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] = Number(BigInt.asIntN(32, regsLong[regBase + ((instr >>> 16) & 0xff)]!));
          regsTag[dst] = TAG_INT;
          this.pc += 1;
          break;
        }

        case OP_LAND: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsLong[dst] =
            regsLong[regBase + ((instr >>> 16) & 0xff)]! & regsLong[regBase + (instr >>> 24)]!;
          regsTag[dst] = TAG_LONG;
          this.pc += 1;
          break;
        }

        case OP_LOR: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsLong[dst] =
            regsLong[regBase + ((instr >>> 16) & 0xff)]! | regsLong[regBase + (instr >>> 24)]!;
          regsTag[dst] = TAG_LONG;
          this.pc += 1;
          break;
        }

        case OP_LXOR: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsLong[dst] =
            regsLong[regBase + ((instr >>> 16) & 0xff)]! ^ regsLong[regBase + (instr >>> 24)]!;
          regsTag[dst] = TAG_LONG;
          this.pc += 1;
          break;
        }

        case OP_LSHL: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          const lhs = regsLong[regBase + ((instr >>> 16) & 0xff)]!;
          const shift = BigInt(regsNum[regBase + (instr >>> 24)]! & 63);
          regsLong[dst] = BigInt.asIntN(64, lhs << shift);
          regsTag[dst] = TAG_LONG;
          this.pc += 1;
          break;
        }

        case OP_LSHR: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          const lhs = regsLong[regBase + ((instr >>> 16) & 0xff)]!;
          const shift = BigInt(regsNum[regBase + (instr >>> 24)]! & 63);
          regsLong[dst] = lhs >> shift;
          regsTag[dst] = TAG_LONG;
          this.pc += 1;
          break;
        }

        case OP_LUSHR: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          const lhs = regsLong[regBase + ((instr >>> 16) & 0xff)]!;
          const shift = BigInt(regsNum[regBase + (instr >>> 24)]! & 63);
          regsLong[dst] = BigInt.asIntN(64, BigInt.asUintN(64, lhs) >> shift);
          regsTag[dst] = TAG_LONG;
          this.pc += 1;
          break;
        }

        case OP_DADD: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] =
            regsNum[regBase + ((instr >>> 16) & 0xff)]! + regsNum[regBase + (instr >>> 24)]!;
          regsTag[dst] = TAG_DOUBLE;
          this.pc += 1;
          break;
        }

        case OP_DSUB: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] =
            regsNum[regBase + ((instr >>> 16) & 0xff)]! - regsNum[regBase + (instr >>> 24)]!;
          regsTag[dst] = TAG_DOUBLE;
          this.pc += 1;
          break;
        }

        case OP_DMUL: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] =
            regsNum[regBase + ((instr >>> 16) & 0xff)]! * regsNum[regBase + (instr >>> 24)]!;
          regsTag[dst] = TAG_DOUBLE;
          this.pc += 1;
          break;
        }

        case OP_DDIV: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] =
            regsNum[regBase + ((instr >>> 16) & 0xff)]! / regsNum[regBase + (instr >>> 24)]!;
          regsTag[dst] = TAG_DOUBLE;
          this.pc += 1;
          break;
        }

        case OP_DNEG: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] = -regsNum[regBase + ((instr >>> 16) & 0xff)]!;
          regsTag[dst] = TAG_DOUBLE;
          this.pc += 1;
          break;
        }

        case OP_I2D: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          regsTag[dst] = TAG_DOUBLE;
          this.pc += 1;
          break;
        }

        case OP_D2I: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          const v = regsNum[regBase + ((instr >>> 16) & 0xff)]!;
          regsNum[dst] = Number.isNaN(v)
            ? 0
            : v <= INT32_MIN
              ? INT32_MIN
              : v >= INT32_MAX
                ? INT32_MAX
                : Math.trunc(v) | 0;
          regsTag[dst] = TAG_INT;
          this.pc += 1;
          break;
        }

        case OP_DREM: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] =
            regsNum[regBase + ((instr >>> 16) & 0xff)]! % regsNum[regBase + (instr >>> 24)]!;
          regsTag[dst] = TAG_DOUBLE;
          this.pc += 1;
          break;
        }

        case OP_L2D: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] = Number(regsLong[regBase + ((instr >>> 16) & 0xff)]!);
          regsTag[dst] = TAG_DOUBLE;
          this.pc += 1;
          break;
        }

        case OP_D2L: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          const v = regsNum[regBase + ((instr >>> 16) & 0xff)]!;
          regsLong[dst] = Number.isNaN(v)
            ? 0n
            : v <= INT64_MIN_FLOAT
              ? INT64_MIN
              : v >= INT64_MAX_FLOAT
                ? INT64_MAX
                : BigInt(Math.trunc(v));
          regsTag[dst] = TAG_LONG;
          this.pc += 1;
          break;
        }

        case OP_JMP:
          this.pc = (this.pc + (instr >> 8)) | 0;
          break;

        case OP_JMP_IF_ZERO:
          this.pc =
            (regsNum[regBase + ((instr >>> 8) & 0xff)]! | 0) === 0
              ? (this.pc + (instr >> 16)) | 0
              : this.pc + 1;
          break;

        case OP_JMP_IF_NZ:
          this.pc =
            (regsNum[regBase + ((instr >>> 8) & 0xff)]! | 0) !== 0
              ? (this.pc + (instr >> 16)) | 0
              : this.pc + 1;
          break;

        case OP_JMP_ILT:
          this.pc =
            (regsNum[regBase + ((instr >>> 8) & 0xff)]! | 0) <
            (regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0)
              ? (this.pc + (instr >> 24)) | 0
              : this.pc + 1;
          break;

        case OP_JMP_ILE:
          this.pc =
            (regsNum[regBase + ((instr >>> 8) & 0xff)]! | 0) <=
            (regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0)
              ? (this.pc + (instr >> 24)) | 0
              : this.pc + 1;
          break;

        case OP_JMP_IEQ:
          this.pc =
            (regsNum[regBase + ((instr >>> 8) & 0xff)]! | 0) ===
            (regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0)
              ? (this.pc + (instr >> 24)) | 0
              : this.pc + 1;
          break;

        case OP_JMP_INE:
          this.pc =
            (regsNum[regBase + ((instr >>> 8) & 0xff)]! | 0) !==
            (regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0)
              ? (this.pc + (instr >> 24)) | 0
              : this.pc + 1;
          break;

        case OP_JMP_REF_EQ:
          this.pc =
            regsNum[regBase + ((instr >>> 8) & 0xff)] ===
            regsNum[regBase + ((instr >>> 16) & 0xff)]
              ? (this.pc + (instr >> 24)) | 0
              : this.pc + 1;
          break;

        case OP_JMP_REF_NE:
          this.pc =
            regsNum[regBase + ((instr >>> 8) & 0xff)] !==
            regsNum[regBase + ((instr >>> 16) & 0xff)]
              ? (this.pc + (instr >> 24)) | 0
              : this.pc + 1;
          break;

        case OP_JMP_DLT:
          this.pc =
            regsNum[regBase + ((instr >>> 8) & 0xff)]! <
            regsNum[regBase + ((instr >>> 16) & 0xff)]!
              ? (this.pc + (instr >> 24)) | 0
              : this.pc + 1;
          break;

        case OP_JMP_DLE:
          this.pc =
            regsNum[regBase + ((instr >>> 8) & 0xff)]! <=
            regsNum[regBase + ((instr >>> 16) & 0xff)]!
              ? (this.pc + (instr >> 24)) | 0
              : this.pc + 1;
          break;

        case OP_LCMP: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          const lhs = regsLong[regBase + ((instr >>> 16) & 0xff)]!;
          const rhs = regsLong[regBase + (instr >>> 24)]!;
          regsNum[dst] = lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
          regsTag[dst] = TAG_INT;
          this.pc += 1;
          break;
        }

        case OP_DCMP: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          const lhs = regsNum[regBase + ((instr >>> 16) & 0xff)]!;
          const rhs = regsNum[regBase + (instr >>> 24)]!;
          regsNum[dst] =
            Number.isNaN(lhs) || Number.isNaN(rhs) ? 2 : lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
          regsTag[dst] = TAG_INT;
          this.pc += 1;
          break;
        }

        case OP_NEW_OBJ: {
          if (heap.shouldCollect()) {
            this.collectGarbage();
          }
          const layout = classLayouts[instr >>> 16]!;
          let obj = heap.allocObject(layout);
          if (obj === null) {
            this.collectGarbage();
            obj = heap.allocObject(layout);
            if (obj === null) {
              return failTrap(VmTrapKind.OutOfMemoryError, OUT_OF_MEMORY_MESSAGE);
            }
          }
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] = obj.objId;
          regsTag[dst] = TAG_REF;
          this.pc += 1;
          break;
        }

        case OP_GET_FIELD: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const objId = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          const fieldIdx = instr >>> 24;
          const rec = heap.get(objId);
          if (rec === null || rec.kind !== REC_OBJECT) {
            return failTrap(VmTrapKind.NullPointerException, "Cannot read field on null reference");
          }
          if (fieldIdx >= rec.fieldsTag.length) {
            return failTrap(
              VmTrapKind.InvalidFieldAccess,
              `Field index ${fieldIdx} out of bounds for class #${rec.classId} (${rec.fieldsTag.length} fields)`,
            );
          }
          recordRegBeforeWrite(stepSeq, dst);
          const tag = rec.fieldsTag[fieldIdx]!;
          regsTag[dst] = tag;
          if (tag === TAG_LONG) {
            regsLong[dst] = rec.fieldsLong![fieldIdx]!;
          } else {
            regsNum[dst] = rec.fieldsNum[fieldIdx]!;
          }
          this.pc += 1;
          break;
        }

        case OP_SET_FIELD: {
          const objId = regsNum[regBase + ((instr >>> 8) & 0xff)]! | 0;
          const fieldIdx = (instr >>> 16) & 0xff;
          const src = regBase + (instr >>> 24);
          const rec = heap.get(objId);
          if (rec === null || rec.kind !== REC_OBJECT) {
            return failTrap(
              VmTrapKind.NullPointerException,
              "Cannot assign field on null reference",
            );
          }
          if (fieldIdx >= rec.fieldsTag.length) {
            return failTrap(
              VmTrapKind.InvalidFieldAccess,
              `Field index ${fieldIdx} out of bounds for class #${rec.classId} (${rec.fieldsTag.length} fields)`,
            );
          }
          const fieldTag = rec.fieldsTag[fieldIdx]!;
          delta.recordField(
            stepSeq,
            objId,
            fieldIdx,
            rec.fieldsNum[fieldIdx]!,
            rec.fieldsLong !== null ? rec.fieldsLong[fieldIdx]! : 0n,
            fieldTag,
          );
          if (fieldTag === TAG_LONG) {
            rec.fieldsLong![fieldIdx] = regsLong[src]!;
          } else {
            rec.fieldsNum[fieldIdx] = regsNum[src]!;
          }
          this.pc += 1;
          break;
        }

        case OP_NEW_INT_ARRAY: {
          const len = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          if (len < 0) {
            return failTrap(
              VmTrapKind.NegativeArraySizeException,
              `Negative array length ${len}`,
              { javaMessage: String(len) },
            );
          }
          if (heap.shouldCollect()) {
            this.collectGarbage();
          }
          let arr = heap.allocIntArray(len, instr >>> 24);
          if (arr === null) {
            this.collectGarbage();
            arr = heap.allocIntArray(len, instr >>> 24);
            if (arr === null) {
              return failTrap(VmTrapKind.OutOfMemoryError, OUT_OF_MEMORY_MESSAGE);
            }
          }
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] = arr.objId;
          regsTag[dst] = TAG_REF;
          this.pc += 1;
          break;
        }

        case OP_NEW_DOUBLE_ARRAY: {
          const len = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          if (len < 0) {
            return failTrap(
              VmTrapKind.NegativeArraySizeException,
              `Negative array length ${len}`,
              { javaMessage: String(len) },
            );
          }
          if (heap.shouldCollect()) {
            this.collectGarbage();
          }
          let arr = heap.allocDoubleArray(len);
          if (arr === null) {
            this.collectGarbage();
            arr = heap.allocDoubleArray(len);
            if (arr === null) {
              return failTrap(VmTrapKind.OutOfMemoryError, OUT_OF_MEMORY_MESSAGE);
            }
          }
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] = arr.objId;
          regsTag[dst] = TAG_REF;
          this.pc += 1;
          break;
        }

        case OP_NEW_REF_ARRAY: {
          const len = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          if (len < 0) {
            return failTrap(
              VmTrapKind.NegativeArraySizeException,
              `Negative array length ${len}`,
              { javaMessage: String(len) },
            );
          }
          if (heap.shouldCollect()) {
            this.collectGarbage();
          }
          let arr = heap.allocRefArray(len, instr >>> 24);
          if (arr === null) {
            this.collectGarbage();
            arr = heap.allocRefArray(len, instr >>> 24);
            if (arr === null) {
              return failTrap(VmTrapKind.OutOfMemoryError, OUT_OF_MEMORY_MESSAGE);
            }
          }
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] = arr.objId;
          regsTag[dst] = TAG_REF;
          this.pc += 1;
          break;
        }

        case OP_ARRAY_LEN: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const objId = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          const rec = heap.get(objId);
          if (rec === null || rec.kind === REC_OBJECT) {
            return failTrap(
              VmTrapKind.NullPointerException,
              "Cannot read array length on null reference",
            );
          }
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] = rec.data.length;
          regsTag[dst] = TAG_INT;
          this.pc += 1;
          break;
        }

        case OP_IALOAD: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const objId = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          const idx = regsNum[regBase + (instr >>> 24)]! | 0;
          const rec = heap.get(objId);
          if (rec === null || rec.kind !== REC_INT_ARRAY) {
            return failTrap(VmTrapKind.NullPointerException, "Cannot load from null int[]");
          }
          if (idx < 0 || idx >= rec.data.length) {
            return failTrap(
              VmTrapKind.ArrayIndexOutOfBoundsException,
              `Index ${idx} out of bounds for length ${rec.data.length}`,
            );
          }
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] = rec.data[idx]!;
          regsTag[dst] = TAG_INT;
          this.pc += 1;
          break;
        }

        case OP_IASTORE: {
          const objId = regsNum[regBase + ((instr >>> 8) & 0xff)]! | 0;
          const idx = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          const val = regsNum[regBase + (instr >>> 24)]! | 0;
          const rec = heap.get(objId);
          if (rec === null || rec.kind !== REC_INT_ARRAY) {
            return failTrap(VmTrapKind.NullPointerException, "Cannot store to null int[]");
          }
          if (idx < 0 || idx >= rec.data.length) {
            return failTrap(
              VmTrapKind.ArrayIndexOutOfBoundsException,
              `Index ${idx} out of bounds for length ${rec.data.length}`,
            );
          }
          delta.recordIntElem(stepSeq, objId, idx, rec.data[idx]!);
          rec.data[idx] = val;
          this.pc += 1;
          break;
        }

        case OP_DALOAD: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const objId = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          const idx = regsNum[regBase + (instr >>> 24)]! | 0;
          const rec = heap.get(objId);
          if (rec === null || rec.kind !== REC_DOUBLE_ARRAY) {
            return failTrap(VmTrapKind.NullPointerException, "Cannot load from null double[]");
          }
          if (idx < 0 || idx >= rec.data.length) {
            return failTrap(
              VmTrapKind.ArrayIndexOutOfBoundsException,
              `Index ${idx} out of bounds for length ${rec.data.length}`,
            );
          }
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] = rec.data[idx]!;
          regsTag[dst] = TAG_DOUBLE;
          this.pc += 1;
          break;
        }

        case OP_DASTORE: {
          const objId = regsNum[regBase + ((instr >>> 8) & 0xff)]! | 0;
          const idx = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          const val = regsNum[regBase + (instr >>> 24)]!;
          const rec = heap.get(objId);
          if (rec === null || rec.kind !== REC_DOUBLE_ARRAY) {
            return failTrap(VmTrapKind.NullPointerException, "Cannot store to null double[]");
          }
          if (idx < 0 || idx >= rec.data.length) {
            return failTrap(
              VmTrapKind.ArrayIndexOutOfBoundsException,
              `Index ${idx} out of bounds for length ${rec.data.length}`,
            );
          }
          delta.recordDoubleElem(stepSeq, objId, idx, rec.data[idx]!);
          rec.data[idx] = val;
          this.pc += 1;
          break;
        }

        case OP_AALOAD: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const objId = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          const idx = regsNum[regBase + (instr >>> 24)]! | 0;
          const rec = heap.get(objId);
          if (rec === null || rec.kind !== REC_REF_ARRAY) {
            return failTrap(VmTrapKind.NullPointerException, "Cannot load from null Object[]");
          }
          if (idx < 0 || idx >= rec.data.length) {
            return failTrap(
              VmTrapKind.ArrayIndexOutOfBoundsException,
              `Index ${idx} out of bounds for length ${rec.data.length}`,
            );
          }
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] = rec.data[idx]!;
          regsTag[dst] = TAG_REF;
          this.pc += 1;
          break;
        }

        case OP_AASTORE: {
          const objId = regsNum[regBase + ((instr >>> 8) & 0xff)]! | 0;
          const idx = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          const val = regsNum[regBase + (instr >>> 24)]! | 0;
          const rec = heap.get(objId);
          if (rec === null || rec.kind !== REC_REF_ARRAY) {
            return failTrap(VmTrapKind.NullPointerException, "Cannot store to null Object[]");
          }
          if (idx < 0 || idx >= rec.data.length) {
            return failTrap(
              VmTrapKind.ArrayIndexOutOfBoundsException,
              `Index ${idx} out of bounds for length ${rec.data.length}`,
            );
          }
          delta.recordRefElem(stepSeq, objId, idx, rec.data[idx]!);
          rec.data[idx] = val;
          this.pc += 1;
          break;
        }

        case OP_GET_CLASS_ID: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const objId = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          const rec = heap.get(objId);
          if (rec === null || rec.kind !== REC_OBJECT) {
            return failTrap(VmTrapKind.NullPointerException, "Cannot invoke method on null reference");
          }
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] = rec.classId;
          regsTag[dst] = TAG_INT;
          this.pc += 1;
          break;
        }

        case OP_NEW_LONG_ARRAY: {
          const len = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          if (len < 0) {
            return failTrap(
              VmTrapKind.NegativeArraySizeException,
              `Negative array length ${len}`,
              { javaMessage: String(len) },
            );
          }
          if (heap.shouldCollect()) {
            this.collectGarbage();
          }
          let arr = heap.allocLongArray(len);
          if (arr === null) {
            this.collectGarbage();
            arr = heap.allocLongArray(len);
            if (arr === null) {
              return failTrap(VmTrapKind.OutOfMemoryError, OUT_OF_MEMORY_MESSAGE);
            }
          }
          const dst = regBase + ((instr >>> 8) & 0xff);
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] = arr.objId;
          regsTag[dst] = TAG_REF;
          this.pc += 1;
          break;
        }

        case OP_LALOAD: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const objId = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          const idx = regsNum[regBase + (instr >>> 24)]! | 0;
          const rec = heap.get(objId);
          if (rec === null || rec.kind !== REC_LONG_ARRAY) {
            return failTrap(VmTrapKind.NullPointerException, "Cannot load from null long[]");
          }
          if (idx < 0 || idx >= rec.data.length) {
            return failTrap(
              VmTrapKind.ArrayIndexOutOfBoundsException,
              `Index ${idx} out of bounds for length ${rec.data.length}`,
            );
          }
          recordRegBeforeWrite(stepSeq, dst);
          regsLong[dst] = rec.data[idx]!;
          regsTag[dst] = TAG_LONG;
          this.pc += 1;
          break;
        }

        case OP_LASTORE: {
          const objId = regsNum[regBase + ((instr >>> 8) & 0xff)]! | 0;
          const idx = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          const val = regsLong[regBase + (instr >>> 24)]!;
          const rec = heap.get(objId);
          if (rec === null || rec.kind !== REC_LONG_ARRAY) {
            return failTrap(VmTrapKind.NullPointerException, "Cannot store to null long[]");
          }
          if (idx < 0 || idx >= rec.data.length) {
            return failTrap(
              VmTrapKind.ArrayIndexOutOfBoundsException,
              `Index ${idx} out of bounds for length ${rec.data.length}`,
            );
          }
          delta.recordLongElem(stepSeq, objId, idx, rec.data[idx]!);
          rec.data[idx] = val;
          this.pc += 1;
          break;
        }

        case OP_GET_HEAP_TAG: {
          const dst = regBase + ((instr >>> 8) & 0xff);
          const objId = regsNum[regBase + ((instr >>> 16) & 0xff)]! | 0;
          const tag = heapTagOf(heap.get(objId));
          recordRegBeforeWrite(stepSeq, dst);
          regsNum[dst] = tag;
          regsTag[dst] = TAG_INT;
          this.pc += 1;
          break;
        }

        case OP_CALL: {
          const argBase = (instr >>> 8) & 0xff;
          const targetFnId = instr >>> 16;
          const nextDepth = this.callDepth + 1;
          const callee = functions[targetFnId]!;
          const calleeRegBase = regBase + argBase;

          if (nextDepth >= this.maxCallDepth || calleeRegBase + callee.maxRegs > this.registerCapacity) {
            return failTrap(VmTrapKind.StackOverflowError, "Call stack overflow", { javaMessage: null });
          }

          delta.recordFrameSlot(
            stepSeq,
            this.callDepth,
            this.frameFuncId[this.callDepth]!,
            this.frameReturnPc[this.callDepth]!,
            this.frameRegBase[this.callDepth]!,
          );
          this.frameFuncId[this.callDepth] = this.funcId;
          this.frameReturnPc[this.callDepth] = this.pc + 1;
          this.frameRegBase[this.callDepth] = regBase;

          for (let r = callee.paramCount; r < callee.maxRegs; r++) {
            const abs = calleeRegBase + r;
            if (regsTag[abs] !== TAG_UNINIT) {
              recordRegBeforeWrite(stepSeq, abs);
              regsTag[abs] = TAG_UNINIT;
            }
          }

          this.callDepth = nextDepth;
          this.funcId = targetFnId;
          this.regBase = calleeRegBase;
          this.pc = 0;
          break;
        }

        case OP_RET: {
          const srcAbs = regBase + ((instr >>> 8) & 0xff);
          const retTag = regsTag[srcAbs]!;
          const retNum = regsNum[srcAbs]!;
          const retLong = regsLong[srcAbs]!;

          if (this.callDepth === 0) {
            this.halted = true;
            const snapshot: VmValueSnapshot = {
              tag: retTag as ValueTagValue,
              num: retNum,
              long: retLong,
            };
            this.lastReturnValue = snapshot;
            return {
              yield: VmYield.Halted,
              stepsExecuted: steps,
              totalSteps: this.totalSteps,
              returnValue: snapshot,
            };
          }

          recordRegBeforeWrite(stepSeq, regBase);
          regsTag[regBase] = retTag;
          if (retTag === TAG_LONG) {
            regsLong[regBase] = retLong;
          } else {
            regsNum[regBase] = retNum;
          }

          for (let r = 1; r < fn.maxRegs; r++) {
            const abs = regBase + r;
            if (regsTag[abs] !== TAG_UNINIT) {
              recordRegBeforeWrite(stepSeq, abs);
              regsTag[abs] = TAG_UNINIT;
            }
          }

          this.callDepth -= 1;
          this.funcId = this.frameFuncId[this.callDepth]!;
          this.pc = this.frameReturnPc[this.callDepth]!;
          this.regBase = this.frameRegBase[this.callDepth]!;
          break;
        }

        case OP_RET_VOID: {
          if (this.callDepth === 0) {
            this.halted = true;
            return {
              yield: VmYield.Halted,
              stepsExecuted: steps,
              totalSteps: this.totalSteps,
            };
          }

          for (let r = 0; r < fn.maxRegs; r++) {
            const abs = regBase + r;
            if (regsTag[abs] !== TAG_UNINIT) {
              recordRegBeforeWrite(stepSeq, abs);
              regsTag[abs] = TAG_UNINIT;
            }
          }

          this.callDepth -= 1;
          this.funcId = this.frameFuncId[this.callDepth]!;
          this.pc = this.frameReturnPc[this.callDepth]!;
          this.regBase = this.frameRegBase[this.callDepth]!;
          break;
        }

        case OP_CALL_HOST: {
          const argBase = (instr >>> 8) & 0xff;
          const argc = (instr >>> 16) & 0xff;
          const hostIdx = instr >>> 24;
          const hostResult = this.invokeHost(argBase, argc, hostIdx, this.funcId, this.pc, stepSeq);
          if (hostResult.kind === "trap") {
            return {
              yield: VmYield.Trapped,
              stepsExecuted: steps,
              totalSteps: this.totalSteps,
              trap: hostResult.trap,
            };
          }
          if (hostResult.kind === "suspend_input") {
            delta.discardStep(stepSeq);
            this.debugStepSeq -= 1;
            this.totalSteps -= 1;
            steps -= 1;
            return {
              yield: VmYield.WaitingForInput,
              stepsExecuted: steps,
              totalSteps: this.totalSteps,
              ...(hostResult.prompt !== undefined ? { inputPrompt: hostResult.prompt } : {}),
            };
          }
          this.pc += 1;
          break;
        }

        case OP_HALT: {
          const srcAbs = regBase + ((instr >>> 8) & 0xff);
          this.halted = true;
          const snapshot: VmValueSnapshot = {
            tag: regsTag[srcAbs] as ValueTagValue,
            num: regsNum[srcAbs]!,
            long: regsLong[srcAbs]!,
          };
          this.lastReturnValue = snapshot;
          return {
            yield: VmYield.Halted,
            stepsExecuted: steps,
            totalSteps: this.totalSteps,
            returnValue: snapshot,
          };
        }

        case OP_THROW: {
          const trap = this.makeThrow(regsNum[regBase + ((instr >>> 8) & 0xff)]! | 0, this.funcId, this.pc);
          return { yield: VmYield.Trapped, stepsExecuted: steps, totalSteps: this.totalSteps, trap };
        }

        default:
          return failTrap(VmTrapKind.HostCallError, `Unknown opcode ${op}`);
      }
    }

    return {
      yield: VmYield.StepLimit,
      stepsExecuted: steps,
      totalSteps: this.totalSteps,
    };
  }

  /**
   * Rewinds the VM by exactly one executed debug instruction in O(1) without
   * allocating, restoring registers, heap fields, array elements, call frames,
   * and program counter bit-identically.
   */
  stepBack(): boolean {
    this.assertNotReentrant();
    const delta = this.deltaRing;
    const targetStep = delta.peekStepId();
    if (targetStep < 0) {
      return false;
    }
    if (!delta.hasCompleteStep(targetStep)) {
      delta.discardStep(targetStep);
      return false;
    }

    this.halted = false;
    this.lastTrap = null;
    this.lastReturnValue = null;

    while (delta.length > 0 && delta.peekStepId() === targetStep) {
      const slot = delta.popLatest();
      const kind = delta.getKind(slot);

      if (kind === DeltaKind.PC_STATE) {
        this.pc = delta.getIndex(slot);
        this.funcId = delta.getExtraA(slot);
        this.regBase = delta.getExtraB(slot);
        this.callDepth = delta.getExtraC(slot);
      } else if (kind === DeltaKind.REG) {
        const abs = delta.getIndex(slot);
        const tag = delta.getPrevTag(slot);
        this.regsTag[abs] = tag;
        this.regsNum[abs] = delta.getPrevNum(slot);
        this.regsLong[abs] = delta.getPrevLong(slot);
        if (tag === TAG_REF) {
          const refId = this.regsNum[abs]! | 0;
          if (refId > 0) {
            this.heap.reviveTombstone(refId);
          }
        }
      } else if (kind === DeltaKind.FIELD) {
        const objId = delta.getObjId(slot);
        this.heap.reviveTombstone(objId);
        const rec = this.heap.getIncludingTombstone(objId) as HeapObjectRecord | null;
        if (rec !== null && rec.kind === REC_OBJECT) {
          const fieldIdx = delta.getIndex(slot);
          const prevTag = delta.getPrevTag(slot);
          rec.fieldsTag[fieldIdx] = prevTag;
          rec.fieldsNum[fieldIdx] = delta.getPrevNum(slot);
          if (rec.fieldsLong !== null) {
            rec.fieldsLong[fieldIdx] = delta.getPrevLong(slot);
          }
          if (prevTag === TAG_REF) {
            const refId = rec.fieldsNum[fieldIdx]! | 0;
            if (refId > 0) {
              this.heap.reviveTombstone(refId);
            }
          }
        }
      } else if (kind === DeltaKind.INT_ELEM) {
        const objId = delta.getObjId(slot);
        this.heap.reviveTombstone(objId);
        const rec = this.heap.getIncludingTombstone(objId) as HeapIntArrayRecord | null;
        if (rec !== null && rec.kind === REC_INT_ARRAY) {
          rec.data[delta.getIndex(slot)] = delta.getPrevNum(slot) | 0;
        }
      } else if (kind === DeltaKind.DOUBLE_ELEM) {
        const objId = delta.getObjId(slot);
        this.heap.reviveTombstone(objId);
        const rec = this.heap.getIncludingTombstone(objId) as HeapDoubleArrayRecord | null;
        if (rec !== null && rec.kind === REC_DOUBLE_ARRAY) {
          rec.data[delta.getIndex(slot)] = delta.getPrevNum(slot);
        }
      } else if (kind === DeltaKind.REF_ELEM) {
        const objId = delta.getObjId(slot);
        this.heap.reviveTombstone(objId);
        const rec = this.heap.getIncludingTombstone(objId) as HeapRefArrayRecord | null;
        if (rec !== null && rec.kind === REC_REF_ARRAY) {
          const prevRef = delta.getPrevNum(slot) | 0;
          rec.data[delta.getIndex(slot)] = prevRef;
          if (prevRef > 0) {
            this.heap.reviveTombstone(prevRef);
          }
        }
      } else if (kind === DeltaKind.LONG_ELEM) {
        const objId = delta.getObjId(slot);
        this.heap.reviveTombstone(objId);
        const rec = this.heap.getIncludingTombstone(objId) as HeapLongArrayRecord | null;
        if (rec !== null && rec.kind === REC_LONG_ARRAY) {
          rec.data[delta.getIndex(slot)] = delta.getPrevLong(slot);
        }
      } else if (kind === DeltaKind.FRAME_SLOT) {
        const depth = delta.getIndex(slot);
        this.frameFuncId[depth] = delta.getExtraA(slot);
        this.frameReturnPc[depth] = delta.getExtraB(slot);
        this.frameRegBase[depth] = delta.getExtraC(slot);
      }
    }

    if (this.totalSteps > 0) {
      this.totalSteps -= 1;
    }
    return true;
  }
}

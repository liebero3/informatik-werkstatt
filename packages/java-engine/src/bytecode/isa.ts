/**
 * 32-bit fixed-width register bytecode ISA, ProgramBuilder, and fail-closed
 * static Bytecode Verifier for `@oide/java-engine`.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types,
 * zero `node:*` imports.
 */

import { LineTableBuilder, type FunctionLineTable } from "./line-table.js";

export const ValueTag = {
  UNINIT: 0,
  INT: 1,
  LONG: 2,
  DOUBLE: 3,
  REF: 4,
} as const;

export type ValueTagValue = (typeof ValueTag)[keyof typeof ValueTag];

export const FieldKind = {
  INT: 0,
  LONG: 1,
  DOUBLE: 2,
  REF: 3,
} as const;

export type FieldKindValue = (typeof FieldKind)[keyof typeof FieldKind];

export const OpCode = {
  // Constants & Moves
  NOP: 0,
  MOV: 1,
  LOAD_INT_IMM: 2,
  LOAD_CONST: 3,
  LOAD_NULL: 4,

  // 32-bit int arithmetic
  IADD: 10,
  ISUB: 11,
  IMUL: 12,
  IDIV: 13,
  IREM: 14,
  INEG: 15,
  IADD_IMM: 16,
  IAND: 17,
  IOR: 18,
  IXOR: 19,
  ISHL: 20,
  ISHR: 21,
  IUSHR: 22,

  // 64-bit long arithmetic
  LADD: 30,
  LSUB: 31,
  LMUL: 32,
  LDIV: 33,
  LREM: 34,
  LNEG: 35,
  I2L: 36,
  L2I: 37,
  LAND: 38,
  LOR: 39,

  // 64-bit double arithmetic
  DADD: 40,
  DSUB: 41,
  DMUL: 42,
  DDIV: 43,
  DNEG: 44,
  I2D: 45,
  D2I: 46,
  DREM: 47,
  L2D: 48,
  D2L: 49,

  // Fused comparisons & jumps
  JMP: 50,
  JMP_IF_ZERO: 51,
  JMP_IF_NZ: 52,
  JMP_ILT: 53,
  JMP_ILE: 54,
  JMP_IEQ: 55,
  JMP_INE: 56,
  JMP_REF_EQ: 57,
  JMP_REF_NE: 58,
  JMP_DLT: 59,
  JMP_DLE: 60,
  LCMP: 61,
  DCMP: 62,
  LXOR: 63,
  LSHL: 64,
  LSHR: 65,
  LUSHR: 66,

  // Heap objects & arrays
  NEW_OBJ: 70,
  GET_FIELD: 71,
  SET_FIELD: 72,
  NEW_INT_ARRAY: 73,
  NEW_DOUBLE_ARRAY: 74,
  NEW_REF_ARRAY: 75,
  ARRAY_LEN: 76,
  IALOAD: 77,
  IASTORE: 78,
  DALOAD: 79,
  DASTORE: 80,
  AALOAD: 81,
  AASTORE: 82,
  GET_CLASS_ID: 83,
  NEW_LONG_ARRAY: 84,
  LALOAD: 85,
  LASTORE: 86,
  GET_HEAP_TAG: 87,

  // Functions & host calls
  CALL: 90,
  RET: 91,
  RET_VOID: 92,
  CALL_HOST: 93,
  HALT: 94,
  /** Throws the exception object in `a`; `null` throws a `NullPointerException`. */
  THROW: 95,
} as const;

export type OpCodeValue = (typeof OpCode)[keyof typeof OpCode];

export const InstrFormat = {
  ABC: 0,
  ABx: 1,
  AsBx: 2,
  sAx: 3,
} as const;

export type InstrFormatValue = (typeof InstrFormat)[keyof typeof InstrFormat];

const VALID_OPCODES: ReadonlySet<number> = new Set<number>(Object.values(OpCode));

export function isValidOpCode(op: number): op is OpCodeValue {
  return VALID_OPCODES.has(op);
}

// ---------------------------------------------------------------------------
// 32-bit Fixed-Width Encoding & Decoding Helpers
// ---------------------------------------------------------------------------

/** Encode format `ABC`: `[op:8 | a:8 | b:8 | c:8]`. */
export function encodeABC(op: OpCodeValue, a: number, b: number, c: number): number {
  return ((op & 0xff) | ((a & 0xff) << 8) | ((b & 0xff) << 16) | ((c & 0xff) << 24)) >>> 0;
}

/** Encode format `ABx`: `[op:8 | a:8 | bx:16]` (unsigned 16-bit `bx` in `[0, 65535]`). */
export function encodeABx(op: OpCodeValue, a: number, bx: number): number {
  return ((op & 0xff) | ((a & 0xff) << 8) | ((bx & 0xffff) << 16)) >>> 0;
}

/** Encode format `AsBx`: `[op:8 | a:8 | sbx:16]` (signed 16-bit `sbx` in `[-32768, 32767]`). */
export function encodeAsBx(op: OpCodeValue, a: number, sbx: number): number {
  return ((op & 0xff) | ((a & 0xff) << 8) | ((sbx & 0xffff) << 16)) >>> 0;
}

/** Encode format `sAx`: `[op:8 | sAx:24]` (signed 24-bit `sax` in `[-8388608, 8388607]`). */
export function encodeSAx(op: OpCodeValue, sax: number): number {
  return ((op & 0xff) | ((sax & 0xffffff) << 8)) >>> 0;
}

export function decodeOp(instr: number): number {
  return instr & 0xff;
}

export function decodeA(instr: number): number {
  return (instr >>> 8) & 0xff;
}

export function decodeB(instr: number): number {
  return (instr >>> 16) & 0xff;
}

export function decodeC(instr: number): number {
  return instr >>> 24;
}

/** Decode `c` field of `ABC` as a signed 8-bit integer (`[-128, 127]`). */
export function decodeSignedC(instr: number): number {
  return instr >> 24;
}

/** Decode unsigned 16-bit `bx` (`[0, 65535]`). */
export function decodeBx(instr: number): number {
  return instr >>> 16;
}

/** Decode signed 16-bit `sbx` (`[-32768, 32767]`). */
export function decodeSBx(instr: number): number {
  return instr >> 16;
}

/** Decode signed 24-bit `sAx` (`[-8388608, 8388607]`). */
export function decodeSAx(instr: number): number {
  return instr >> 8;
}

// ---------------------------------------------------------------------------
// Program & Metadata Structures
// ---------------------------------------------------------------------------

export type ConstEntry =
  | { readonly kind: "int"; readonly value: number }
  | { readonly kind: "long"; readonly value: bigint }
  | { readonly kind: "double"; readonly value: number };

export interface ClassDescriptor {
  readonly id: number;
  readonly name: string;
  readonly fieldKinds: readonly FieldKindValue[];
}

/**
 * Code that takes over when an instruction in `fromPc <= pc < toPc` throws. The table is only
 * searched when something is thrown, so `try` costs nothing while nothing goes wrong.
 */
export interface ExceptionHandler {
  readonly fromPc: number;
  readonly toPc: number;
  readonly handlerPc: number;
  /** Register that receives the exception object. */
  readonly reg: number;
  /** Classes the handler catches; `null` catches everything (`finally`). */
  readonly classIds: ReadonlySet<number> | null;
}

export interface FunctionCode {
  readonly id: number;
  readonly name: string;
  readonly paramCount: number;
  readonly maxRegs: number;
  readonly code: Uint32Array;
  /** The first matching entry counts: inner `try` statements come before outer ones. */
  readonly handlers?: readonly ExceptionHandler[];
}

export interface CompiledProgram {
  readonly constants: readonly ConstEntry[];
  readonly classes: readonly ClassDescriptor[];
  readonly functions: readonly FunctionCode[];
  readonly entryFunctionId: number;
  readonly hostFunctionCount: number;
}

// ---------------------------------------------------------------------------
// Bytecode Builder Helpers
// ---------------------------------------------------------------------------

interface PendingFixup {
  readonly pc: number;
  readonly labelId: number;
  readonly kind: "sAx" | "AsBx" | "s8C";
}

export class FunctionBuilder {
  private readonly code: number[] = [];
  private readonly labels: (number | undefined)[] = [];
  private readonly fixups: PendingFixup[] = [];
  private readonly lineTable = new LineTableBuilder();
  private readonly handlers: ExceptionHandler[] = [];
  readonly id: number;
  private readonly name: string;
  private readonly paramCount: number;
  private maxRegs: number;

  constructor(id: number, name: string, paramCount: number, maxRegs: number) {
    this.id = id;
    this.name = name;
    this.paramCount = paramCount;
    this.maxRegs = Math.max(paramCount, maxRegs);
  }

  get currentPc(): number {
    return this.code.length;
  }

  /** Source line of the instructions emitted next (`0` = none). */
  get sourceLine(): number {
    return this.lineTable.line;
  }

  setSourceLine(file: number, line: number): void {
    this.lineTable.setLine(this.code.length, file, line);
  }

  /** Marks the next instruction as a place where the debugger can stop; see `SourceStepPoint`. */
  markStep(file: number, line: number, repeats = false): void {
    this.lineTable.addStep(this.code.length, file, line, repeats);
  }

  /** Ends the steps inside an expression whose conditional code started at `fromPc`. */
  endStepsSince(fromPc: number): void {
    this.lineTable.endSteps(fromPc, this.code.length);
  }

  /**
   * Notes that the last instruction only stores the result of a call in `reg`, where nobody
   * reads it. Does nothing if no such instruction was emitted since `fromPc`.
   */
  markDroppedResult(fromPc: number, reg: number): void {
    const pc = this.code.length - 1;
    const word = this.code[pc] ?? 0;
    if (pc >= fromPc && (word & 0xff) === OpCode.MOV && ((word >>> 8) & 0xff) === reg) {
      this.lineTable.addDroppedResult(pc);
    }
  }

  markFromSource(): void {
    this.lineTable.fromSource = true;
  }

  buildLineTable(): FunctionLineTable {
    return this.lineTable.build();
  }

  ensureRegs(count: number): void {
    if (count > this.maxRegs) {
      this.maxRegs = count;
    }
  }

  createLabel(): number {
    const id = this.labels.length;
    this.labels.push(undefined);
    return id;
  }

  bindLabel(labelId: number): void {
    if (labelId < 0 || labelId >= this.labels.length) {
      throw new RangeError(`Invalid label id ${labelId}`);
    }
    if (this.labels[labelId] !== undefined) {
      throw new Error(`Label ${labelId} is already bound`);
    }
    this.labels[labelId] = this.code.length;
  }

  emitABC(op: OpCodeValue, a: number, b = 0, c = 0): this {
    this.code.push(encodeABC(op, a, b, c));
    return this;
  }

  emitABx(op: OpCodeValue, a: number, bx: number): this {
    this.code.push(encodeABx(op, a, bx));
    return this;
  }

  emitAsBx(op: OpCodeValue, a: number, sbx: number): this {
    if (sbx < -32768 || sbx > 32767) {
      throw new RangeError(`sBx immediate ${sbx} out of 16-bit signed range`);
    }
    this.code.push(encodeAsBx(op, a, sbx));
    return this;
  }

  emitSAx(op: OpCodeValue, sax: number): this {
    if (sax < -8388608 || sax > 8388607) {
      throw new RangeError(`sAx immediate ${sax} out of 24-bit signed range`);
    }
    this.code.push(encodeSAx(op, sax));
    return this;
  }

  emitJmp(labelId: number): this {
    const pc = this.code.length;
    this.code.push(encodeSAx(OpCode.JMP, 0));
    this.fixups.push({ pc, labelId, kind: "sAx" });
    return this;
  }

  emitJmpIfZero(reg: number, labelId: number): this {
    const pc = this.code.length;
    this.code.push(encodeAsBx(OpCode.JMP_IF_ZERO, reg, 0));
    this.fixups.push({ pc, labelId, kind: "AsBx" });
    return this;
  }

  emitJmpIfNz(reg: number, labelId: number): this {
    const pc = this.code.length;
    this.code.push(encodeAsBx(OpCode.JMP_IF_NZ, reg, 0));
    this.fixups.push({ pc, labelId, kind: "AsBx" });
    return this;
  }

  emitCondJmp(
    op:
      | typeof OpCode.JMP_ILT
      | typeof OpCode.JMP_ILE
      | typeof OpCode.JMP_IEQ
      | typeof OpCode.JMP_INE
      | typeof OpCode.JMP_REF_EQ
      | typeof OpCode.JMP_REF_NE
      | typeof OpCode.JMP_DLT
      | typeof OpCode.JMP_DLE,
    regA: number,
    regB: number,
    labelId: number,
  ): this {
    const pc = this.code.length;
    this.code.push(encodeABC(op, regA, regB, 0));
    this.fixups.push({ pc, labelId, kind: "s8C" });
    return this;
  }

  /** Handlers added first are asked first. */
  addHandler(handler: ExceptionHandler): void {
    if (handler.fromPc < handler.toPc) this.handlers.push(handler);
  }

  build(): FunctionCode {
    const resolved = new Uint32Array(this.code);
    for (const fixup of this.fixups) {
      const target = this.labels[fixup.labelId];
      if (target === undefined) {
        throw new Error(`Unbound label ${fixup.labelId} in function '${this.name}'`);
      }
      const offset = target - fixup.pc;
      const orig = resolved[fixup.pc]!;
      const op = decodeOp(orig) as OpCodeValue;

      if (fixup.kind === "sAx") {
        if (offset < -8388608 || offset > 8388607) {
          throw new RangeError(`Jump offset ${offset} exceeds 24-bit signed range`);
        }
        resolved[fixup.pc] = encodeSAx(op, offset);
      } else if (fixup.kind === "AsBx") {
        if (offset < -32768 || offset > 32767) {
          throw new RangeError(`Branch offset ${offset} exceeds 16-bit signed range`);
        }
        resolved[fixup.pc] = encodeAsBx(op, decodeA(orig), offset);
      } else {
        if (offset < -128 || offset > 127) {
          throw new RangeError(
            `Fused branch offset ${offset} exceeds 8-bit signed range in function '${this.name}'`,
          );
        }
        resolved[fixup.pc] = encodeABC(op, decodeA(orig), decodeB(orig), offset & 0xff);
      }
    }

    return {
      id: this.id,
      name: this.name,
      paramCount: this.paramCount,
      maxRegs: this.maxRegs,
      code: resolved,
      ...(this.handlers.length > 0 ? { handlers: this.handlers } : {}),
    };
  }
}

export class ProgramBuilder {
  private readonly constants: ConstEntry[] = [];
  private readonly classes: ClassDescriptor[] = [];
  private readonly functions: FunctionBuilder[] = [];
  private entryFunctionId = 0;
  private hostFunctionCount = 0;

  addIntConst(value: number): number {
    const idx = this.constants.length;
    this.constants.push({ kind: "int", value: value | 0 });
    return idx;
  }

  addLongConst(value: bigint): number {
    const idx = this.constants.length;
    this.constants.push({ kind: "long", value: BigInt.asIntN(64, value) });
    return idx;
  }

  addDoubleConst(value: number): number {
    const idx = this.constants.length;
    this.constants.push({ kind: "double", value });
    return idx;
  }

  addClass(name: string, fieldKinds: readonly FieldKindValue[]): number {
    const id = this.classes.length;
    this.classes.push({ id, name, fieldKinds: [...fieldKinds] });
    return id;
  }

  addFunction(name: string, paramCount: number, maxRegs: number): FunctionBuilder {
    const id = this.functions.length;
    const fn = new FunctionBuilder(id, name, paramCount, maxRegs);
    this.functions.push(fn);
    return fn;
  }

  setEntryFunction(id: number): this {
    this.entryFunctionId = id;
    return this;
  }

  setHostFunctionCount(count: number): this {
    this.hostFunctionCount = count;
    return this;
  }

  /** Line tables of all functions, indexed by function id. */
  buildLineTables(): readonly FunctionLineTable[] {
    return this.functions.map((f) => f.buildLineTable());
  }

  build(): CompiledProgram {
    return {
      constants: [...this.constants],
      classes: [...this.classes],
      functions: this.functions.map((f) => f.build()),
      entryFunctionId: this.entryFunctionId,
      hostFunctionCount: this.hostFunctionCount,
    };
  }
}

// ---------------------------------------------------------------------------
// Static Bytecode Verifier (Fail-Closed)
// ---------------------------------------------------------------------------

export interface VerifyErrorDetail {
  readonly functionId: number;
  readonly pc: number;
  readonly message: string;
}

export interface VerificationResult {
  readonly ok: boolean;
  readonly errors: readonly VerifyErrorDetail[];
}

export class BytecodeVerifyError extends Error {
  readonly errors: readonly VerifyErrorDetail[];

  constructor(errors: readonly VerifyErrorDetail[]) {
    const first = errors[0];
    const summary = first
      ? `Bytecode verification failed (${errors.length} error(s)): fn#${first.functionId}@${first.pc}: ${first.message}`
      : "Bytecode verification failed";
    super(summary);
    this.name = "BytecodeVerifyError";
    this.errors = errors;
  }
}

/**
 * Statically verifies a `CompiledProgram` before execution (fail-closed):
 * - Valid entry function, non-empty function table, valid class descriptors
 * - Every instruction has a known opcode
 * - Every register index is strictly `< fn.maxRegs`
 * - Every jump/branch target is strictly within `[0, fn.code.length)`
 * - Every constant, class, function, and host function index is in bounds
 */
export function verifyProgram(program: CompiledProgram): VerificationResult {
  const errors: VerifyErrorDetail[] = [];

  if (program.functions.length === 0) {
    errors.push({ functionId: -1, pc: -1, message: "Program must contain at least one function" });
    return { ok: false, errors };
  }

  if (
    !Number.isInteger(program.entryFunctionId) ||
    program.entryFunctionId < 0 ||
    program.entryFunctionId >= program.functions.length
  ) {
    errors.push({
      functionId: -1,
      pc: -1,
      message: `Entry function id ${program.entryFunctionId} is out of bounds`,
    });
  }

  if (!Number.isInteger(program.hostFunctionCount) || program.hostFunctionCount < 0) {
    errors.push({
      functionId: -1,
      pc: -1,
      message: `Invalid hostFunctionCount ${program.hostFunctionCount}`,
    });
  }

  for (let cid = 0; cid < program.classes.length; cid++) {
    const cls = program.classes[cid]!;
    if (cls.id !== cid) {
      errors.push({
        functionId: -1,
        pc: -1,
        message: `Class '${cls.name}' id mismatch: expected ${cid}, got ${cls.id}`,
      });
    }
    if (cls.fieldKinds.length > 256) {
      errors.push({
        functionId: -1,
        pc: -1,
        message: `Class '${cls.name}' exceeds 256 fields (${cls.fieldKinds.length})`,
      });
    }
  }

  const maxClassFields = program.classes.reduce(
    (max, cls) => Math.max(max, cls.fieldKinds.length),
    0,
  );

  for (let fid = 0; fid < program.functions.length; fid++) {
    const fn = program.functions[fid]!;
    if (fn.id !== fid) {
      errors.push({
        functionId: fid,
        pc: -1,
        message: `Function '${fn.name}' id mismatch: expected ${fid}, got ${fn.id}`,
      });
    }
    if (!Number.isInteger(fn.maxRegs) || fn.maxRegs < 1 || fn.maxRegs > 255) {
      errors.push({
        functionId: fid,
        pc: -1,
        message: `Function '${fn.name}' maxRegs (${fn.maxRegs}) must be in [1, 255]`,
      });
      continue;
    }
    if (
      !Number.isInteger(fn.paramCount) ||
      fn.paramCount < 0 ||
      fn.paramCount > fn.maxRegs
    ) {
      errors.push({
        functionId: fid,
        pc: -1,
        message: `Function '${fn.name}' paramCount (${fn.paramCount}) exceeds maxRegs (${fn.maxRegs})`,
      });
    }
    if (fn.code.length === 0) {
      errors.push({
        functionId: fid,
        pc: 0,
        message: `Function '${fn.name}' has empty bytecode`,
      });
      continue;
    }

    const code = fn.code;
    const maxRegs = fn.maxRegs;

    const checkReg = (pc: number, reg: number, label: string): void => {
      if (reg >= maxRegs) {
        errors.push({
          functionId: fid,
          pc,
          message: `Register ${label}=r${reg} out of bounds (maxRegs=${maxRegs})`,
        });
      }
    };

    const checkTarget = (pc: number, target: number): void => {
      if (target < 0 || target >= code.length) {
        errors.push({
          functionId: fid,
          pc,
          message: `Jump target pc=${target} out of bounds [0, ${code.length})`,
        });
      }
    };

    for (let pc = 0; pc < code.length; pc++) {
      const instr = code[pc]!;
      const op = decodeOp(instr);
      if (!isValidOpCode(op)) {
        errors.push({ functionId: fid, pc, message: `Invalid opcode ${op}` });
        continue;
      }

      const a = decodeA(instr);
      const b = decodeB(instr);
      const c = decodeC(instr);

      switch (op) {
        case OpCode.NOP:
        case OpCode.RET_VOID:
          break;

        case OpCode.LOAD_NULL:
        case OpCode.RET:
        case OpCode.HALT:
        case OpCode.THROW:
          checkReg(pc, a, "a");
          break;

        case OpCode.MOV:
        case OpCode.INEG:
        case OpCode.LNEG:
        case OpCode.I2L:
        case OpCode.L2I:
        case OpCode.DNEG:
        case OpCode.I2D:
        case OpCode.D2I:
        case OpCode.L2D:
        case OpCode.D2L:
        case OpCode.NEW_INT_ARRAY:
        case OpCode.NEW_DOUBLE_ARRAY:
        case OpCode.NEW_REF_ARRAY:
        case OpCode.NEW_LONG_ARRAY:
        case OpCode.ARRAY_LEN:
        case OpCode.GET_CLASS_ID:
        case OpCode.GET_HEAP_TAG:
          checkReg(pc, a, "a");
          checkReg(pc, b, "b");
          break;

        case OpCode.LOAD_INT_IMM:
        case OpCode.IADD_IMM:
          checkReg(pc, a, "a");
          break;

        case OpCode.LOAD_CONST: {
          checkReg(pc, a, "a");
          const bx = decodeBx(instr);
          if (bx >= program.constants.length) {
            errors.push({
              functionId: fid,
              pc,
              message: `Constant pool index ${bx} out of bounds (${program.constants.length})`,
            });
          }
          break;
        }

        case OpCode.IADD:
        case OpCode.ISUB:
        case OpCode.IMUL:
        case OpCode.IDIV:
        case OpCode.IREM:
        case OpCode.IAND:
        case OpCode.IOR:
        case OpCode.IXOR:
        case OpCode.ISHL:
        case OpCode.ISHR:
        case OpCode.IUSHR:
        case OpCode.LADD:
        case OpCode.LSUB:
        case OpCode.LMUL:
        case OpCode.LDIV:
        case OpCode.LREM:
        case OpCode.LAND:
        case OpCode.LOR:
        case OpCode.LXOR:
        case OpCode.LSHL:
        case OpCode.LSHR:
        case OpCode.LUSHR:
        case OpCode.DADD:
        case OpCode.DSUB:
        case OpCode.DMUL:
        case OpCode.DDIV:
        case OpCode.DREM:
        case OpCode.LCMP:
        case OpCode.DCMP:
        case OpCode.IALOAD:
        case OpCode.IASTORE:
        case OpCode.DALOAD:
        case OpCode.DASTORE:
        case OpCode.AALOAD:
        case OpCode.AASTORE:
        case OpCode.LALOAD:
        case OpCode.LASTORE:
          checkReg(pc, a, "a");
          checkReg(pc, b, "b");
          checkReg(pc, c, "c");
          break;

        case OpCode.JMP: {
          const offset = decodeSAx(instr);
          checkTarget(pc, pc + offset);
          break;
        }

        case OpCode.JMP_IF_ZERO:
        case OpCode.JMP_IF_NZ: {
          checkReg(pc, a, "a");
          const offset = decodeSBx(instr);
          checkTarget(pc, pc + offset);
          break;
        }

        case OpCode.JMP_ILT:
        case OpCode.JMP_ILE:
        case OpCode.JMP_IEQ:
        case OpCode.JMP_INE:
        case OpCode.JMP_REF_EQ:
        case OpCode.JMP_REF_NE:
        case OpCode.JMP_DLT:
        case OpCode.JMP_DLE: {
          checkReg(pc, a, "a");
          checkReg(pc, b, "b");
          const offset = decodeSignedC(instr);
          checkTarget(pc, pc + offset);
          break;
        }

        case OpCode.NEW_OBJ: {
          checkReg(pc, a, "a");
          const classId = decodeBx(instr);
          if (classId >= program.classes.length) {
            errors.push({
              functionId: fid,
              pc,
              message: `Class index ${classId} out of bounds (${program.classes.length})`,
            });
          }
          break;
        }

        case OpCode.GET_FIELD:
          checkReg(pc, a, "a");
          checkReg(pc, b, "b");
          if (maxClassFields === 0 || c >= maxClassFields) {
            errors.push({
              functionId: fid,
              pc,
              message: `Field index ${c} exceeds maximum declared class field count (${maxClassFields})`,
            });
          }
          break;

        case OpCode.SET_FIELD:
          checkReg(pc, a, "a");
          checkReg(pc, c, "c");
          if (maxClassFields === 0 || b >= maxClassFields) {
            errors.push({
              functionId: fid,
              pc,
              message: `Field index ${b} exceeds maximum declared class field count (${maxClassFields})`,
            });
          }
          break;

        case OpCode.CALL: {
          checkReg(pc, a, "a");
          const targetFnId = decodeBx(instr);
          if (targetFnId >= program.functions.length) {
            errors.push({
              functionId: fid,
              pc,
              message: `Function index ${targetFnId} out of bounds (${program.functions.length})`,
            });
          } else {
            const callee = program.functions[targetFnId]!;
            if (callee.paramCount > 0 && a + callee.paramCount > maxRegs) {
              errors.push({
                functionId: fid,
                pc,
                message: `CALL arg window [${a}..${a + callee.paramCount - 1}] exceeds caller maxRegs (${maxRegs})`,
              });
            }
          }
          break;
        }

        case OpCode.CALL_HOST:
          checkReg(pc, a, "a");
          if (b > 0 && a + b > maxRegs) {
            errors.push({
              functionId: fid,
              pc,
              message: `CALL_HOST arg window [${a}..${a + b - 1}] exceeds caller maxRegs (${maxRegs})`,
            });
          }
          if (c >= program.hostFunctionCount) {
            errors.push({
              functionId: fid,
              pc,
              message: `Host function index ${c} out of bounds (${program.hostFunctionCount})`,
            });
          }
          break;
      }
    }

    for (const handler of fn.handlers ?? []) {
      const { fromPc, toPc, handlerPc } = handler;
      if (fromPc < 0 || fromPc >= toPc || toPc > code.length || handlerPc < 0 || handlerPc >= code.length) {
        errors.push({
          functionId: fid,
          pc: handlerPc,
          message: `Exception handler [${fromPc}, ${toPc}) -> ${handlerPc} out of bounds [0, ${code.length})`,
        });
      }
      checkReg(handlerPc, handler.reg, "handler");
    }

    const lastPc = code.length - 1;
    const lastOp = decodeOp(code[lastPc]!);
    if (
      lastOp !== OpCode.JMP &&
      lastOp !== OpCode.RET &&
      lastOp !== OpCode.RET_VOID &&
      lastOp !== OpCode.HALT &&
      lastOp !== OpCode.THROW
    ) {
      errors.push({
        functionId: fid,
        pc: lastPc,
        message: `Function '${fn.name}' must end with an unconditional terminator (JMP, RET, RET_VOID, THROW, or HALT)`,
      });
    }
  }

  return { ok: errors.length === 0, errors };
}

import { describe, expect, it } from "vitest";
import {
  FieldKind,
  OpCode,
  ProgramBuilder,
  decodeA,
  decodeB,
  decodeBx,
  decodeC,
  decodeOp,
  decodeSAx,
  decodeSBx,
  decodeSignedC,
  encodeABC,
  encodeABx,
  encodeAsBx,
  encodeSAx,
  verifyProgram,
  type CompiledProgram,
} from "./isa.js";

describe("32-bit Register ISA encoding/decoding", () => {
  it("round-trips ABC format including signed c", () => {
    const instr = encodeABC(OpCode.IADD, 42, 199, 255);
    expect(decodeOp(instr)).toBe(OpCode.IADD);
    expect(decodeA(instr)).toBe(42);
    expect(decodeB(instr)).toBe(199);
    expect(decodeC(instr)).toBe(255);
    expect(decodeSignedC(instr)).toBe(-1);

    const negBranch = encodeABC(OpCode.JMP_ILT, 3, 7, -128 & 0xff);
    expect(decodeOp(negBranch)).toBe(OpCode.JMP_ILT);
    expect(decodeA(negBranch)).toBe(3);
    expect(decodeB(negBranch)).toBe(7);
    expect(decodeSignedC(negBranch)).toBe(-128);

    const posBranch = encodeABC(OpCode.JMP_ILE, 1, 2, 127);
    expect(decodeSignedC(posBranch)).toBe(127);
  });

  it("round-trips ABx and AsBx formats at boundary values", () => {
    const uMax = encodeABx(OpCode.LOAD_CONST, 255, 65535);
    expect(decodeOp(uMax)).toBe(OpCode.LOAD_CONST);
    expect(decodeA(uMax)).toBe(255);
    expect(decodeBx(uMax)).toBe(65535);

    const sMin = encodeAsBx(OpCode.LOAD_INT_IMM, 12, -32768);
    expect(decodeOp(sMin)).toBe(OpCode.LOAD_INT_IMM);
    expect(decodeA(sMin)).toBe(12);
    expect(decodeSBx(sMin)).toBe(-32768);

    const sMax = encodeAsBx(OpCode.IADD_IMM, 0, 32767);
    expect(decodeSBx(sMax)).toBe(32767);
  });

  it("round-trips sAx format at 24-bit signed boundaries", () => {
    const minJump = encodeSAx(OpCode.JMP, -8388608);
    expect(decodeOp(minJump)).toBe(OpCode.JMP);
    expect(decodeSAx(minJump)).toBe(-8388608);

    const maxJump = encodeSAx(OpCode.JMP, 8388607);
    expect(decodeOp(maxJump)).toBe(OpCode.JMP);
    expect(decodeSAx(maxJump)).toBe(8388607);

    const smallNeg = encodeSAx(OpCode.JMP, -17);
    expect(decodeSAx(smallNeg)).toBe(-17);
  });
});

describe("Static Bytecode Verifier (fail-closed)", () => {
  it("accepts a well-formed program", () => {
    const pb = new ProgramBuilder();
    const c0 = pb.addIntConst(100);
    pb.addClass("Box", [FieldKind.INT]);
    const main = pb.addFunction("main", 0, 4);
    main
      .emitABx(OpCode.LOAD_CONST, 0, c0)
      .emitABx(OpCode.NEW_OBJ, 1, 0)
      .emitABC(OpCode.SET_FIELD, 1, 0, 0)
      .emitABC(OpCode.HALT, 0, 0, 0);
    const res = verifyProgram(pb.build());
    expect(res.ok).toBe(true);
    expect(res.errors).toHaveLength(0);
  });

  it("rejects invalid opcodes", () => {
    const program: CompiledProgram = {
      constants: [],
      classes: [],
      functions: [
        {
          id: 0,
          name: "badOp",
          paramCount: 0,
          maxRegs: 4,
          code: Uint32Array.of(0xfe),
        },
      ],
      entryFunctionId: 0,
      hostFunctionCount: 0,
    };
    const res = verifyProgram(program);
    expect(res.ok).toBe(false);
    expect(res.errors[0]?.message).toContain("Invalid opcode");
  });

  it("rejects out-of-bounds jumps (sAx, AsBx, and fused ABC)", () => {
    const program: CompiledProgram = {
      constants: [],
      classes: [],
      functions: [
        {
          id: 0,
          name: "badJumps",
          paramCount: 0,
          maxRegs: 4,
          code: Uint32Array.of(
            encodeSAx(OpCode.JMP, 5),
            encodeAsBx(OpCode.JMP_IF_ZERO, 0, -3),
            encodeABC(OpCode.JMP_ILT, 0, 1, 10),
            encodeABC(OpCode.HALT, 0, 0, 0),
          ),
        },
      ],
      entryFunctionId: 0,
      hostFunctionCount: 0,
    };
    const res = verifyProgram(program);
    expect(res.ok).toBe(false);
    expect(res.errors).toHaveLength(3);
    for (const err of res.errors) {
      expect(err.message).toContain("Jump target");
    }
  });

  it("rejects out-of-bounds register indices", () => {
    const program: CompiledProgram = {
      constants: [],
      classes: [],
      functions: [
        {
          id: 0,
          name: "badReg",
          paramCount: 0,
          maxRegs: 2,
          code: Uint32Array.of(
            encodeABC(OpCode.IADD, 0, 1, 2),
            encodeABC(OpCode.HALT, 0, 0, 0),
          ),
        },
      ],
      entryFunctionId: 0,
      hostFunctionCount: 0,
    };
    const res = verifyProgram(program);
    expect(res.ok).toBe(false);
    expect(res.errors[0]?.message).toContain("out of bounds");
  });

  it("rejects invalid constant, class, function, and host pool indices", () => {
    const program: CompiledProgram = {
      constants: [{ kind: "int", value: 1 }],
      classes: [],
      functions: [
        {
          id: 0,
          name: "badPools",
          paramCount: 0,
          maxRegs: 4,
          code: Uint32Array.of(
            encodeABx(OpCode.LOAD_CONST, 0, 1),
            encodeABx(OpCode.NEW_OBJ, 1, 0),
            encodeABx(OpCode.CALL, 0, 2),
            encodeABC(OpCode.CALL_HOST, 0, 1, 0),
            encodeABC(OpCode.HALT, 0, 0, 0),
          ),
        },
      ],
      entryFunctionId: 0,
      hostFunctionCount: 0,
    };
    const res = verifyProgram(program);
    expect(res.ok).toBe(false);
    expect(res.errors).toHaveLength(4);
    expect(res.errors[0]?.message).toContain("Constant pool index");
    expect(res.errors[1]?.message).toContain("Class index");
    expect(res.errors[2]?.message).toContain("Function index");
    expect(res.errors[3]?.message).toContain("Host function index");
  });

  it("rejects functions that do not end with an unconditional terminator", () => {
    const cases: readonly { readonly name: string; readonly lastInstr: number; readonly hostCount?: number }[] = [
      { name: "endLoadImm", lastInstr: encodeAsBx(OpCode.LOAD_INT_IMM, 0, 42) },
      { name: "endNop", lastInstr: encodeABC(OpCode.NOP, 0, 0, 0) },
      { name: "endCondBranch", lastInstr: encodeAsBx(OpCode.JMP_IF_ZERO, 0, 0) },
      { name: "endCall", lastInstr: encodeABx(OpCode.CALL, 0, 0) },
      { name: "endCallHost", lastInstr: encodeABC(OpCode.CALL_HOST, 0, 0, 0), hostCount: 1 },
    ];

    for (const tc of cases) {
      const program: CompiledProgram = {
        constants: [],
        classes: [],
        functions: [
          {
            id: 0,
            name: tc.name,
            paramCount: 0,
            maxRegs: 4,
            code: Uint32Array.of(tc.lastInstr),
          },
        ],
        entryFunctionId: 0,
        hostFunctionCount: tc.hostCount ?? 0,
      };
      const res = verifyProgram(program);
      expect(res.ok, `Expected '${tc.name}' to fail verification`).toBe(false);
      expect(res.errors.some((e) => e.message.includes("unconditional terminator"))).toBe(true);
    }
  });
});

describe("exception handlers", () => {
  function verify(handler: { toPc?: number; handlerPc?: number; reg?: number }): boolean {
    const pb = new ProgramBuilder();
    const main = pb.addFunction("main", 0, 2);
    main.emitAsBx(OpCode.LOAD_INT_IMM, 0, 1).emitABC(OpCode.THROW, 1, 0, 0);
    main.addHandler({ fromPc: 0, toPc: 1, handlerPc: 1, reg: 1, classIds: null, ...handler });
    return verifyProgram(pb.build()).ok;
  }

  it("must stay inside the function and its registers", () => {
    expect(verify({})).toBe(true);
    expect(verify({ toPc: 3 })).toBe(false);
    expect(verify({ handlerPc: 2 })).toBe(false);
    expect(verify({ reg: 9 })).toBe(false);
  });
});

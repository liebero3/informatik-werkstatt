import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { FieldKind, OpCode, ProgramBuilder, ValueTag } from "../bytecode/isa.js";
import type { BenchmarkResult } from "../benchmarks/week2-benchmarks.js";
import {
  HeapRecordKind,
  RegisterVm,
  VmReentrancyError,
  VmTrapKind,
  VmYield,
  type HeapIntArrayRecord,
  type HeapObjectRecord,
} from "./index.js";

describe("RegisterVm exact Java int/long/double semantics", () => {
  it("handles 32-bit int wraparound, MIN_VALUE / -1, and unsigned right shift", () => {
    const pb = new ProgramBuilder();
    const cIntMax = pb.addIntConst(0x7fffffff);
    const cIntMin = pb.addIntConst(-2147483648);
    const cNegOne = pb.addIntConst(-1);
    const main = pb.addFunction("main", 0, 12);

    main
      // r0 = 0x7fffffff + 1 === -2147483648
      .emitABx(OpCode.LOAD_CONST, 0, cIntMax)
      .emitAsBx(OpCode.LOAD_INT_IMM, 1, 1)
      .emitABC(OpCode.IADD, 0, 0, 1)
      // r2 = INT_MIN / -1 === INT_MIN
      .emitABx(OpCode.LOAD_CONST, 2, cIntMin)
      .emitABx(OpCode.LOAD_CONST, 3, cNegOne)
      .emitABC(OpCode.IDIV, 4, 2, 3)
      // r5 = INT_MIN % -1 === 0
      .emitABC(OpCode.IREM, 5, 2, 3)
      // r6 = (-1) >>> 1 === 2147483647
      .emitABC(OpCode.IUSHR, 6, 3, 1)
      // r7 = (-1) >>> 0 === -1 (signed Java int)
      .emitAsBx(OpCode.LOAD_INT_IMM, 8, 0)
      .emitABC(OpCode.IUSHR, 7, 3, 8)
      // r9 = INT_MIN >>> 1 === 1073741824
      .emitABC(OpCode.IUSHR, 9, 2, 1)
      .emitABC(OpCode.HALT, 0, 0, 0);

    const vm = new RegisterVm(pb.build());
    const res = vm.runFast();

    expect(res.yield).toBe(VmYield.Halted);
    expect(vm.getRegister(0).num).toBe(-2147483648);
    expect(vm.getRegister(4).num).toBe(-2147483648);
    expect(vm.getRegister(5).num).toBe(0);
    expect(vm.getRegister(6).num).toBe(2147483647);
    expect(vm.getRegister(7).num).toBe(-1);
    expect(vm.getRegister(9).num).toBe(1073741824);
  });

  it("handles exact 64-bit long wraparound and Long.MIN_VALUE / -1n", () => {
    const pb = new ProgramBuilder();
    const cLongMax = pb.addLongConst(0x7fffffffffffffffn);
    const cLongMin = pb.addLongConst(-(1n << 63n));
    const cLongOne = pb.addLongConst(1n);
    const cLongNegOne = pb.addLongConst(-1n);
    const main = pb.addFunction("main", 0, 8);

    main
      .emitABx(OpCode.LOAD_CONST, 0, cLongMax)
      .emitABx(OpCode.LOAD_CONST, 1, cLongOne)
      .emitABC(OpCode.LADD, 2, 0, 1) // wraparound -> Long.MIN_VALUE
      .emitABx(OpCode.LOAD_CONST, 3, cLongMin)
      .emitABx(OpCode.LOAD_CONST, 4, cLongNegOne)
      .emitABC(OpCode.LDIV, 5, 3, 4) // Long.MIN_VALUE / -1n === Long.MIN_VALUE
      .emitABC(OpCode.LREM, 6, 3, 4) // Long.MIN_VALUE % -1n === 0n
      .emitABC(OpCode.LNEG, 7, 3, 0) // -Long.MIN_VALUE === Long.MIN_VALUE
      .emitABC(OpCode.HALT, 5, 0, 0);

    const vm = new RegisterVm(pb.build());
    const res = vm.runFast();

    expect(res.yield).toBe(VmYield.Halted);
    expect(vm.getRegister(2).tag).toBe(ValueTag.LONG);
    expect(vm.getRegister(2).long).toBe(-9223372036854775808n);
    expect(vm.getRegister(5).long).toBe(-9223372036854775808n);
    expect(vm.getRegister(6).long).toBe(0n);
    expect(vm.getRegister(7).long).toBe(-9223372036854775808n);
  });
});

describe("RegisterVm traps, cooperative stop, and re-entrancy guard", () => {
  it("traps ArithmeticException on int / 0", () => {
    const pb = new ProgramBuilder();
    const main = pb.addFunction("main", 0, 4);
    main
      .emitAsBx(OpCode.LOAD_INT_IMM, 0, 42)
      .emitAsBx(OpCode.LOAD_INT_IMM, 1, 0)
      .emitABC(OpCode.IDIV, 2, 0, 1)
      .emitABC(OpCode.HALT, 2, 0, 0);

    const res = new RegisterVm(pb.build()).runFast();
    expect(res.yield).toBe(VmYield.Trapped);
    expect(res.trap?.kind).toBe(VmTrapKind.ArithmeticException);
  });

  it("traps NullPointerException on null field access", () => {
    const pb = new ProgramBuilder();
    pb.addClass("Node", [FieldKind.INT]);
    const main = pb.addFunction("main", 0, 4);
    main
      .emitABC(OpCode.LOAD_NULL, 0, 0, 0)
      .emitABC(OpCode.GET_FIELD, 1, 0, 0)
      .emitABC(OpCode.HALT, 1, 0, 0);

    const res = new RegisterVm(pb.build()).runFast();
    expect(res.yield).toBe(VmYield.Trapped);
    expect(res.trap?.kind).toBe(VmTrapKind.NullPointerException);
  });

  it("traps ArrayIndexOutOfBoundsException", () => {
    const pb = new ProgramBuilder();
    const main = pb.addFunction("main", 0, 4);
    main
      .emitAsBx(OpCode.LOAD_INT_IMM, 0, 3)
      .emitABC(OpCode.NEW_INT_ARRAY, 1, 0, 0)
      .emitAsBx(OpCode.LOAD_INT_IMM, 2, 3)
      .emitABC(OpCode.IALOAD, 3, 1, 2)
      .emitABC(OpCode.HALT, 3, 0, 0);

    const res = new RegisterVm(pb.build()).runFast();
    expect(res.yield).toBe(VmYield.Trapped);
    expect(res.trap?.kind).toBe(VmTrapKind.ArrayIndexOutOfBoundsException);
  });

  it("traps StackOverflowError on unbounded recursion", () => {
    const pb = new ProgramBuilder();
    const main = pb.addFunction("infRec", 0, 4);
    main.emitABx(OpCode.CALL, 1, 0).emitABC(OpCode.RET_VOID, 0, 0, 0);

    const res = new RegisterVm(pb.build(), { maxCallDepth: 64 }).runFast();
    expect(res.yield).toBe(VmYield.Trapped);
    expect(res.trap?.kind).toBe(VmTrapKind.StackOverflowError);
  });

  it("stops infinite loops deterministically via cooperative StepLimit", () => {
    const pb = new ProgramBuilder();
    const main = pb.addFunction("spin", 0, 2);
    const loop = main.createLabel();
    main.emitAsBx(OpCode.LOAD_INT_IMM, 0, 0);
    main.bindLabel(loop);
    main.emitAsBx(OpCode.IADD_IMM, 0, 1).emitJmp(loop);

    const vm = new RegisterVm(pb.build());
    const slice1 = vm.runFast(1_000);
    expect(slice1.yield).toBe(VmYield.StepLimit);
    expect(slice1.stepsExecuted).toBe(1_000);

    const slice2 = vm.runFast(1_000);
    expect(slice2.yield).toBe(VmYield.StepLimit);
    expect(slice2.totalSteps).toBe(2_000);
    expect(vm.getRegister(0).num).toBeGreaterThan(0);
  });

  it("blocks synchronous re-entrancy from TS host intrinsics", () => {
    const pb = new ProgramBuilder();
    pb.setHostFunctionCount(1);
    const main = pb.addFunction("main", 0, 4);
    main
      .emitABC(OpCode.CALL_HOST, 0, 0, 0)
      .emitABC(OpCode.HALT, 0, 0, 0);

    const vm = new RegisterVm(pb.build(), {
      hostFunctions: [
        (ctx) => {
          ctx.vm.runFast(10);
          return { kind: "void" };
        },
      ],
    });

    expect(() => vm.runFast()).toThrow(VmReentrancyError);
  });
});

describe("HeapArena GC Stress Gate (GC_EVERY_N_ALLOCS = 10)", () => {
  it("survives 500-node linked list construction + heavy garbage churn with zero corruption", () => {
    const pb = new ProgramBuilder();
    // Node { int value (0), Node next (1) }
    const nodeCls = pb.addClass("Node", [FieldKind.INT, FieldKind.REF]);
    const main = pb.addFunction("main", 0, 10);

    // r0=head, r1=i, r2=limit(500), r3=newNode, r4=garbage, r5=curr, r6=sum, r7=nullRef, r8=val
    const buildLoop = main.createLabel();
    const buildDone = main.createLabel();
    const sumLoop = main.createLabel();
    const sumDone = main.createLabel();

    main
      .emitABC(OpCode.LOAD_NULL, 0, 0, 0) // head = null
      .emitABC(OpCode.LOAD_NULL, 7, 0, 0) // nullRef = null
      .emitAsBx(OpCode.LOAD_INT_IMM, 1, 1) // i = 1
      .emitAsBx(OpCode.LOAD_INT_IMM, 2, 500); // limit = 500

    main.bindLabel(buildLoop);
    main.emitCondJmp(OpCode.JMP_ILT, 2, 1, buildDone); // if 500 < i break
    // Allocate 2 transient garbage nodes and drop them immediately
    main
      .emitABx(OpCode.NEW_OBJ, 4, nodeCls)
      .emitABC(OpCode.SET_FIELD, 4, 0, 1)
      .emitABx(OpCode.NEW_OBJ, 4, nodeCls)
      .emitABC(OpCode.SET_FIELD, 4, 0, 1)
      .emitABC(OpCode.LOAD_NULL, 4, 0, 0)
      // Allocate live node and prepend to head
      .emitABx(OpCode.NEW_OBJ, 3, nodeCls)
      .emitABC(OpCode.SET_FIELD, 3, 0, 1)
      .emitABC(OpCode.SET_FIELD, 3, 1, 0)
      .emitABC(OpCode.MOV, 0, 3, 0)
      .emitABC(OpCode.LOAD_NULL, 3, 0, 0)
      .emitAsBx(OpCode.IADD_IMM, 1, 1)
      .emitJmp(buildLoop);

    main.bindLabel(buildDone);
    // Traverse all 500 live nodes and sum their values: expected = 500 * 501 / 2 = 125250
    main
      .emitABC(OpCode.MOV, 5, 0, 0)
      .emitAsBx(OpCode.LOAD_INT_IMM, 6, 0);

    main.bindLabel(sumLoop);
    main.emitCondJmp(OpCode.JMP_REF_EQ, 5, 7, sumDone);
    main
      .emitABC(OpCode.GET_FIELD, 8, 5, 0)
      .emitABC(OpCode.IADD, 6, 6, 8)
      .emitABC(OpCode.GET_FIELD, 5, 5, 1)
      .emitJmp(sumLoop);

    main.bindLabel(sumDone);
    main.emitABC(OpCode.HALT, 6, 0, 0);

    const vm = new RegisterVm(pb.build(), {
      heap: { gcEveryNAllocs: 10 },
    });
    const res = vm.runFast();

    expect(res.yield).toBe(VmYield.Halted);
    expect(res.returnValue?.num).toBe(125_250);

    // Final collection should leave exactly the 500 live nodes reachable from r0.
    vm.collectGarbage();
    const stats = vm.heap.getStats();
    expect(stats.gcCycles).toBeGreaterThanOrEqual(150);
    expect(stats.totalAllocations).toBe(1500);
    expect(stats.totalReclaimed).toBe(1000);
    expect(stats.liveObjects).toBe(500);
  });
});

describe("Time-Travel Debug-Loop (stepForward / stepBack)", () => {
  it("restores registers, heap fields, and array elements bit-identically on stepBack()", () => {
    const pb = new ProgramBuilder();
    const boxCls = pb.addClass("Box", [FieldKind.INT, FieldKind.LONG]);
    const cBig = pb.addLongConst(9_000_000_000_123n);
    const main = pb.addFunction("main", 0, 8);

    main
      .emitAsBx(OpCode.LOAD_INT_IMM, 0, 10)
      .emitAsBx(OpCode.IADD_IMM, 0, 5)
      .emitABx(OpCode.NEW_OBJ, 1, boxCls)
      .emitABC(OpCode.SET_FIELD, 1, 0, 0)
      .emitABx(OpCode.LOAD_CONST, 2, cBig)
      .emitABC(OpCode.SET_FIELD, 1, 1, 2)
      .emitAsBx(OpCode.LOAD_INT_IMM, 3, 2)
      .emitABC(OpCode.NEW_INT_ARRAY, 4, 3, 0)
      .emitAsBx(OpCode.LOAD_INT_IMM, 5, 1)
      .emitABC(OpCode.IASTORE, 4, 5, 0)
      .emitAsBx(OpCode.IADD_IMM, 0, 99)
      .emitABC(OpCode.SET_FIELD, 1, 0, 0)
      .emitABC(OpCode.IASTORE, 4, 5, 0)
      .emitABC(OpCode.HALT, 0, 0, 0);

    const vm = new RegisterVm(pb.build(), {
      heap: { debugTombstones: true },
    });

    interface StateSnap {
      pc: number;
      r0Num: number;
      r0Tag: number;
      r2Long: bigint;
      boxInt: number | null;
      boxLong: bigint | null;
      arrElem1: number | null;
    }

    const capture = (): StateSnap => {
      const boxId = vm.getRegister(1).tag === ValueTag.REF ? (vm.getRegister(1).num | 0) : 0;
      const boxRec = boxId > 0 ? (vm.heap.get(boxId) as HeapObjectRecord | null) : null;
      const arrId = vm.getRegister(4).tag === ValueTag.REF ? (vm.getRegister(4).num | 0) : 0;
      const arrRec = arrId > 0 ? (vm.heap.get(arrId) as HeapIntArrayRecord | null) : null;
      return {
        pc: vm.currentPc,
        r0Num: vm.getRegister(0).num,
        r0Tag: vm.getRegister(0).tag,
        r2Long: vm.getRegister(2).long,
        boxInt: boxRec && boxRec.kind === HeapRecordKind.OBJECT ? (boxRec.fieldsNum[0]! | 0) : null,
        boxLong:
          boxRec && boxRec.kind === HeapRecordKind.OBJECT && boxRec.fieldsLong
            ? boxRec.fieldsLong[1]!
            : null,
        arrElem1: arrRec && arrRec.kind === HeapRecordKind.INT_ARRAY ? arrRec.data[1]! : null,
      };
    };

    const history: StateSnap[] = [capture()];
    while (!vm.isHalted) {
      vm.stepForward();
      history.push(capture());
    }

    expect(history[history.length - 1]?.r0Num).toBe(114);
    expect(history[history.length - 1]?.boxInt).toBe(114);
    expect(history[history.length - 1]?.arrElem1).toBe(114);

    // Rewind every single instruction all the way back to step 0
    for (let i = history.length - 2; i >= 0; i--) {
      expect(vm.stepBack()).toBe(true);
      expect(capture()).toEqual(history[i]);
    }
    expect(vm.stepBack()).toBe(false);
  });
});

describe("Zero-eval hardened Node 26 subprocess gate", () => {
  it("runs built dist/benchmarks/week2-benchmarks.js under --permission --disallow-code-generation-from-strings --no-experimental-sqlite", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkgRoot = resolve(here, "../..");
    const distDir = resolve(pkgRoot, "dist");
    const entryFile = resolve(distDir, "benchmarks/week2-benchmarks.js");

    const stdout = execFileSync(
      process.execPath,
      [
        "--permission",
        `--allow-fs-read=${distDir}`,
        "--disallow-code-generation-from-strings",
        "--no-experimental-sqlite",
        entryFile,
      ],
      { encoding: "utf8", timeout: 30_000 },
    );

    const parsed = JSON.parse(stdout.trim()) as BenchmarkResult[];
    expect(parsed).toHaveLength(3);
    for (const bench of parsed) {
      expect(bench.verified).toBe(true);
      expect(bench.opsExecuted).toBeGreaterThan(0);
    }
  });
});

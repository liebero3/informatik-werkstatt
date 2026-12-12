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

describe("PR #7 Review Regression Tests (GC, Tombstones, Bounds, OOM, Ringbuffer)", () => {
  it("preserves caller high-register object refs across callee GC cycles (#1)", () => {
    const pb = new ProgramBuilder();
    const boxCls = pb.addClass("Box", [FieldKind.INT]);

    // main (maxRegs=16): holds live Box in r14 (field 0 = 777), calls helper at argBase=1
    const main = pb.addFunction("main", 0, 16);
    // helper (maxRegs=4): allocates 5 temporary Boxes with gcEveryNAllocs=1
    const helper = pb.addFunction("helper", 0, 4);

    main
      .emitABx(OpCode.NEW_OBJ, 14, boxCls)
      .emitAsBx(OpCode.LOAD_INT_IMM, 15, 777)
      .emitABC(OpCode.SET_FIELD, 14, 0, 15)
      .emitABx(OpCode.CALL, 1, 1) // callee window [1..4], strictly below r14!
      .emitABC(OpCode.GET_FIELD, 0, 14, 0)
      .emitABC(OpCode.HALT, 0, 0, 0);

    helper
      .emitABx(OpCode.NEW_OBJ, 0, boxCls)
      .emitABx(OpCode.NEW_OBJ, 1, boxCls)
      .emitABx(OpCode.NEW_OBJ, 2, boxCls)
      .emitABx(OpCode.NEW_OBJ, 3, boxCls)
      .emitABx(OpCode.NEW_OBJ, 0, boxCls)
      .emitABC(OpCode.RET_VOID, 0, 0, 0);

    const vm = new RegisterVm(pb.build(), {
      heap: { gcEveryNAllocs: 1 },
    });
    const res = vm.runFast();

    expect(res.yield).toBe(VmYield.Halted);
    expect(res.returnValue?.num).toBe(777);
    expect(vm.heap.getStats().gcCycles).toBeGreaterThanOrEqual(5);
  });

  it("transitively revives tombstoned child objects on stepBack() in debug mode (#2)", () => {
    const pb = new ProgramBuilder();
    // Node { int val (0), Node next (1) }
    const nodeCls = pb.addClass("Node", [FieldKind.INT, FieldKind.REF]);
    const main = pb.addFunction("main", 0, 6);

    main
      .emitABx(OpCode.NEW_OBJ, 0, nodeCls) // obj1
      .emitABx(OpCode.NEW_OBJ, 1, nodeCls) // obj2
      .emitAsBx(OpCode.LOAD_INT_IMM, 2, 999)
      .emitABC(OpCode.SET_FIELD, 1, 0, 2) // obj2.val = 999
      .emitABC(OpCode.SET_FIELD, 0, 1, 1) // obj1.next = obj2
      .emitABC(OpCode.LOAD_NULL, 1, 0, 0) // drop direct ref to obj2
      .emitABC(OpCode.LOAD_NULL, 0, 0, 0) // drop obj1 -> obj1 & obj2 unreachable
      .emitABx(OpCode.NEW_OBJ, 3, nodeCls) // triggers GC (gcEveryNAllocs=1) -> tombstones obj1 & obj2
      .emitABC(OpCode.HALT, 3, 0, 0);

    // Note: debugTombstones is NOT explicitly passed; runDebug must enable it automatically!
    const vm = new RegisterVm(pb.build(), {
      heap: { gcEveryNAllocs: 1 },
    });
    const res = vm.runDebug();
    expect(res.yield).toBe(VmYield.Halted);
    expect(vm.heap.isDebugTombstonesEnabled).toBe(true);
    expect(vm.heap.getStats().tombstoneCount).toBeGreaterThanOrEqual(2);

    // Rewind 3 steps: HALT, NEW_OBJ(r3), LOAD_NULL(r0) -> r0 holds obj1 again!
    expect(vm.stepBack()).toBe(true);
    expect(vm.stepBack()).toBe(true);
    expect(vm.stepBack()).toBe(true);

    const obj1Id = vm.getRegister(0).num | 0;
    expect(obj1Id).toBeGreaterThan(0);
    const obj1 = vm.heap.get(obj1Id) as HeapObjectRecord | null;
    expect(obj1).not.toBeNull();
    const obj2Id = obj1!.fieldsNum[1]! | 0;
    expect(obj2Id).toBeGreaterThan(0);
    const obj2 = vm.heap.get(obj2Id) as HeapObjectRecord | null;
    expect(obj2).not.toBeNull();
    expect(obj2!.fieldsNum[0]! | 0).toBe(999);
  });

  it("traps InvalidFieldAccess when fieldIdx exceeds object's runtime class field count (#4)", () => {
    const pb = new ProgramBuilder();
    const smallCls = pb.addClass("Small", [FieldKind.INT]);
    pb.addClass("Big", [FieldKind.INT, FieldKind.INT, FieldKind.INT]);

    const mainGet = pb.addFunction("mainGet", 0, 4);
    mainGet
      .emitABx(OpCode.NEW_OBJ, 0, smallCls)
      .emitABC(OpCode.GET_FIELD, 1, 0, 2)
      .emitABC(OpCode.HALT, 1, 0, 0);

    const mainSet = pb.addFunction("mainSet", 0, 4);
    mainSet
      .emitABx(OpCode.NEW_OBJ, 0, smallCls)
      .emitAsBx(OpCode.LOAD_INT_IMM, 1, 55)
      .emitABC(OpCode.SET_FIELD, 0, 2, 1)
      .emitABC(OpCode.HALT, 1, 0, 0);

    const getProg = pb.setEntryFunction(0).build();
    expect(new RegisterVm(getProg).runFast().trap?.kind).toBe(VmTrapKind.InvalidFieldAccess);
    expect(new RegisterVm(getProg).runDebug().trap?.kind).toBe(VmTrapKind.InvalidFieldAccess);

    const setProg = pb.setEntryFunction(1).build();
    expect(new RegisterVm(setProg).runFast().trap?.kind).toBe(VmTrapKind.InvalidFieldAccess);
    expect(new RegisterVm(setProg).runDebug().trap?.kind).toBe(VmTrapKind.InvalidFieldAccess);
  });

  it("enforces maxHeapBytes OOM guard with zero leaked slots and retries GC for arrays in runDebug (#5)", () => {
    // 1. Huge double[] allocation traps OutOfMemoryError with 0 leaked slots
    const pbHuge = new ProgramBuilder();
    const cMaxInt = pbHuge.addIntConst(2_147_483_647);
    const mainHuge = pbHuge.addFunction("main", 0, 4);
    mainHuge
      .emitABx(OpCode.LOAD_CONST, 0, cMaxInt)
      .emitABC(OpCode.NEW_DOUBLE_ARRAY, 1, 0, 0)
      .emitABC(OpCode.HALT, 1, 0, 0);

    const vmHuge = new RegisterVm(pbHuge.build());
    const hugeRes = vmHuge.runFast();
    expect(hugeRes.yield).toBe(VmYield.Trapped);
    expect(hugeRes.trap?.kind).toBe(VmTrapKind.OutOfMemoryError);
    expect(vmHuge.heap.getStats().slotCount).toBe(0);
    expect(vmHuge.heap.getStats().liveObjects).toBe(0);
    expect(vmHuge.heap.getStats().allocatedBytes).toBe(0);

    // 2. runDebug array allocation succeeds after GC retry under tight byte quota
    const pbRetry = new ProgramBuilder();
    const mainRetry = pbRetry.addFunction("main", 0, 4);
    mainRetry
      .emitAsBx(OpCode.LOAD_INT_IMM, 0, 100) // 24 + 400 = 424 bytes
      .emitABC(OpCode.NEW_INT_ARRAY, 1, 0, 0)
      .emitABC(OpCode.LOAD_NULL, 1, 0, 0) // drop first array
      .emitABC(OpCode.NEW_INT_ARRAY, 2, 0, 0) // requires GC retry under 600-byte cap!
      .emitABC(OpCode.ARRAY_LEN, 3, 2, 0)
      .emitABC(OpCode.HALT, 3, 0, 0);

    const vmRetry = new RegisterVm(pbRetry.build(), {
      heap: { maxHeapBytes: 600 },
    });
    const retryRes = vmRetry.runDebug();
    expect(retryRes.yield).toBe(VmYield.Halted);
    expect(retryRes.returnValue?.num).toBe(100);
    expect(vmRetry.heap.getStats().gcCycles).toBeGreaterThanOrEqual(1);
  });

  it("stops stepBack() atomically at delta ringbuffer wraparound and validates constructor capacities (#6)", () => {
    const pb = new ProgramBuilder();
    const main = pb.addFunction("main", 0, 4);
    const loop = main.createLabel();
    const done = main.createLabel();
    main
      .emitAsBx(OpCode.LOAD_INT_IMM, 0, 0)
      .emitAsBx(OpCode.LOAD_INT_IMM, 1, 80);
    main.bindLabel(loop);
    main
      .emitCondJmp(OpCode.JMP_ILE, 1, 0, done)
      .emitAsBx(OpCode.IADD_IMM, 0, 1)
      .emitJmp(loop);
    main.bindLabel(done);
    main.emitABC(OpCode.HALT, 0, 0, 0);

    const prog = pb.build();

    // Constructor validation
    expect(() => new RegisterVm(prog, { maxCallDepth: 0 })).toThrow(RangeError);
    expect(() => new RegisterVm(prog, { registerCapacity: 2 })).toThrow(RangeError);

    // Small ringbuffer (64 entries) wraps around during ~240 steps
    const vm = new RegisterVm(prog, { deltaRingCapacity: 64 });
    const res = vm.runDebug();
    expect(res.yield).toBe(VmYield.Halted);
    expect(res.returnValue?.num).toBe(80);

    let rewoundSteps = 0;
    let prevR0 = vm.getRegister(0).num;
    while (vm.stepBack()) {
      rewoundSteps += 1;
      const currR0 = vm.getRegister(0).num;
      expect(currR0).toBeLessThanOrEqual(prevR0);
      expect(vm.currentPc).toBeGreaterThanOrEqual(0);
      expect(vm.currentPc).toBeLessThan(prog.functions[0]!.code.length);
      prevR0 = currR0;
    }

    expect(rewoundSteps).toBeGreaterThan(20);
    // Once stopped at the wraparound boundary, state remains consistent and stepBack stays false.
    const pcAtBoundary = vm.currentPc;
    const r0AtBoundary = vm.getRegister(0).num;
    expect(vm.stepBack()).toBe(false);
    expect(vm.currentPc).toBe(pcAtBoundary);
    expect(vm.getRegister(0).num).toBe(r0AtBoundary);
  });
});

import {
  FieldKind,
  OpCode,
  ProgramBuilder,
  type CompiledProgram,
} from "../bytecode/isa.js";
import {
  HeapRecordKind,
  RegisterVm,
  VmYield,
  type HeapIntArrayRecord,
} from "../vm/index.js";

export interface BenchmarkResult {
  readonly name: string;
  readonly elapsedMs: number;
  readonly opsExecuted: number;
  readonly opsPerSec: number;
  readonly verified: boolean;
  readonly gcCycles: number;
  readonly liveObjects: number;
}

function nowMs(): number {
  const perf = (globalThis as { performance?: { now?: () => number } }).performance;
  if (perf !== undefined && typeof perf.now === "function") {
    return perf.now();
  }
  return Date.now();
}

// ---------------------------------------------------------------------------
// Workload 1: Quicksort 10,000 ints (Deterministic LCG + Hoare Partition)
// ---------------------------------------------------------------------------

const QSORT_COUNT = 10_000;
const QSORT_SEED = 0x12345678;
const LCG_MUL = 1664525;
const LCG_INC = 1013904223;

function referenceQuicksortChecksums(count: number, initialSeed: number): {
  readonly sum: number;
  readonly xor: number;
} {
  let seed = initialSeed | 0;
  let sum = 0;
  let xor = 0;
  for (let i = 0; i < count; i++) {
    seed = (Math.imul(seed, LCG_MUL) + LCG_INC) | 0;
    sum = (sum + seed) | 0;
    xor = (xor ^ seed) | 0;
  }
  return { sum, xor };
}

export function buildQuicksortProgram(
  count = QSORT_COUNT,
  initialSeed = QSORT_SEED,
): CompiledProgram {
  const pb = new ProgramBuilder();
  const cCount = pb.addIntConst(count);
  const cSeed = pb.addIntConst(initialSeed);
  const cMul = pb.addIntConst(LCG_MUL);
  const cInc = pb.addIntConst(LCG_INC);

  // fn 0: main() -> returns ObjId of sorted int[]
  // r0=arr, r1=count, r2=i, r3=seed, r4=mul, r5=inc, r6..r8=call window
  const main = pb.addFunction("main", 0, 10);
  // fn 1: qsort(r0=arr, r1=lo, r2=hi)
  const qsort = pb.addFunction("qsort", 3, 14);

  // Build main
  main
    .emitABx(OpCode.LOAD_CONST, 1, cCount)
    .emitABC(OpCode.NEW_INT_ARRAY, 0, 1, 0)
    .emitAsBx(OpCode.LOAD_INT_IMM, 2, 0)
    .emitABx(OpCode.LOAD_CONST, 3, cSeed)
    .emitABx(OpCode.LOAD_CONST, 4, cMul)
    .emitABx(OpCode.LOAD_CONST, 5, cInc);

  const fillLoop = main.createLabel();
  const fillDone = main.createLabel();
  main.bindLabel(fillLoop);
  main.emitCondJmp(OpCode.JMP_ILE, 1, 2, fillDone); // if count <= i goto fillDone
  main
    .emitABC(OpCode.IMUL, 3, 3, 4)
    .emitABC(OpCode.IADD, 3, 3, 5)
    .emitABC(OpCode.IASTORE, 0, 2, 3)
    .emitAsBx(OpCode.IADD_IMM, 2, 1)
    .emitJmp(fillLoop);

  main.bindLabel(fillDone);
  // Call qsort(arr, 0, count - 1) using overlapping window at r6..r8
  main
    .emitABC(OpCode.MOV, 6, 0, 0)
    .emitAsBx(OpCode.LOAD_INT_IMM, 7, 0)
    .emitABC(OpCode.MOV, 8, 1, 0)
    .emitAsBx(OpCode.IADD_IMM, 8, -1)
    .emitABx(OpCode.CALL, 6, 1)
    .emitABC(OpCode.HALT, 0, 0, 0);

  // Build qsort(r0=arr, r1=lo, r2=hi)
  // r3=i, r4=j, r5=pivot, r6=tmpA, r7=tmpB, r8=one, r9..r11=recursive call window
  const retLabel = qsort.createLabel();
  const partLoop = qsort.createLabel();
  const scanLeft = qsort.createLabel();
  const scanLeftDone = qsort.createLabel();
  const scanRight = qsort.createLabel();
  const scanRightDone = qsort.createLabel();
  const afterSwap = qsort.createLabel();
  const skipLeftRec = qsort.createLabel();
  const skipRightRec = qsort.createLabel();

  qsort.emitCondJmp(OpCode.JMP_ILE, 2, 1, retLabel); // if hi <= lo return
  qsort
    .emitABC(OpCode.MOV, 3, 1, 0) // i = lo
    .emitABC(OpCode.MOV, 4, 2, 0) // j = hi
    .emitABC(OpCode.IADD, 6, 1, 2) // mid = (lo + hi) >>> 1
    .emitAsBx(OpCode.LOAD_INT_IMM, 8, 1)
    .emitABC(OpCode.IUSHR, 6, 6, 8)
    .emitABC(OpCode.IALOAD, 5, 0, 6); // pivot = arr[mid]

  qsort.bindLabel(partLoop);
  qsort.emitCondJmp(OpCode.JMP_ILT, 4, 3, afterSwap); // if j < i break

  // while (arr[i] < pivot) i++
  qsort.bindLabel(scanLeft);
  qsort
    .emitABC(OpCode.IALOAD, 6, 0, 3)
    .emitCondJmp(OpCode.JMP_ILE, 5, 6, scanLeftDone) // if pivot <= arr[i] stop
    .emitAsBx(OpCode.IADD_IMM, 3, 1)
    .emitJmp(scanLeft);
  qsort.bindLabel(scanLeftDone);

  // while (pivot < arr[j]) j--
  qsort.bindLabel(scanRight);
  qsort
    .emitABC(OpCode.IALOAD, 7, 0, 4)
    .emitCondJmp(OpCode.JMP_ILE, 7, 5, scanRightDone) // if arr[j] <= pivot stop
    .emitAsBx(OpCode.IADD_IMM, 4, -1)
    .emitJmp(scanRight);
  qsort.bindLabel(scanRightDone);

  // if (i <= j) { swap(arr[i], arr[j]); i++; j--; }
  qsort.emitCondJmp(OpCode.JMP_ILT, 4, 3, afterSwap); // if j < i break
  qsort
    .emitABC(OpCode.IASTORE, 0, 3, 7)
    .emitABC(OpCode.IASTORE, 0, 4, 6)
    .emitAsBx(OpCode.IADD_IMM, 3, 1)
    .emitAsBx(OpCode.IADD_IMM, 4, -1)
    .emitJmp(partLoop);

  qsort.bindLabel(afterSwap);
  // if (lo < j) qsort(arr, lo, j)
  qsort.emitCondJmp(OpCode.JMP_ILE, 4, 1, skipLeftRec);
  qsort
    .emitABC(OpCode.MOV, 9, 0, 0)
    .emitABC(OpCode.MOV, 10, 1, 0)
    .emitABC(OpCode.MOV, 11, 4, 0)
    .emitABx(OpCode.CALL, 9, 1);
  qsort.bindLabel(skipLeftRec);

  // if (i < hi) qsort(arr, i, hi)
  qsort.emitCondJmp(OpCode.JMP_ILE, 2, 3, skipRightRec);
  qsort
    .emitABC(OpCode.MOV, 9, 0, 0)
    .emitABC(OpCode.MOV, 10, 3, 0)
    .emitABC(OpCode.MOV, 11, 2, 0)
    .emitABx(OpCode.CALL, 9, 1);
  qsort.bindLabel(skipRightRec);

  qsort.bindLabel(retLabel);
  qsort.emitABC(OpCode.RET_VOID, 0, 0, 0);

  pb.setEntryFunction(0);
  return pb.build();
}

export function runQuicksortBenchmark(): BenchmarkResult {
  const program = buildQuicksortProgram(QSORT_COUNT, QSORT_SEED);
  const vm = new RegisterVm(program);

  const start = nowMs();
  const res = vm.runFast(100_000_000);
  const elapsedMs = Math.max(0.001, nowMs() - start);

  let verified = false;
  if (res.yield === VmYield.Halted && res.returnValue !== undefined) {
    const arrObjId = res.returnValue.num | 0;
    const rec = vm.heap.get(arrObjId) as HeapIntArrayRecord | null;
    if (rec !== null && rec.kind === HeapRecordKind.INT_ARRAY && rec.data.length === QSORT_COUNT) {
      const data = rec.data;
      let sorted = true;
      let sum = 0;
      let xor = 0;
      for (let i = 0; i < data.length; i++) {
        const v = data[i]!;
        if (i > 0 && data[i - 1]! > v) {
          sorted = false;
          break;
        }
        sum = (sum + v) | 0;
        xor = (xor ^ v) | 0;
      }
      const expected = referenceQuicksortChecksums(QSORT_COUNT, QSORT_SEED);
      verified = sorted && sum === expected.sum && xor === expected.xor;
    }
  }

  const stats = vm.heap.getStats();
  return {
    name: "Quicksort 10,000 ints",
    elapsedMs,
    opsExecuted: res.stepsExecuted,
    opsPerSec: (res.stepsExecuted / elapsedMs) * 1000,
    verified,
    gcCycles: stats.gcCycles,
    liveObjects: stats.liveObjects,
  };
}

// ---------------------------------------------------------------------------
// Workload 2: BinarySearchTree 5,000 Heap-Allocated Nodes + In-Order Checksum
// ---------------------------------------------------------------------------

const BST_COUNT = 5_000;
const BST_SEED = 0x51a7b3c9;

function referenceBstSum(count: number, initialSeed: number): number {
  let seed = initialSeed | 0;
  let sum = 0;
  for (let i = 0; i < count; i++) {
    seed = (Math.imul(seed, LCG_MUL) + LCG_INC) | 0;
    sum = (sum + seed) | 0;
  }
  return sum;
}

export function buildBstProgram(count = BST_COUNT, initialSeed = BST_SEED): CompiledProgram {
  const pb = new ProgramBuilder();
  // Class 0: Node { int key (0), Node left (1), Node right (2) }
  const nodeClass = pb.addClass("Node", [FieldKind.INT, FieldKind.REF, FieldKind.REF]);
  const cCount = pb.addIntConst(count);
  const cSeed = pb.addIntConst(initialSeed);
  const cMul = pb.addIntConst(LCG_MUL);
  const cInc = pb.addIntConst(LCG_INC);
  const cIntMin = pb.addIntConst(-2147483648);

  // fn 0: main() -> returns ObjId of int[4] state = [prevKey, visitedCount, sum, sortedOk]
  // r0=root, r1=count, r2=i, r3=seed, r4=mul, r5=inc, r6=newNode, r7=curr, r8=currKey, r9=child, r10=nullRef, r11=stateArr, r12..r13=call window
  const main = pb.addFunction("main", 0, 15);
  // fn 1: inorder(r0=node, r1=stateArr)
  const inorder = pb.addFunction("inorder", 2, 10);

  // Initialize root with first PRNG key
  main
    .emitABx(OpCode.LOAD_CONST, 1, cCount)
    .emitABx(OpCode.LOAD_CONST, 3, cSeed)
    .emitABx(OpCode.LOAD_CONST, 4, cMul)
    .emitABx(OpCode.LOAD_CONST, 5, cInc)
    .emitABC(OpCode.LOAD_NULL, 10, 0, 0)
    .emitABC(OpCode.IMUL, 3, 3, 4)
    .emitABC(OpCode.IADD, 3, 3, 5)
    .emitABx(OpCode.NEW_OBJ, 0, nodeClass)
    .emitABC(OpCode.SET_FIELD, 0, 0, 3)
    .emitAsBx(OpCode.LOAD_INT_IMM, 2, 1); // i = 1

  const insertOuter = main.createLabel();
  const insertDone = main.createLabel();
  const walkLoop = main.createLabel();
  const goRight = main.createLabel();
  const attachLeft = main.createLabel();
  const attachRight = main.createLabel();

  main.bindLabel(insertOuter);
  main.emitCondJmp(OpCode.JMP_ILE, 1, 2, insertDone); // if count <= i break
  main
    .emitABC(OpCode.IMUL, 3, 3, 4)
    .emitABC(OpCode.IADD, 3, 3, 5)
    .emitABx(OpCode.NEW_OBJ, 6, nodeClass)
    .emitABC(OpCode.SET_FIELD, 6, 0, 3)
    .emitABC(OpCode.MOV, 7, 0, 0); // curr = root

  main.bindLabel(walkLoop);
  main
    .emitABC(OpCode.GET_FIELD, 8, 7, 0) // currKey = curr.key
    .emitCondJmp(OpCode.JMP_ILE, 8, 3, goRight) // if currKey <= key -> go right
    .emitABC(OpCode.GET_FIELD, 9, 7, 1) // child = curr.left
    .emitCondJmp(OpCode.JMP_REF_EQ, 9, 10, attachLeft)
    .emitABC(OpCode.MOV, 7, 9, 0)
    .emitJmp(walkLoop);

  main.bindLabel(attachLeft);
  main
    .emitABC(OpCode.SET_FIELD, 7, 1, 6) // curr.left = newNode
    .emitAsBx(OpCode.IADD_IMM, 2, 1)
    .emitJmp(insertOuter);

  main.bindLabel(goRight);
  main
    .emitABC(OpCode.GET_FIELD, 9, 7, 2) // child = curr.right
    .emitCondJmp(OpCode.JMP_REF_EQ, 9, 10, attachRight)
    .emitABC(OpCode.MOV, 7, 9, 0)
    .emitJmp(walkLoop);

  main.bindLabel(attachRight);
  main
    .emitABC(OpCode.SET_FIELD, 7, 2, 6) // curr.right = newNode
    .emitAsBx(OpCode.IADD_IMM, 2, 1)
    .emitJmp(insertOuter);

  main.bindLabel(insertDone);
  // Allocate stateArr = new int[4]: [INT_MIN, 0, 0, 1]
  main
    .emitAsBx(OpCode.LOAD_INT_IMM, 6, 4)
    .emitABC(OpCode.NEW_INT_ARRAY, 11, 6, 0)
    .emitAsBx(OpCode.LOAD_INT_IMM, 7, 0)
    .emitABx(OpCode.LOAD_CONST, 8, cIntMin)
    .emitABC(OpCode.IASTORE, 11, 7, 8) // state[0] = INT_MIN
    .emitAsBx(OpCode.LOAD_INT_IMM, 7, 3)
    .emitAsBx(OpCode.LOAD_INT_IMM, 8, 1)
    .emitABC(OpCode.IASTORE, 11, 7, 8) // state[3] = 1 (sortedOk)
    .emitABC(OpCode.MOV, 12, 0, 0)
    .emitABC(OpCode.MOV, 13, 11, 0)
    .emitABx(OpCode.CALL, 12, 1)
    .emitABC(OpCode.HALT, 11, 0, 0);

  // fn 1: inorder(r0=node, r1=stateArr)
  // r2=nullRef, r3=idx, r4=val, r5=key, r6=zero, r7..r8=call window
  const inorderRet = inorder.createLabel();
  const orderOk = inorder.createLabel();

  inorder
    .emitABC(OpCode.LOAD_NULL, 2, 0, 0)
    .emitCondJmp(OpCode.JMP_REF_EQ, 0, 2, inorderRet)
    // inorder(node.left, stateArr)
    .emitABC(OpCode.GET_FIELD, 7, 0, 1)
    .emitABC(OpCode.MOV, 8, 1, 0)
    .emitABx(OpCode.CALL, 7, 1)
    // Visit node.key
    .emitABC(OpCode.GET_FIELD, 5, 0, 0)
    .emitAsBx(OpCode.LOAD_INT_IMM, 3, 0)
    .emitABC(OpCode.IALOAD, 4, 1, 3) // prevKey = state[0]
    .emitCondJmp(OpCode.JMP_ILE, 4, 5, orderOk) // if prevKey <= key ok
    .emitAsBx(OpCode.LOAD_INT_IMM, 3, 3)
    .emitAsBx(OpCode.LOAD_INT_IMM, 6, 0)
    .emitABC(OpCode.IASTORE, 1, 3, 6); // state[3] = 0

  inorder.bindLabel(orderOk);
  inorder
    .emitAsBx(OpCode.LOAD_INT_IMM, 3, 0)
    .emitABC(OpCode.IASTORE, 1, 3, 5) // state[0] = key
    .emitAsBx(OpCode.LOAD_INT_IMM, 3, 1)
    .emitABC(OpCode.IALOAD, 4, 1, 3)
    .emitAsBx(OpCode.IADD_IMM, 4, 1)
    .emitABC(OpCode.IASTORE, 1, 3, 4) // state[1] += 1
    .emitAsBx(OpCode.LOAD_INT_IMM, 3, 2)
    .emitABC(OpCode.IALOAD, 4, 1, 3)
    .emitABC(OpCode.IADD, 4, 4, 5)
    .emitABC(OpCode.IASTORE, 1, 3, 4) // state[2] = (state[2] + key) | 0
    // inorder(node.right, stateArr)
    .emitABC(OpCode.GET_FIELD, 7, 0, 2)
    .emitABC(OpCode.MOV, 8, 1, 0)
    .emitABx(OpCode.CALL, 7, 1);

  inorder.bindLabel(inorderRet);
  inorder.emitABC(OpCode.RET_VOID, 0, 0, 0);

  pb.setEntryFunction(0);
  return pb.build();
}

export function runBstBenchmark(): BenchmarkResult {
  const program = buildBstProgram(BST_COUNT, BST_SEED);
  const vm = new RegisterVm(program);

  const start = nowMs();
  const res = vm.runFast(100_000_000);
  const elapsedMs = Math.max(0.001, nowMs() - start);

  let verified = false;
  if (res.yield === VmYield.Halted && res.returnValue !== undefined) {
    const stateObjId = res.returnValue.num | 0;
    const rec = vm.heap.get(stateObjId) as HeapIntArrayRecord | null;
    if (rec !== null && rec.kind === HeapRecordKind.INT_ARRAY && rec.data.length === 4) {
      const visited = rec.data[1]!;
      const sum = rec.data[2]!;
      const sortedOk = rec.data[3]!;
      const expectedSum = referenceBstSum(BST_COUNT, BST_SEED);
      verified = visited === BST_COUNT && sortedOk === 1 && sum === expectedSum;
    }
  }

  const stats = vm.heap.getStats();
  return {
    name: "BinarySearchTree 5,000 nodes",
    elapsedMs,
    opsExecuted: res.stepsExecuted,
    opsPerSec: (res.stepsExecuted / elapsedMs) * 1000,
    verified,
    gcCycles: stats.gcCycles,
    liveObjects: stats.liveObjects,
  };
}

// ---------------------------------------------------------------------------
// Workload 3: 100-Sprite 60-Hz Loop (600 ticks = 10 simulated seconds)
// ---------------------------------------------------------------------------

const SPRITE_COUNT = 100;
const SPRITE_TICKS = 600;
const SPRITE_SIZE = 16.0;
const WORLD_MAX_X = 800.0 - SPRITE_SIZE; // 784.0
const WORLD_MAX_Y = 600.0 - SPRITE_SIZE; // 584.0

function referenceSpriteChecksum(spriteCount: number, ticks: number): number {
  const x = new Float64Array(spriteCount);
  const y = new Float64Array(spriteCount);
  const vx = new Float64Array(spriteCount);
  const vy = new Float64Array(spriteCount);

  for (let i = 0; i < spriteCount; i++) {
    x[i] = ((i * 73) % 760) | 0;
    y[i] = ((i * 137) % 560) | 0;
    vx[i] = ((i % 7) - 3) * 1.5 + 0.5;
    vy[i] = ((i % 5) - 2) * 1.5 - 0.5;
  }

  let overlaps = 0;
  for (let t = 0; t < ticks; t++) {
    for (let i = 0; i < spriteCount; i++) {
      let nx = x[i]! + vx[i]!;
      let ny = y[i]! + vy[i]!;
      let nvx = vx[i]!;
      let nvy = vy[i]!;
      if (nx < 0.0) {
        nx = 0.0;
        nvx = -nvx;
      }
      if (nx > WORLD_MAX_X) {
        nx = WORLD_MAX_X;
        nvx = -nvx;
      }
      if (ny < 0.0) {
        ny = 0.0;
        nvy = -nvy;
      }
      if (ny > WORLD_MAX_Y) {
        ny = WORLD_MAX_Y;
        nvy = -nvy;
      }
      x[i] = nx;
      y[i] = ny;
      vx[i] = nvx;
      vy[i] = nvy;
    }

    for (let i = 0; i < spriteCount; i++) {
      const ax = x[i]!;
      const ay = y[i]!;
      const ax2 = ax + SPRITE_SIZE;
      const ay2 = ay + SPRITE_SIZE;
      for (let j = i + 1; j < spriteCount; j++) {
        const bx = x[j]!;
        if (ax2 <= bx) continue;
        if (bx + SPRITE_SIZE <= ax) continue;
        const by = y[j]!;
        if (ay2 <= by) continue;
        if (by + SPRITE_SIZE <= ay) continue;
        overlaps = (overlaps + 1) | 0;
      }
    }
  }

  let posSum = 0.0;
  for (let i = 0; i < spriteCount; i++) {
    posSum += x[i]! + y[i]!;
  }
  return (overlaps ^ (Math.trunc(posSum) | 0)) | 0;
}

export function buildSpriteLoopProgram(
  spriteCount = SPRITE_COUNT,
  ticks = SPRITE_TICKS,
): CompiledProgram {
  const pb = new ProgramBuilder();
  // Class 0: Sprite { double x (0), double y (1), double vx (2), double vy (3) }
  const spriteClass = pb.addClass("Sprite", [
    FieldKind.DOUBLE,
    FieldKind.DOUBLE,
    FieldKind.DOUBLE,
    FieldKind.DOUBLE,
  ]);

  const cN = pb.addIntConst(spriteCount);
  const cTicks = pb.addIntConst(ticks);
  const cZero = pb.addDoubleConst(0.0);
  const cMaxX = pb.addDoubleConst(WORLD_MAX_X);
  const cMaxY = pb.addDoubleConst(WORLD_MAX_Y);
  const cSize = pb.addDoubleConst(SPRITE_SIZE);
  const cOneHalf = pb.addDoubleConst(1.5);
  const cHalf = pb.addDoubleConst(0.5);

  // fn 0: main() -> returns int checksum
  const main = pb.addFunction("main", 0, 26);
  // fn 1: initSprites(r0=arr, r1=n)
  const initFn = pb.addFunction("initSprites", 2, 16);
  // fn 2: stepPhysics(r0=arr, r1=n)
  const physFn = pb.addFunction("stepPhysics", 2, 14);
  // fn 3: countOverlaps(r0=arr, r1=n) -> int
  const aabbFn = pb.addFunction("countOverlaps", 2, 18);

  // --- initSprites(r0=arr, r1=n) ---
  // r2=i, r3=sp, r4=tmpInt, r5=tmpMod, r6=d1, r7=d2, r8=1.5, r9=0.5
  initFn
    .emitAsBx(OpCode.LOAD_INT_IMM, 2, 0)
    .emitABx(OpCode.LOAD_CONST, 8, cOneHalf)
    .emitABx(OpCode.LOAD_CONST, 9, cHalf);
  const initLoop = initFn.createLabel();
  const initDone = initFn.createLabel();
  initFn.bindLabel(initLoop);
  initFn.emitCondJmp(OpCode.JMP_ILE, 1, 2, initDone);
  initFn
    .emitABx(OpCode.NEW_OBJ, 3, spriteClass)
    // x = (i * 73) % 760
    .emitAsBx(OpCode.LOAD_INT_IMM, 4, 73)
    .emitABC(OpCode.IMUL, 4, 2, 4)
    .emitAsBx(OpCode.LOAD_INT_IMM, 5, 760)
    .emitABC(OpCode.IREM, 4, 4, 5)
    .emitABC(OpCode.I2D, 6, 4, 0)
    .emitABC(OpCode.SET_FIELD, 3, 0, 6)
    // y = (i * 137) % 560
    .emitAsBx(OpCode.LOAD_INT_IMM, 4, 137)
    .emitABC(OpCode.IMUL, 4, 2, 4)
    .emitAsBx(OpCode.LOAD_INT_IMM, 5, 560)
    .emitABC(OpCode.IREM, 4, 4, 5)
    .emitABC(OpCode.I2D, 6, 4, 0)
    .emitABC(OpCode.SET_FIELD, 3, 1, 6)
    // vx = ((i % 7) - 3) * 1.5 + 0.5
    .emitAsBx(OpCode.LOAD_INT_IMM, 5, 7)
    .emitABC(OpCode.IREM, 4, 2, 5)
    .emitAsBx(OpCode.IADD_IMM, 4, -3)
    .emitABC(OpCode.I2D, 6, 4, 0)
    .emitABC(OpCode.DMUL, 6, 6, 8)
    .emitABC(OpCode.DADD, 6, 6, 9)
    .emitABC(OpCode.SET_FIELD, 3, 2, 6)
    // vy = ((i % 5) - 2) * 1.5 - 0.5
    .emitAsBx(OpCode.LOAD_INT_IMM, 5, 5)
    .emitABC(OpCode.IREM, 4, 2, 5)
    .emitAsBx(OpCode.IADD_IMM, 4, -2)
    .emitABC(OpCode.I2D, 6, 4, 0)
    .emitABC(OpCode.DMUL, 6, 6, 8)
    .emitABC(OpCode.DSUB, 6, 6, 9)
    .emitABC(OpCode.SET_FIELD, 3, 3, 6)
    // arr[i] = sp
    .emitABC(OpCode.AASTORE, 0, 2, 3)
    .emitAsBx(OpCode.IADD_IMM, 2, 1)
    .emitJmp(initLoop);
  initFn.bindLabel(initDone);
  initFn.emitABC(OpCode.RET_VOID, 0, 0, 0);

  // --- stepPhysics(r0=arr, r1=n) ---
  // r2=i, r3=sp, r4=x, r5=y, r6=vx, r7=vy, r8=0.0, r9=maxX, r10=maxY
  physFn
    .emitAsBx(OpCode.LOAD_INT_IMM, 2, 0)
    .emitABx(OpCode.LOAD_CONST, 8, cZero)
    .emitABx(OpCode.LOAD_CONST, 9, cMaxX)
    .emitABx(OpCode.LOAD_CONST, 10, cMaxY);
  const physLoop = physFn.createLabel();
  const physDone = physFn.createLabel();
  const chkMaxX = physFn.createLabel();
  const chkMinY = physFn.createLabel();
  const chkMaxY = physFn.createLabel();
  const storeSp = physFn.createLabel();

  physFn.bindLabel(physLoop);
  physFn.emitCondJmp(OpCode.JMP_ILE, 1, 2, physDone);
  physFn
    .emitABC(OpCode.AALOAD, 3, 0, 2)
    .emitABC(OpCode.GET_FIELD, 4, 3, 0)
    .emitABC(OpCode.GET_FIELD, 5, 3, 1)
    .emitABC(OpCode.GET_FIELD, 6, 3, 2)
    .emitABC(OpCode.GET_FIELD, 7, 3, 3)
    .emitABC(OpCode.DADD, 4, 4, 6)
    .emitABC(OpCode.DADD, 5, 5, 7)
    // if (x < 0.0) { x = 0.0; vx = -vx; }
    .emitCondJmp(OpCode.JMP_DLE, 8, 4, chkMaxX) // if 0.0 <= x skip
    .emitABC(OpCode.MOV, 4, 8, 0)
    .emitABC(OpCode.DNEG, 6, 6, 0);

  physFn.bindLabel(chkMaxX);
  // if (x > maxX) { x = maxX; vx = -vx; }
  physFn
    .emitCondJmp(OpCode.JMP_DLE, 4, 9, chkMinY) // if x <= maxX skip
    .emitABC(OpCode.MOV, 4, 9, 0)
    .emitABC(OpCode.DNEG, 6, 6, 0);

  physFn.bindLabel(chkMinY);
  // if (y < 0.0) { y = 0.0; vy = -vy; }
  physFn
    .emitCondJmp(OpCode.JMP_DLE, 8, 5, chkMaxY) // if 0.0 <= y skip
    .emitABC(OpCode.MOV, 5, 8, 0)
    .emitABC(OpCode.DNEG, 7, 7, 0);

  physFn.bindLabel(chkMaxY);
  // if (y > maxY) { y = maxY; vy = -vy; }
  physFn
    .emitCondJmp(OpCode.JMP_DLE, 5, 10, storeSp) // if y <= maxY skip
    .emitABC(OpCode.MOV, 5, 10, 0)
    .emitABC(OpCode.DNEG, 7, 7, 0);

  physFn.bindLabel(storeSp);
  physFn
    .emitABC(OpCode.SET_FIELD, 3, 0, 4)
    .emitABC(OpCode.SET_FIELD, 3, 1, 5)
    .emitABC(OpCode.SET_FIELD, 3, 2, 6)
    .emitABC(OpCode.SET_FIELD, 3, 3, 7)
    .emitAsBx(OpCode.IADD_IMM, 2, 1)
    .emitJmp(physLoop);

  physFn.bindLabel(physDone);
  physFn.emitABC(OpCode.RET_VOID, 0, 0, 0);

  // --- countOverlaps(r0=arr, r1=n) -> int ---
  // r2=overlaps, r3=i, r4=j, r5=spA, r6=spB, r7=ax, r8=ay, r9=ax2, r10=ay2, r11=bx, r12=by, r13=tmp, r14=size
  aabbFn
    .emitAsBx(OpCode.LOAD_INT_IMM, 2, 0)
    .emitAsBx(OpCode.LOAD_INT_IMM, 3, 0)
    .emitABx(OpCode.LOAD_CONST, 14, cSize);
  const outerLoop = aabbFn.createLabel();
  const outerDone = aabbFn.createLabel();
  const innerLoop = aabbFn.createLabel();
  const innerNext = aabbFn.createLabel();
  const innerDone = aabbFn.createLabel();

  aabbFn.bindLabel(outerLoop);
  aabbFn.emitCondJmp(OpCode.JMP_ILE, 1, 3, outerDone);
  aabbFn
    .emitABC(OpCode.AALOAD, 5, 0, 3)
    .emitABC(OpCode.GET_FIELD, 7, 5, 0)
    .emitABC(OpCode.GET_FIELD, 8, 5, 1)
    .emitABC(OpCode.DADD, 9, 7, 14) // ax2 = ax + 16
    .emitABC(OpCode.DADD, 10, 8, 14) // ay2 = ay + 16
    .emitABC(OpCode.MOV, 4, 3, 0)
    .emitAsBx(OpCode.IADD_IMM, 4, 1); // j = i + 1

  aabbFn.bindLabel(innerLoop);
  aabbFn.emitCondJmp(OpCode.JMP_ILE, 1, 4, innerDone);
  aabbFn
    .emitABC(OpCode.AALOAD, 6, 0, 4)
    .emitABC(OpCode.GET_FIELD, 11, 6, 0) // bx
    .emitCondJmp(OpCode.JMP_DLE, 9, 11, innerNext) // if ax2 <= bx skip
    .emitABC(OpCode.DADD, 13, 11, 14) // bx + 16
    .emitCondJmp(OpCode.JMP_DLE, 13, 7, innerNext) // if bx + 16 <= ax skip
    .emitABC(OpCode.GET_FIELD, 12, 6, 1) // by
    .emitCondJmp(OpCode.JMP_DLE, 10, 12, innerNext) // if ay2 <= by skip
    .emitABC(OpCode.DADD, 13, 12, 14) // by + 16
    .emitCondJmp(OpCode.JMP_DLE, 13, 8, innerNext) // if by + 16 <= ay skip
    .emitAsBx(OpCode.IADD_IMM, 2, 1); // overlaps++

  aabbFn.bindLabel(innerNext);
  aabbFn.emitAsBx(OpCode.IADD_IMM, 4, 1).emitJmp(innerLoop);

  aabbFn.bindLabel(innerDone);
  aabbFn.emitAsBx(OpCode.IADD_IMM, 3, 1).emitJmp(outerLoop);

  aabbFn.bindLabel(outerDone);
  aabbFn.emitABC(OpCode.RET, 2, 0, 0);

  // --- main() ---
  // r0=arr, r1=n, r2=ticks, r3=t, r4=totalOverlaps, r5=posSum, r6=i, r7=sp, r8=dx, r9=dy, r10..r11=call window
  main
    .emitABx(OpCode.LOAD_CONST, 1, cN)
    .emitABx(OpCode.LOAD_CONST, 2, cTicks)
    .emitABC(OpCode.NEW_REF_ARRAY, 0, 1, 0)
    // initSprites(arr, n)
    .emitABC(OpCode.MOV, 10, 0, 0)
    .emitABC(OpCode.MOV, 11, 1, 0)
    .emitABx(OpCode.CALL, 10, 1)
    .emitAsBx(OpCode.LOAD_INT_IMM, 3, 0)
    .emitAsBx(OpCode.LOAD_INT_IMM, 4, 0);

  const tickLoop = main.createLabel();
  const tickDone = main.createLabel();
  main.bindLabel(tickLoop);
  main.emitCondJmp(OpCode.JMP_ILE, 2, 3, tickDone);
  main
    // stepPhysics(arr, n)
    .emitABC(OpCode.MOV, 10, 0, 0)
    .emitABC(OpCode.MOV, 11, 1, 0)
    .emitABx(OpCode.CALL, 10, 2)
    // totalOverlaps += countOverlaps(arr, n)
    .emitABC(OpCode.MOV, 10, 0, 0)
    .emitABC(OpCode.MOV, 11, 1, 0)
    .emitABx(OpCode.CALL, 10, 3)
    .emitABC(OpCode.IADD, 4, 4, 10)
    .emitAsBx(OpCode.IADD_IMM, 3, 1)
    .emitJmp(tickLoop);

  main.bindLabel(tickDone);
  // Sum all x + y into posSum
  main
    .emitABx(OpCode.LOAD_CONST, 5, cZero)
    .emitAsBx(OpCode.LOAD_INT_IMM, 6, 0);
  const sumLoop = main.createLabel();
  const sumDone = main.createLabel();
  main.bindLabel(sumLoop);
  main.emitCondJmp(OpCode.JMP_ILE, 1, 6, sumDone);
  main
    .emitABC(OpCode.AALOAD, 7, 0, 6)
    .emitABC(OpCode.GET_FIELD, 8, 7, 0)
    .emitABC(OpCode.GET_FIELD, 9, 7, 1)
    .emitABC(OpCode.DADD, 8, 8, 9)
    .emitABC(OpCode.DADD, 5, 5, 8)
    .emitAsBx(OpCode.IADD_IMM, 6, 1)
    .emitJmp(sumLoop);

  main.bindLabel(sumDone);
  main
    .emitABC(OpCode.D2I, 8, 5, 0)
    .emitABC(OpCode.IXOR, 4, 4, 8)
    .emitABC(OpCode.HALT, 4, 0, 0);

  pb.setEntryFunction(0);
  return pb.build();
}

export function runSpriteLoopBenchmark(): BenchmarkResult {
  const program = buildSpriteLoopProgram(SPRITE_COUNT, SPRITE_TICKS);
  const vm = new RegisterVm(program);

  const start = nowMs();
  const res = vm.runFast(200_000_000);
  const elapsedMs = Math.max(0.001, nowMs() - start);

  const expected = referenceSpriteChecksum(SPRITE_COUNT, SPRITE_TICKS);
  const actual =
    res.yield === VmYield.Halted && res.returnValue !== undefined
      ? res.returnValue.num | 0
      : Number.NaN;

  const stats = vm.heap.getStats();
  return {
    name: "100-Sprite 60-Hz Loop (600 ticks)",
    elapsedMs,
    opsExecuted: res.stepsExecuted,
    opsPerSec: (res.stepsExecuted / elapsedMs) * 1000,
    verified: res.yield === VmYield.Halted && actual === expected,
    gcCycles: stats.gcCycles,
    liveObjects: stats.liveObjects,
  };
}

/**
 * Runs all 3 Week-2 Hardware Benchmark Gate workloads.
 * Zero `node:*` imports and zero DOM assumptions — runs identically in Node 26
 * (including `--permission --disallow-code-generation-from-strings --no-experimental-sqlite`)
 * and in Safari on a school iPad.
 */
export function runWeek2Benchmarks(): BenchmarkResult[] {
  return [
    runQuicksortBenchmark(),
    runBstBenchmark(),
    runSpriteLoopBenchmark(),
  ];
}

// Direct CLI execution support without importing `node:*` modules.
const maybeProcess = (
  globalThis as {
    process?: {
      argv?: readonly string[];
      exitCode?: number;
    };
  }
).process;

if (
  maybeProcess !== undefined &&
  Array.isArray(maybeProcess.argv) &&
  typeof maybeProcess.argv[1] === "string" &&
  import.meta.url.endsWith(maybeProcess.argv[1].replace(/\\/g, "/"))
) {
  const results = runWeek2Benchmarks();
  console.log(JSON.stringify(results));
  if (!results.every((r) => r.verified)) {
    maybeProcess.exitCode = 1;
  }
}

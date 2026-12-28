export {
  ArrayElementCode,
  CODED_ARRAY_TAG_BASE,
  NULL_OBJ_ID,
  HeapRecordKind,
  buildClassLayouts,
  HeapArena,
} from "./heap-arena.js";

export type {
  ObjId,
  HeapRecordKindValue,
  HeapObjectRecord,
  HeapIntArrayRecord,
  HeapDoubleArrayRecord,
  HeapRefArrayRecord,
  HeapRecord,
  HeapArenaOptions,
  HeapStats,
  ClassLayout,
} from "./heap-arena.js";

export {
  VmYield,
  VmTrapKind,
  VmReentrancyError,
  RegisterVm,
  OUT_OF_MEMORY_MESSAGE,
} from "./register-vm.js";

export type {
  VmYieldKind,
  VmTrapKindValue,
  VmTrap,
  VmCodePosition,
  VmExceptionSupport,
  VmValueSnapshot,
  VmRunResult,
  HostCallContext,
  HostCallReturn,
  HostFunction,
  RegisterVmOptions,
} from "./register-vm.js";

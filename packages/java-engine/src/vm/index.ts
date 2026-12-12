export {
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
} from "./register-vm.js";

export type {
  VmYieldKind,
  VmTrapKindValue,
  VmTrap,
  VmValueSnapshot,
  VmRunResult,
  HostCallContext,
  HostCallReturn,
  HostFunction,
  RegisterVmOptions,
} from "./register-vm.js";

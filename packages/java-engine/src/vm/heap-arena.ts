import {
  FieldKind,
  ValueTag,
  type ClassDescriptor,
  type FieldKindValue,
} from "../bytecode/isa.js";

/**
 * Stable handle into `HeapArena`. `0` is canonically Java `null`; valid heap
 * object IDs are strictly `>= 1`.
 */
export type ObjId = number;

export const NULL_OBJ_ID: ObjId = 0;

const OBJECT_HEADER_BYTES = 32;
const ARRAY_HEADER_BYTES = 24;
const DEFAULT_MAX_HEAP_BYTES = 64 * 1024 * 1024; // 64 MiB

export const HeapRecordKind = {
  OBJECT: 0,
  INT_ARRAY: 1,
  DOUBLE_ARRAY: 2,
  REF_ARRAY: 3,
  LONG_ARRAY: 4,
} as const;

export type HeapRecordKindValue =
  (typeof HeapRecordKind)[keyof typeof HeapRecordKind];

export interface HeapObjectRecord {
  readonly kind: typeof HeapRecordKind.OBJECT;
  readonly objId: ObjId;
  readonly classId: number;
  readonly byteSize: number;
  readonly fieldsNum: Float64Array;
  readonly fieldsLong: BigInt64Array | null;
  /** Per-field `ValueTag` (`ValueTag.REF` vs primitive tags) for exact GC tracing. */
  readonly fieldsTag: Uint8Array;
  /** Precomputed indices of `REF` fields for fast GC traversal. */
  readonly refFieldIndices: Int32Array;
  markEpoch: number;
  tombstone: boolean;
}

/**
 * What an `INT_ARRAY` or `REF_ARRAY` holds, so that `instanceof` can tell a `char[]` from an
 * `int[]`. The compiler numbers further reference types from `FIRST_OTHER` up to 255.
 */
export const ArrayElementCode = {
  /** `int` or not specified. */
  PLAIN: 0,
  CHAR: 1,
  BOOLEAN: 2,
  STRING: 3,
  BYTE: 4,
  SHORT: 5,
  FIRST_OTHER: 6,
} as const;

export interface HeapIntArrayRecord {
  readonly kind: typeof HeapRecordKind.INT_ARRAY;
  readonly objId: ObjId;
  /** See `ArrayElementCode`. */
  readonly elementCode: number;
  readonly byteSize: number;
  readonly data: Int32Array;
  markEpoch: number;
  tombstone: boolean;
}

export interface HeapDoubleArrayRecord {
  readonly kind: typeof HeapRecordKind.DOUBLE_ARRAY;
  readonly objId: ObjId;
  readonly byteSize: number;
  readonly data: Float64Array;
  markEpoch: number;
  tombstone: boolean;
}

export interface HeapRefArrayRecord {
  readonly kind: typeof HeapRecordKind.REF_ARRAY;
  readonly objId: ObjId;
  /** See `ArrayElementCode`. */
  readonly elementCode: number;
  readonly byteSize: number;
  readonly data: Int32Array;
  markEpoch: number;
  tombstone: boolean;
}

export interface HeapLongArrayRecord {
  readonly kind: typeof HeapRecordKind.LONG_ARRAY;
  readonly objId: ObjId;
  readonly byteSize: number;
  readonly data: BigInt64Array;
  markEpoch: number;
  tombstone: boolean;
}

export type HeapRecord =
  | HeapObjectRecord
  | HeapIntArrayRecord
  | HeapDoubleArrayRecord
  | HeapRefArrayRecord
  | HeapLongArrayRecord;

/** First tag of arrays with an element code; the tags of objects follow behind all of them. */
export const CODED_ARRAY_TAG_BASE = 100;
export const OBJECT_TAG_BASE = 1000;

/** Result of `GET_HEAP_TAG`: `0` for null, below `OBJECT_TAG_BASE` for arrays. */
export function heapTagOf(rec: HeapRecord | null): number {
  if (rec === null) return 0;
  switch (rec.kind) {
    case HeapRecordKind.OBJECT:
      return OBJECT_TAG_BASE + rec.classId;
    case HeapRecordKind.LONG_ARRAY:
      return 2;
    case HeapRecordKind.DOUBLE_ARRAY:
      return 3;
    default:
      if (rec.elementCode !== ArrayElementCode.PLAIN) return CODED_ARRAY_TAG_BASE + rec.elementCode;
      return rec.kind === HeapRecordKind.INT_ARRAY ? 1 : 4;
  }
}

export interface HeapArenaOptions {
  /**
   * When `> 0`, signals the VM to run a safepoint Mark-Sweep GC every `N`
   * allocations (e.g. `10` for GC stress testing). `0` disables periodic
   * allocation-count triggering (GC still runs if capacity threshold is hit).
   */
  readonly gcEveryNAllocs?: number;
  /** Hard cap on simultaneously live heap objects (default: 500_000). */
  readonly maxHeapObjects?: number;
  /** Hard cap on live allocated heap bytes (default: 64 MiB). */
  readonly maxHeapBytes?: number;
  /**
   * When `true` (debug mode), unreachable objects are marked as tombstones
   * instead of being immediately overwritten, enabling Pointer-Incident Camera
   * inspection and exact `stepBack()` restoration.
   */
  readonly debugTombstones?: boolean;
}

export interface HeapStats {
  readonly liveObjects: number;
  readonly allocatedBytes: number;
  readonly totalAllocations: number;
  readonly gcCycles: number;
  readonly totalReclaimed: number;
  readonly tombstoneCount: number;
  readonly slotCount: number;
}

export interface ClassLayout {
  readonly classId: number;
  readonly fieldCount: number;
  readonly hasLongFields: boolean;
  readonly byteSize: number;
  readonly initialTags: Uint8Array;
  readonly refFieldIndices: Int32Array;
}

function fieldKindToValueTag(kind: FieldKindValue): number {
  switch (kind) {
    case FieldKind.INT:
      return ValueTag.INT;
    case FieldKind.LONG:
      return ValueTag.LONG;
    case FieldKind.DOUBLE:
      return ValueTag.DOUBLE;
    case FieldKind.REF:
      return ValueTag.REF;
  }
}

export function buildClassLayouts(classes: readonly ClassDescriptor[]): readonly ClassLayout[] {
  return classes.map((cls) => {
    const fieldCount = cls.fieldKinds.length;
    const initialTags = new Uint8Array(fieldCount);
    const refIndices: number[] = [];
    let hasLongFields = false;

    for (let i = 0; i < fieldCount; i++) {
      const fk = cls.fieldKinds[i]!;
      initialTags[i] = fieldKindToValueTag(fk);
      if (fk === FieldKind.LONG) {
        hasLongFields = true;
      } else if (fk === FieldKind.REF) {
        refIndices.push(i);
      }
    }

    const byteSize =
      OBJECT_HEADER_BYTES +
      fieldCount * 8 +
      (hasLongFields ? fieldCount * 8 : 0) +
      fieldCount;

    return {
      classId: cls.id,
      fieldCount,
      hasLongFields,
      byteSize,
      initialTags,
      refFieldIndices: Int32Array.from(refIndices),
    };
  });
}

/**
 * Non-moving object & array arena with stable `ObjId` handles (`0 === null`),
 * freelist recycling, byte + object OOM quotas, iterative Mark-Sweep GC (zero
 * JS recursion), and delayed-sweep tombstones with transitive revival for
 * debug/time-travel mode.
 */
export class HeapArena {
  /** Slot 0 is permanently `null` (`NULL_OBJ_ID`). */
  private readonly slots: (HeapRecord | null)[] = [null];
  private readonly freeList: number[] = [];
  private readonly worklist: number[] = [];

  private readonly gcEveryNAllocs: number;
  private readonly maxHeapObjects: number;
  private readonly maxHeapBytes: number;
  private debugTombstones: boolean;

  private liveObjects = 0;
  private allocatedBytes = 0;
  private totalAllocations = 0;
  private allocsSinceLastGc = 0;
  private gcCycles = 0;
  private totalReclaimed = 0;
  private tombstoneCount = 0;
  private markEpoch = 0;

  constructor(options: HeapArenaOptions = {}) {
    this.gcEveryNAllocs = options.gcEveryNAllocs ?? 0;
    this.maxHeapObjects = options.maxHeapObjects ?? 500_000;
    this.maxHeapBytes = options.maxHeapBytes ?? DEFAULT_MAX_HEAP_BYTES;
    this.debugTombstones = options.debugTombstones ?? false;
  }

  get isDebugTombstonesEnabled(): boolean {
    return this.debugTombstones;
  }

  /**
   * Enables or disables delayed-sweep tombstone mode. `RegisterVm` enables this
   * automatically in debug/time-travel mode so delta ringbuffer references are
   * never aliased by recycled slots.
   */
  setDebugTombstones(enabled: boolean): void {
    this.debugTombstones = enabled;
  }

  private canAllocate(byteSize: number): boolean {
    if (this.liveObjects >= this.maxHeapObjects) {
      return false;
    }
    if (!Number.isFinite(byteSize) || byteSize < 0 || this.allocatedBytes + byteSize > this.maxHeapBytes) {
      return false;
    }
    return true;
  }

  private commitSlot(byteSize: number): ObjId {
    let id: ObjId;
    if (this.freeList.length > 0) {
      id = this.freeList.pop()!;
    } else {
      id = this.slots.length;
      this.slots.push(null);
    }
    this.liveObjects += 1;
    this.allocatedBytes += byteSize;
    this.totalAllocations += 1;
    this.allocsSinceLastGc += 1;
    return id;
  }

  shouldCollect(): boolean {
    return this.gcEveryNAllocs > 0 && this.allocsSinceLastGc >= this.gcEveryNAllocs;
  }

  allocObject(layout: ClassLayout): HeapObjectRecord | null {
    const byteSize = layout.byteSize;
    if (!this.canAllocate(byteSize)) {
      return null;
    }

    let fieldsNum: Float64Array;
    let fieldsLong: BigInt64Array | null;
    let fieldsTag: Uint8Array;
    try {
      fieldsNum = new Float64Array(layout.fieldCount);
      fieldsLong = layout.hasLongFields ? new BigInt64Array(layout.fieldCount) : null;
      fieldsTag = new Uint8Array(layout.initialTags);
    } catch {
      return null;
    }

    const id = this.commitSlot(byteSize);
    const rec: HeapObjectRecord = {
      kind: HeapRecordKind.OBJECT,
      objId: id,
      classId: layout.classId,
      byteSize,
      fieldsNum,
      fieldsLong,
      fieldsTag,
      refFieldIndices: layout.refFieldIndices,
      markEpoch: this.markEpoch,
      tombstone: false,
    };
    this.slots[id] = rec;
    return rec;
  }

  allocIntArray(length: number, elementCode: number = ArrayElementCode.PLAIN): HeapIntArrayRecord | null {
    if (length < 0) {
      return null;
    }
    const byteSize = ARRAY_HEADER_BYTES + length * 4;
    if (!this.canAllocate(byteSize)) {
      return null;
    }

    let data: Int32Array;
    try {
      data = new Int32Array(length);
    } catch {
      return null;
    }

    const id = this.commitSlot(byteSize);
    const rec: HeapIntArrayRecord = {
      kind: HeapRecordKind.INT_ARRAY,
      objId: id,
      elementCode,
      byteSize,
      data,
      markEpoch: this.markEpoch,
      tombstone: false,
    };
    this.slots[id] = rec;
    return rec;
  }

  allocDoubleArray(length: number): HeapDoubleArrayRecord | null {
    if (length < 0) {
      return null;
    }
    const byteSize = ARRAY_HEADER_BYTES + length * 8;
    if (!this.canAllocate(byteSize)) {
      return null;
    }

    let data: Float64Array;
    try {
      data = new Float64Array(length);
    } catch {
      return null;
    }

    const id = this.commitSlot(byteSize);
    const rec: HeapDoubleArrayRecord = {
      kind: HeapRecordKind.DOUBLE_ARRAY,
      objId: id,
      byteSize,
      data,
      markEpoch: this.markEpoch,
      tombstone: false,
    };
    this.slots[id] = rec;
    return rec;
  }

  allocRefArray(length: number, elementCode: number = ArrayElementCode.PLAIN): HeapRefArrayRecord | null {
    if (length < 0) {
      return null;
    }
    const byteSize = ARRAY_HEADER_BYTES + length * 4;
    if (!this.canAllocate(byteSize)) {
      return null;
    }

    let data: Int32Array;
    try {
      data = new Int32Array(length);
    } catch {
      return null;
    }

    const id = this.commitSlot(byteSize);
    const rec: HeapRefArrayRecord = {
      kind: HeapRecordKind.REF_ARRAY,
      objId: id,
      elementCode,
      byteSize,
      data,
      markEpoch: this.markEpoch,
      tombstone: false,
    };
    this.slots[id] = rec;
    return rec;
  }

  allocLongArray(length: number): HeapLongArrayRecord | null {
    if (length < 0) {
      return null;
    }
    const byteSize = ARRAY_HEADER_BYTES + length * 8;
    if (!this.canAllocate(byteSize)) {
      return null;
    }

    let data: BigInt64Array;
    try {
      data = new BigInt64Array(length);
    } catch {
      return null;
    }

    const id = this.commitSlot(byteSize);
    const rec: HeapLongArrayRecord = {
      kind: HeapRecordKind.LONG_ARRAY,
      objId: id,
      byteSize,
      data,
      markEpoch: this.markEpoch,
      tombstone: false,
    };
    this.slots[id] = rec;
    return rec;
  }

  get(id: ObjId): HeapRecord | null {
    if (id <= 0 || id >= this.slots.length) {
      return null;
    }
    const rec = this.slots[id];
    if (rec === undefined || rec === null || rec.tombstone) {
      return null;
    }
    return rec;
  }

  /**
   * Returns a record even if it is currently marked as a debug tombstone
   * (used by time-travel `stepBack` and the Pointer-Incident Camera).
   */
  getIncludingTombstone(id: ObjId): HeapRecord | null {
    if (id <= 0 || id >= this.slots.length) {
      return null;
    }
    return this.slots[id] ?? null;
  }

  /**
   * Iteratively revives a tombstoned record AND transitively revives all
   * tombstoned child objects/arrays reachable from it via `refFieldIndices`
   * and `REF_ARRAY.data` (explicit worklist, zero JS recursion, cycle-safe).
   */
  reviveTombstone(id: ObjId): number {
    if (id <= 0 || id >= this.slots.length) {
      return 0;
    }
    const start = this.slots[id];
    if (start === undefined || start === null) {
      return 0;
    }

    const worklist = this.worklist;
    worklist.length = 0;

    let revived = 0;
    if (start.tombstone) {
      start.tombstone = false;
      this.tombstoneCount -= 1;
      this.liveObjects += 1;
      this.allocatedBytes += start.byteSize;
      revived += 1;
    }
    worklist.push(id);

    while (worklist.length > 0) {
      const currId = worklist.pop()!;
      const rec = this.slots[currId]!;

      if (rec.kind === HeapRecordKind.OBJECT) {
        const refIndices = rec.refFieldIndices;
        const fieldsNum = rec.fieldsNum;
        for (let i = 0; i < refIndices.length; i++) {
          const childId = fieldsNum[refIndices[i]!]! | 0;
          if (childId > 0 && childId < this.slots.length) {
            const child = this.slots[childId];
            if (child !== undefined && child !== null && child.tombstone) {
              child.tombstone = false;
              this.tombstoneCount -= 1;
              this.liveObjects += 1;
              this.allocatedBytes += child.byteSize;
              revived += 1;
              worklist.push(childId);
            }
          }
        }
      } else if (rec.kind === HeapRecordKind.REF_ARRAY) {
        const data = rec.data;
        for (let i = 0; i < data.length; i++) {
          const childId = data[i]!;
          if (childId > 0 && childId < this.slots.length) {
            const child = this.slots[childId];
            if (child !== undefined && child !== null && child.tombstone) {
              child.tombstone = false;
              this.tombstoneCount -= 1;
              this.liveObjects += 1;
              this.allocatedBytes += child.byteSize;
              revived += 1;
              worklist.push(childId);
            }
          }
        }
      }
    }

    return revived;
  }

  /**
   * Non-moving iterative Mark-Sweep GC using an explicit worklist (zero JS
   * recursion, safe for arbitrarily deep linked lists / trees).
   *
   * Returns the number of objects reclaimed (or tombstoned in debug mode).
   */
  collect(roots: Iterable<ObjId>): number {
    this.gcCycles += 1;
    this.allocsSinceLastGc = 0;

    // Advance mark epoch (handle 31-bit wraparound cleanly).
    this.markEpoch = (this.markEpoch + 1) | 0;
    if (this.markEpoch <= 0) {
      this.markEpoch = 1;
      for (let i = 1; i < this.slots.length; i++) {
        const rec = this.slots[i];
        if (rec !== null && rec !== undefined) {
          rec.markEpoch = 0;
        }
      }
    }
    const epoch = this.markEpoch;

    // Seed explicit worklist from roots.
    const worklist = this.worklist;
    worklist.length = 0;

    for (const rootId of roots) {
      if (rootId > 0 && rootId < this.slots.length) {
        const rec = this.slots[rootId];
        if (rec !== null && rec !== undefined && !rec.tombstone && rec.markEpoch !== epoch) {
          rec.markEpoch = epoch;
          worklist.push(rootId);
        }
      }
    }

    // Iterative mark phase.
    while (worklist.length > 0) {
      const id = worklist.pop()!;
      const rec = this.slots[id]!;

      if (rec.kind === HeapRecordKind.OBJECT) {
        const refIndices = rec.refFieldIndices;
        const fieldsNum = rec.fieldsNum;
        for (let i = 0; i < refIndices.length; i++) {
          const fIdx = refIndices[i]!;
          const childId = fieldsNum[fIdx]! | 0;
          if (childId > 0 && childId < this.slots.length) {
            const child = this.slots[childId];
            if (
              child !== null &&
              child !== undefined &&
              !child.tombstone &&
              child.markEpoch !== epoch
            ) {
              child.markEpoch = epoch;
              worklist.push(childId);
            }
          }
        }
      } else if (rec.kind === HeapRecordKind.REF_ARRAY) {
        const data = rec.data;
        for (let i = 0; i < data.length; i++) {
          const childId = data[i]!;
          if (childId > 0 && childId < this.slots.length) {
            const child = this.slots[childId];
            if (
              child !== null &&
              child !== undefined &&
              !child.tombstone &&
              child.markEpoch !== epoch
            ) {
              child.markEpoch = epoch;
              worklist.push(childId);
            }
          }
        }
      }
    }

    // Sweep phase.
    let reclaimed = 0;
    for (let id = 1; id < this.slots.length; id++) {
      const rec = this.slots[id];
      if (rec !== null && rec !== undefined && !rec.tombstone && rec.markEpoch !== epoch) {
        if (this.debugTombstones) {
          rec.tombstone = true;
          this.tombstoneCount += 1;
        } else {
          this.slots[id] = null;
          this.freeList.push(id);
        }
        this.liveObjects -= 1;
        this.allocatedBytes -= rec.byteSize;
        reclaimed += 1;
      }
    }

    this.totalReclaimed += reclaimed;
    return reclaimed;
  }

  /** Permanently frees all debug tombstones and returns their IDs to the freelist. */
  purgeTombstones(): number {
    let purged = 0;
    for (let id = 1; id < this.slots.length; id++) {
      const rec = this.slots[id];
      if (rec !== null && rec !== undefined && rec.tombstone) {
        this.slots[id] = null;
        this.freeList.push(id);
        purged += 1;
      }
    }
    this.tombstoneCount -= purged;
    return purged;
  }

  getStats(): HeapStats {
    return {
      liveObjects: this.liveObjects,
      allocatedBytes: this.allocatedBytes,
      totalAllocations: this.totalAllocations,
      gcCycles: this.gcCycles,
      totalReclaimed: this.totalReclaimed,
      tombstoneCount: this.tombstoneCount,
      slotCount: this.slots.length - 1,
    };
  }

  /** Read-only list of all currently live (non-tombstone) object/array handles. */
  getLiveObjectIds(): ObjId[] {
    const ids: ObjId[] = [];
    for (let id = 1; id < this.slots.length; id++) {
      const rec = this.slots[id];
      if (rec !== null && rec !== undefined && !rec.tombstone) {
        ids.push(id);
      }
    }
    return ids;
  }

  /** Read-only list of all occupied slot handles, including debug tombstones. */
  getAllObjectIds(): ObjId[] {
    const ids: ObjId[] = [];
    for (let id = 1; id < this.slots.length; id++) {
      const rec = this.slots[id];
      if (rec !== null && rec !== undefined) {
        ids.push(id);
      }
    }
    return ids;
  }

  /** Read-only handle lookup (including debug tombstones). */
  getObjectInfo(id: ObjId): HeapRecord | null {
    return this.getIncludingTombstone(id);
  }
}

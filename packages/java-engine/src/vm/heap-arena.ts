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

export const HeapRecordKind = {
  OBJECT: 0,
  INT_ARRAY: 1,
  DOUBLE_ARRAY: 2,
  REF_ARRAY: 3,
} as const;

export type HeapRecordKindValue =
  (typeof HeapRecordKind)[keyof typeof HeapRecordKind];

export interface HeapObjectRecord {
  readonly kind: typeof HeapRecordKind.OBJECT;
  readonly objId: ObjId;
  readonly classId: number;
  readonly fieldsNum: Float64Array;
  readonly fieldsLong: BigInt64Array | null;
  /** Per-field `ValueTag` (`ValueTag.REF` vs primitive tags) for exact GC tracing. */
  readonly fieldsTag: Uint8Array;
  /** Precomputed indices of `REF` fields for fast GC traversal. */
  readonly refFieldIndices: Int32Array;
  markEpoch: number;
  tombstone: boolean;
}

export interface HeapIntArrayRecord {
  readonly kind: typeof HeapRecordKind.INT_ARRAY;
  readonly objId: ObjId;
  readonly data: Int32Array;
  markEpoch: number;
  tombstone: boolean;
}

export interface HeapDoubleArrayRecord {
  readonly kind: typeof HeapRecordKind.DOUBLE_ARRAY;
  readonly objId: ObjId;
  readonly data: Float64Array;
  markEpoch: number;
  tombstone: boolean;
}

export interface HeapRefArrayRecord {
  readonly kind: typeof HeapRecordKind.REF_ARRAY;
  readonly objId: ObjId;
  readonly data: Int32Array;
  markEpoch: number;
  tombstone: boolean;
}

export type HeapRecord =
  | HeapObjectRecord
  | HeapIntArrayRecord
  | HeapDoubleArrayRecord
  | HeapRefArrayRecord;

export interface HeapArenaOptions {
  /**
   * When `> 0`, signals the VM to run a safepoint Mark-Sweep GC every `N`
   * allocations (e.g. `10` for GC stress testing). `0` disables periodic
   * allocation-count triggering (GC still runs if capacity threshold is hit).
   */
  readonly gcEveryNAllocs?: number;
  /** Hard cap on simultaneously live heap objects (default: 500_000). */
  readonly maxHeapObjects?: number;
  /**
   * When `true` (debug mode), unreachable objects are marked as tombstones
   * instead of being immediately overwritten, enabling Pointer-Incident Camera
   * inspection and exact `stepBack()` restoration.
   */
  readonly debugTombstones?: boolean;
}

export interface HeapStats {
  readonly liveObjects: number;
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

    return {
      classId: cls.id,
      fieldCount,
      hasLongFields,
      initialTags,
      refFieldIndices: Int32Array.from(refIndices),
    };
  });
}

/**
 * Non-moving object & array arena with stable `ObjId` handles (`0 === null`),
 * freelist recycling, iterative Mark-Sweep GC (zero JS recursion), and
 * optional delayed-sweep tombstones for debug/time-travel mode.
 */
export class HeapArena {
  /** Slot 0 is permanently `null` (`NULL_OBJ_ID`). */
  private readonly slots: (HeapRecord | null)[] = [null];
  private readonly freeList: number[] = [];
  private readonly worklist: number[] = [];

  private readonly gcEveryNAllocs: number;
  private readonly maxHeapObjects: number;
  private readonly debugTombstones: boolean;

  private liveObjects = 0;
  private totalAllocations = 0;
  private allocsSinceLastGc = 0;
  private gcCycles = 0;
  private totalReclaimed = 0;
  private tombstoneCount = 0;
  private markEpoch = 0;

  constructor(options: HeapArenaOptions = {}) {
    this.gcEveryNAllocs = options.gcEveryNAllocs ?? 0;
    this.maxHeapObjects = options.maxHeapObjects ?? 500_000;
    this.debugTombstones = options.debugTombstones ?? false;
  }

  private allocateSlot(): ObjId {
    if (this.liveObjects >= this.maxHeapObjects) {
      return -1;
    }
    let id: ObjId;
    if (this.freeList.length > 0) {
      id = this.freeList.pop()!;
    } else {
      id = this.slots.length;
      this.slots.push(null);
    }
    this.liveObjects += 1;
    this.totalAllocations += 1;
    this.allocsSinceLastGc += 1;
    return id;
  }

  shouldCollect(): boolean {
    return this.gcEveryNAllocs > 0 && this.allocsSinceLastGc >= this.gcEveryNAllocs;
  }

  allocObject(layout: ClassLayout): HeapObjectRecord | null {
    const id = this.allocateSlot();
    if (id < 0) {
      return null;
    }
    const fieldsNum = new Float64Array(layout.fieldCount);
    const fieldsLong = layout.hasLongFields ? new BigInt64Array(layout.fieldCount) : null;
    const fieldsTag = new Uint8Array(layout.initialTags);

    const rec: HeapObjectRecord = {
      kind: HeapRecordKind.OBJECT,
      objId: id,
      classId: layout.classId,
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

  allocIntArray(length: number): HeapIntArrayRecord | null {
    const id = this.allocateSlot();
    if (id < 0) {
      return null;
    }
    const rec: HeapIntArrayRecord = {
      kind: HeapRecordKind.INT_ARRAY,
      objId: id,
      data: new Int32Array(length),
      markEpoch: this.markEpoch,
      tombstone: false,
    };
    this.slots[id] = rec;
    return rec;
  }

  allocDoubleArray(length: number): HeapDoubleArrayRecord | null {
    const id = this.allocateSlot();
    if (id < 0) {
      return null;
    }
    const rec: HeapDoubleArrayRecord = {
      kind: HeapRecordKind.DOUBLE_ARRAY,
      objId: id,
      data: new Float64Array(length),
      markEpoch: this.markEpoch,
      tombstone: false,
    };
    this.slots[id] = rec;
    return rec;
  }

  allocRefArray(length: number): HeapRefArrayRecord | null {
    const id = this.allocateSlot();
    if (id < 0) {
      return null;
    }
    const rec: HeapRefArrayRecord = {
      kind: HeapRecordKind.REF_ARRAY,
      objId: id,
      data: new Int32Array(length),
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

  /** Revives a tombstoned record when rewinding in debug mode. */
  reviveTombstone(id: ObjId): void {
    const rec = this.slots[id];
    if (rec !== undefined && rec !== null && rec.tombstone) {
      rec.tombstone = false;
      this.tombstoneCount -= 1;
      this.liveObjects += 1;
    }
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
      totalAllocations: this.totalAllocations,
      gcCycles: this.gcCycles,
      totalReclaimed: this.totalReclaimed,
      tombstoneCount: this.tombstoneCount,
      slotCount: this.slots.length - 1,
    };
  }
}

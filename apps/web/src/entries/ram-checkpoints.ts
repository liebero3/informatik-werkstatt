/**
 * Strictly RAM-only session checkpoints ("Stand merken") for Static Mode and free workshops.
 *
 * Privacy invariant:
 * - Zero writes to `localStorage`, `sessionStorage`, `IndexedDB`, or cookies — 100 % safe
 *   on shared school devices (`auth.sharedDevice === true`).
 * - Pure immutable state transitions so checkpoints never alias mutable editor buffers.
 */

import type { ModuleKind } from "@oide/contracts";
import type { LocalProjectFile } from "./local-file-exchange.js";

export const MAX_RAM_CHECKPOINTS = 30;
export const MAX_CHECKPOINT_LABEL_LENGTH = 80;

export interface RamCheckpoint {
  readonly id: string;
  readonly seq: number;
  readonly label: string;
  readonly createdAt: string;
  readonly moduleKind: ModuleKind;
  readonly activeFilePath: string;
  readonly files: readonly LocalProjectFile[];
}

export interface RamCheckpointStore {
  readonly nextSeq: number;
  readonly items: readonly RamCheckpoint[];
}

export function createEmptyRamCheckpointStore(): RamCheckpointStore {
  return {
    nextSeq: 1,
    items: [],
  };
}

export function formatCheckpointTimeDe(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return iso;
  }
  return d.toLocaleTimeString("de-DE", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

/**
 * Records a new immutable in-RAM checkpoint. Evicts oldest entries beyond `MAX_RAM_CHECKPOINTS`.
 */
export function saveRamCheckpoint(
  store: RamCheckpointStore,
  input: {
    readonly moduleKind: ModuleKind;
    readonly activeFilePath: string;
    readonly files: readonly LocalProjectFile[];
    readonly label?: string;
    readonly now?: Date;
  },
): { readonly store: RamCheckpointStore; readonly checkpoint: RamCheckpoint } {
  const seq = store.nextSeq;
  const createdAt = (input.now ?? new Date()).toISOString();
  const trimmedLabel = (input.label ?? "").trim().slice(0, MAX_CHECKPOINT_LABEL_LENGTH);
  const label =
    trimmedLabel.length > 0
      ? trimmedLabel
      : `Stand #${seq} (${formatCheckpointTimeDe(createdAt)})`;

  const clonedFiles: readonly LocalProjectFile[] = input.files.map((f) => ({
    path: f.path,
    content: f.content,
  }));

  const checkpoint: RamCheckpoint = {
    id: `ram-cp-${seq}`,
    seq,
    label,
    createdAt,
    moduleKind: input.moduleKind,
    activeFilePath: input.activeFilePath,
    files: clonedFiles,
  };

  const nextItems = [checkpoint, ...store.items].slice(0, MAX_RAM_CHECKPOINTS);
  return {
    store: {
      nextSeq: seq + 1,
      items: nextItems,
    },
    checkpoint,
  };
}

/** Lists checkpoints newest-first, optionally filtered to a specific workshop `moduleKind`. */
export function listRamCheckpoints(
  store: RamCheckpointStore,
  moduleKind?: ModuleKind,
): readonly RamCheckpoint[] {
  if (moduleKind === undefined) {
    return store.items;
  }
  return store.items.filter((cp) => cp.moduleKind === moduleKind);
}

/**
 * Finds a checkpoint and returns a fresh cloned snapshot of its files so subsequent
 * edits never mutate the stored checkpoint.
 */
export function restoreRamCheckpoint(
  store: RamCheckpointStore,
  checkpointId: string,
): RamCheckpoint | null {
  const found = store.items.find((cp) => cp.id === checkpointId);
  if (found === undefined) {
    return null;
  }
  return {
    ...found,
    files: found.files.map((f) => ({ path: f.path, content: f.content })),
  };
}

export function deleteRamCheckpoint(
  store: RamCheckpointStore,
  checkpointId: string,
): RamCheckpointStore {
  return {
    ...store,
    items: store.items.filter((cp) => cp.id !== checkpointId),
  };
}

export function clearRamCheckpoints(
  store: RamCheckpointStore,
  moduleKind?: ModuleKind,
): RamCheckpointStore {
  if (moduleKind === undefined) {
    return { nextSeq: store.nextSeq, items: [] };
  }
  return {
    ...store,
    items: store.items.filter((cp) => cp.moduleKind !== moduleKind),
  };
}

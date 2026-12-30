import { useMemo, useState } from "preact/hooks";
import { TrashIcon } from "@oide/ui";
import { BlockIcon } from "./block-icons.js";
import type { BlockCategory } from "./block-registry.js";
import type { PaletteItem } from "./palette-items.js";
import type { PolicyPaletteEntry } from "./policy.js";

const CATEGORY_FILTERS: readonly {
  readonly id: BlockCategory | "all";
  readonly labelDe: string;
}[] = [
  { id: "all", labelDe: "Alle" },
  { id: "motion", labelDe: "Bewegung" },
  { id: "pen_world", labelDe: "Stift & Welt" },
  { id: "control", labelDe: "Steuerung" },
  { id: "vars", labelDe: "Variablen" },
];

/** Up to this many blocks fit on one screen, so sorting them into categories only gets in the way. */
const MAX_ITEMS_WITHOUT_CATEGORIES = 8;

export interface PaletteButtonProps {
  readonly item: PaletteItem;
  readonly onInsert: (item: PaletteItem) => void;
  /** Remaining quota for this block kind in Block-Parsons / quota mode (`null` = unlimited). */
  readonly remainingQuota?: number | null;
  readonly disabled?: boolean;
  readonly disabledReasonDe?: string;
  readonly isExtraBlock?: boolean;
}

/** Looks like the block it creates: same colour, same pictogram. */
export function PaletteButton({
  item,
  onInsert,
  remainingQuota = null,
  disabled = false,
  disabledReasonDe,
  isExtraBlock = false,
}: PaletteButtonProps) {
  const ariaLabel =
    remainingQuota !== null
      ? `${remainingQuota}× ${item.labelDe}${disabled ? " (nicht mehr verfügbar)" : ""}`
      : undefined;
  return (
    <button
      type="button"
      class="oide-blocks-palette-btn"
      data-category={item.category}
      data-extra={isExtraBlock ? "true" : undefined}
      disabled={disabled}
      title={disabledReasonDe}
      aria-label={ariaLabel}
      onClick={() => {
        if (!disabled) {
          onInsert(item);
        }
      }}
    >
      <BlockIcon kind={item.block.kind} />
      {remainingQuota !== null ? (
        <span class="oide-blk-quota" aria-hidden="true">
          {remainingQuota}×
        </span>
      ) : null}
      <span>{item.labelDe}</span>
    </button>
  );
}

export interface BlockPaletteProps {
  readonly id: string;
  /** Blocks the pupil may use. */
  readonly items: readonly PaletteItem[];
  /** Optional policy-annotated entries (supersedes `items` when provided). */
  readonly policyEntries?: readonly PolicyPaletteEntry[];
  /** Called with the chosen block; the caller decides where it goes (the insertion mark). */
  readonly onInsert: (item: PaletteItem) => void;
  /** Escape: back to the program. */
  readonly onLeave: () => void;
  /** `null` while no block is dragged; the palette takes blocks back then. */
  readonly isOverBin: boolean | null;
  /** Optional differentiation toggle for fast learners in free practice (#152). */
  readonly canToggleExtraBlocks?: boolean;
  readonly extraBlocksUnlocked?: boolean;
  readonly onToggleExtraBlocks?: () => void;
}

/** Building blocks to tap. Contains no knowledge about the program it inserts into. */
export function BlockPalette({
  id,
  items,
  policyEntries,
  onInsert,
  onLeave,
  isOverBin,
  canToggleExtraBlocks = false,
  extraBlocksUnlocked = false,
  onToggleExtraBlocks,
}: BlockPaletteProps) {
  const [filter, setFilter] = useState<BlockCategory | "all">("all");
  const entries = useMemo<readonly PolicyPaletteEntry[]>(
    () =>
      policyEntries ??
      items.map((item) => ({
        item,
        remainingQuota: null,
        quotaLimit: null,
        isQuotaExhausted: false,
        isMaxBlocksReached: false,
        isExtraBlock: false,
        disabled: false,
      })),
    [items, policyEntries],
  );
  const hasCategories = entries.length > MAX_ITEMS_WITHOUT_CATEGORIES;
  const availableCategories = useMemo(
    () =>
      policyEntries === undefined
        ? CATEGORY_FILTERS
        : CATEGORY_FILTERS.filter(
            (category) =>
              category.id === "all" || entries.some((entry) => entry.item.category === category.id),
          ),
    [entries, policyEntries],
  );
  const effectiveFilter = availableCategories.some((c) => c.id === filter) ? filter : "all";
  const visibleEntries = useMemo(
    () =>
      entries.filter(
        (entry) =>
          !hasCategories || effectiveFilter === "all" || entry.item.category === effectiveFilter,
      ),
    [effectiveFilter, entries, hasCategories],
  );
  return (
    <div
      id={id}
      class="oide-blk-palette"
      role="group"
      aria-label="Baustein-Palette (Tippen zum Einfügen)"
      data-bin="palette"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          onLeave();
        }
      }}
    >
      {hasCategories ? (
        <div class="oide-blk-categories" role="group" aria-label="Baustein-Kategorien">
          {availableCategories.map((category) => (
            <button
              key={category.id}
              type="button"
              class="oide-btn"
              aria-pressed={effectiveFilter === category.id}
              onClick={() => setFilter(category.id)}
            >
              {category.labelDe}
            </button>
          ))}
        </div>
      ) : null}
      <div class="oide-blk-palette-items">
        {visibleEntries.map((entry) => (
          <PaletteButton
            key={entry.item.labelDe}
            item={entry.item}
            onInsert={onInsert}
            remainingQuota={entry.remainingQuota}
            disabled={entry.disabled}
            isExtraBlock={entry.isExtraBlock}
            {...(entry.disabledReasonDe !== undefined
              ? { disabledReasonDe: entry.disabledReasonDe }
              : {})}
          />
        ))}
      </div>
      {canToggleExtraBlocks && onToggleExtraBlocks !== undefined ? (
        <div class="oide-blk-palette-footer">
          <button
            type="button"
            class="oide-btn oide-blk-extra-toggle"
            aria-pressed={extraBlocksUnlocked}
            onClick={onToggleExtraBlocks}
          >
            {extraBlocksUnlocked
              ? "Nur Aufgaben-Bausteine zeigen"
              : "Zusatz-Bausteine freischalten"}
          </button>
        </div>
      ) : null}
      {isOverBin !== null ? (
        <div class="oide-blk-bin" data-over={isOverBin}>
          <TrashIcon size={32} />
          <span>Hier loslassen zum Löschen</span>
        </div>
      ) : null}
    </div>
  );
}

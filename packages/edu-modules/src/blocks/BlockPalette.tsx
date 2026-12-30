import type { ComponentChildren } from "preact";
import { useMemo, useState } from "preact/hooks";
import { TrashIcon } from "@oide/ui";
import { BlockIcon } from "./block-icons.js";
import type { BlockCategory } from "./block-registry.js";
import type { PaletteItem } from "./palette-items.js";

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
}

/** Looks like the block it creates: same colour, same pictogram. */
export function PaletteButton({ item, onInsert }: PaletteButtonProps) {
  return (
    <button
      type="button"
      class="oide-blocks-palette-btn"
      data-category={item.category}
      onClick={() => onInsert(item)}
    >
      <BlockIcon kind={item.block.kind} />
      <span>{item.labelDe}</span>
    </button>
  );
}

export interface BlockPaletteProps {
  readonly id: string;
  /** Blocks the pupil may use. */
  readonly items: readonly PaletteItem[];
  /** Called with the chosen block; the caller decides where it goes (the insertion mark). */
  readonly onInsert: (item: PaletteItem) => void;
  /** Escape: back to the program. */
  readonly onLeave: () => void;
  /** `null` while no block is dragged; the palette takes blocks back then. */
  readonly isOverBin: boolean | null;
  /** Optional variable manager shown when the "Variablen" category is selected. */
  readonly variableManager?: ComponentChildren;
}

/** Building blocks to tap. Contains no knowledge about the program it inserts into. */
export function BlockPalette({
  id,
  items,
  onInsert,
  onLeave,
  isOverBin,
  variableManager,
}: BlockPaletteProps) {
  const [filter, setFilter] = useState<BlockCategory | "all">("all");
  const hasCategories = items.length > MAX_ITEMS_WITHOUT_CATEGORIES;
  const visibleItems = useMemo(
    () => items.filter((item) => !hasCategories || filter === "all" || item.category === filter),
    [filter, hasCategories, items],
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
          {CATEGORY_FILTERS.map((category) => (
            <button
              key={category.id}
              type="button"
              class="oide-btn"
              aria-pressed={filter === category.id}
              onClick={() => setFilter(category.id)}
            >
              {category.labelDe}
            </button>
          ))}
        </div>
      ) : null}
      <div class="oide-blk-palette-items">
        {visibleItems.map((item) => (
          <PaletteButton key={item.labelDe} item={item} onInsert={onInsert} />
        ))}
        {variableManager !== undefined && hasCategories && filter === "vars"
          ? variableManager
          : null}
      </div>
      {isOverBin !== null ? (
        <div class="oide-blk-bin" data-over={isOverBin}>
          <TrashIcon size={32} />
          <span>Hier loslassen zum Löschen</span>
        </div>
      ) : null}
    </div>
  );
}

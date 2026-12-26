import { useMemo, useState } from "preact/hooks";
import type { BlockProgramMode } from "./ast.js";
import { BlockIcon } from "./block-icons.js";
import type { BlockCategory } from "./block-registry.js";
import { getPaletteItems, type PaletteItem } from "./palette-items.js";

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
  readonly mode: BlockProgramMode;
  /** Offered blocks; all blocks of the mode by default. */
  readonly items?: readonly PaletteItem[];
  /** Called with the chosen block; the caller decides where it goes (the insertion mark). */
  readonly onInsert: (item: PaletteItem) => void;
}

/** Building blocks to tap. Contains no knowledge about the program it inserts into. */
export function BlockPalette({ id, mode, items, onInsert }: BlockPaletteProps) {
  const [filter, setFilter] = useState<BlockCategory | "all">("all");
  const visibleItems = useMemo(
    () =>
      (items ?? getPaletteItems(mode)).filter(
        (item) => filter === "all" || item.category === filter,
      ),
    [filter, items, mode],
  );
  return (
    <div
      id={id}
      class="oide-blk-palette"
      role="group"
      aria-label="Baustein-Palette (Tippen zum Einfügen)"
    >
      <div
        class="oide-blk-palette-row"
        data-scroll="true"
        role="group"
        aria-label="Baustein-Kategorien"
      >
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
      <div class="oide-blk-palette-row">
        {visibleItems.map((item) => (
          <PaletteButton key={item.labelDe} item={item} onInsert={onInsert} />
        ))}
      </div>
    </div>
  );
}

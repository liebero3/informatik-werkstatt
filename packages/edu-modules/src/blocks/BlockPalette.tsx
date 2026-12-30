import { useMemo, useState } from "preact/hooks";
import { TrashIcon } from "@oide/ui";
import { MAX_PROCEDURES } from "./ast.js";
import { BlockIcon } from "./block-icons.js";
import type { BlockCategory } from "./block-registry.js";
import type { PaletteItem } from "./palette-items.js";

const BASE_CATEGORY_FILTERS: readonly {
  readonly id: BlockCategory | "all";
  readonly labelDe: string;
}[] = [
  { id: "all", labelDe: "Alle" },
  { id: "motion", labelDe: "Bewegung" },
  { id: "pen_world", labelDe: "Stift & Welt" },
  { id: "control", labelDe: "Steuerung" },
  { id: "vars", labelDe: "Variablen" },
];

const PROCEDURES_CATEGORY_FILTER = {
  id: "procedures" as const,
  labelDe: "Eigene Blöcke",
};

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
  /** Optional callback to open the "Neuen Block erstellen…" dialog; absent when procedures are off. */
  readonly onCreateProcedure?: (() => void) | undefined;
  /** False when the program has reached `MAX_PROCEDURES`. */
  readonly canCreateProcedure?: boolean;
  /** Escape: back to the program. */
  readonly onLeave: () => void;
  /** `null` while no block is dragged; the palette takes blocks back then. */
  readonly isOverBin: boolean | null;
}

/** Building blocks to tap. Contains no knowledge about the program it inserts into. */
export function BlockPalette({
  id,
  items,
  onInsert,
  onCreateProcedure,
  canCreateProcedure = true,
  onLeave,
  isOverBin,
}: BlockPaletteProps) {
  const [filter, setFilter] = useState<BlockCategory | "all">("all");
  const hasProceduresSection =
    onCreateProcedure !== undefined || items.some((item) => item.category === "procedures");
  const categories = useMemo(
    () =>
      hasProceduresSection
        ? [...BASE_CATEGORY_FILTERS, PROCEDURES_CATEGORY_FILTER]
        : BASE_CATEGORY_FILTERS,
    [hasProceduresSection],
  );
  const hasCategories = items.length > MAX_ITEMS_WITHOUT_CATEGORIES;
  const activeFilter = !hasProceduresSection && filter === "procedures" ? "all" : filter;
  const visibleItems = useMemo(
    () =>
      items.filter(
        (item) => !hasCategories || activeFilter === "all" || item.category === activeFilter,
      ),
    [activeFilter, hasCategories, items],
  );
  const showCreateButton =
    onCreateProcedure !== undefined &&
    (!hasCategories || activeFilter === "all" || activeFilter === "procedures");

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
          {categories.map((category) => (
            <button
              key={category.id}
              type="button"
              class="oide-btn"
              aria-pressed={activeFilter === category.id}
              onClick={() => setFilter(category.id)}
            >
              {category.labelDe}
            </button>
          ))}
        </div>
      ) : null}
      <div class="oide-blk-palette-items">
        {showCreateButton ? (
          <button
            type="button"
            class="oide-blocks-palette-btn oide-blocks-palette-btn--create"
            data-category="procedures"
            disabled={!canCreateProcedure}
            {...(!canCreateProcedure
              ? { title: `Höchstens ${MAX_PROCEDURES} eigene Bausteine möglich.` }
              : {})}
            onClick={onCreateProcedure}
          >
            <span class="oide-blk-plus" aria-hidden="true" />
            <span>Neuen Block erstellen…</span>
          </button>
        ) : null}
        {showCreateButton && !canCreateProcedure ? (
          <p class="oide-blk-empty">Höchstens {MAX_PROCEDURES} eigene Bausteine erreicht.</p>
        ) : null}
        {visibleItems.map((item) => (
          <PaletteButton
            key={item.procedureId ?? item.labelDe}
            item={item}
            onInsert={onInsert}
          />
        ))}
        {hasCategories && activeFilter === "procedures" && visibleItems.length === 0 ? (
          <p class="oide-blk-empty">Noch kein eigener Baustein erstellt.</p>
        ) : null}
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

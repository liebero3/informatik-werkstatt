import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ThemeId } from "@oide/contracts";
import { CloseIcon, KeyboardIcon, SearchIcon } from "./Icons.js";
import { useDialogFocusTrap } from "./focus-trap.js";

export type CommandPaletteGroup =
  | "file"
  | "task"
  | "action"
  | "module"
  | "example"
  | "glossary"
  | "setting";

export interface CommandPaletteItem {
  readonly id: string;
  readonly labelDe: string;
  readonly group: CommandPaletteGroup;
  readonly descriptionDe?: string;
  readonly keywords?: readonly string[];
  readonly shortcut?: string;
  readonly icon?: ComponentChildren;
  readonly disabled?: boolean;
  /** When true, command is hidden while exam mode is active. */
  readonly hideInExam?: boolean;
  readonly onSelect: () => void;
}

export interface CommandPaletteFilterOptions {
  readonly examMode?: boolean;
  readonly recentIds?: readonly string[];
}

export interface CommandPaletteProps {
  readonly open: boolean;
  readonly items: readonly CommandPaletteItem[];
  readonly recentIds?: readonly string[];
  readonly examMode?: boolean;
  readonly theme?: ThemeId;
  readonly profileId?: string;
  readonly motionMode?: "reduce" | "normal";
  readonly placeholder?: string;
  readonly onClose: () => void;
  readonly onOpenShortcuts?: () => void;
}

export interface CommandPaletteGroupedEntry {
  readonly item: CommandPaletteItem;
  readonly flatIndex: number;
}

export interface CommandPaletteSection {
  readonly group: CommandPaletteGroup;
  readonly labelDe: string;
  readonly entries: readonly CommandPaletteGroupedEntry[];
}

export interface GroupedCommandPaletteResult {
  readonly sections: readonly CommandPaletteSection[];
  readonly orderedItems: readonly CommandPaletteItem[];
}

const MAX_QUERY_LEN = 200;

const GROUP_LABELS_DE: Readonly<Record<CommandPaletteGroup, string>> = {
  file: "Dateien",
  task: "Aufgaben",
  action: "Befehle",
  module: "Werkstätten",
  example: "Beispiele",
  glossary: "Glossar",
  setting: "Einstellungen",
};

/**
 * Pure, linear-time German umlaut/case normalizer (zero regex backtracking).
 */
export function normalizePaletteText(raw: string): string {
  const capped = raw.slice(0, MAX_QUERY_LEN).toLowerCase();
  let out = "";
  for (let i = 0; i < capped.length; i += 1) {
    const ch = capped[i]!;
    if (ch === "ä") {
      out += "ae";
    } else if (ch === "ö") {
      out += "oe";
    } else if (ch === "ü") {
      out += "ue";
    } else if (ch === "ß") {
      out += "ss";
    } else if (ch === "ε") {
      out += "epsilon";
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Linear-time ordered subsequence match score (`>= 0` on match, `-1` on miss).
 * Rewards consecutive character runs and word-boundary matches.
 */
function subsequenceScore(needle: string, haystack: string): number {
  if (needle.length === 0) {
    return 0;
  }
  let ni = 0;
  let score = 0;
  let consecutive = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi += 1) {
    if (haystack[hi] === needle[ni]) {
      consecutive += 1;
      const isBoundary =
        hi === 0 ||
        haystack[hi - 1] === " " ||
        haystack[hi - 1] === "-" ||
        haystack[hi - 1] === "_" ||
        haystack[hi - 1] === "/";
      score += 10 + consecutive * 6 + (isBoundary ? 8 : 0);
      ni += 1;
    } else {
      consecutive = 0;
    }
  }
  return ni === needle.length ? score : -1;
}

function scoreField(rawNeedle: string, normNeedle: string, field: string, weight: number): number {
  const rawHay = field.toLowerCase();
  const normHay = normalizePaletteText(field);

  if (rawHay === rawNeedle || normHay === normNeedle) {
    return 1000 * weight;
  }
  if (rawHay.startsWith(rawNeedle) || normHay.startsWith(normNeedle)) {
    return 600 * weight;
  }
  const idx = rawHay.indexOf(rawNeedle);
  if (idx >= 0) {
    return Math.max(200, 420 - idx * 2) * weight;
  }
  const normIdx = normHay.indexOf(normNeedle);
  if (normIdx >= 0) {
    return Math.max(180, 400 - normIdx * 2) * weight;
  }
  const sub = subsequenceScore(normNeedle, normHay);
  if (sub >= 0) {
    return Math.min(350, sub) * weight;
  }
  return -1;
}

/**
 * Computes a deterministic relevance score for a command against a user query.
 * Returns `-1` when the command does not match.
 */
export function scoreCommandMatch(query: string, item: CommandPaletteItem): number {
  const trimmed = query.trim().slice(0, MAX_QUERY_LEN);
  if (trimmed.length === 0) {
    return 0;
  }

  const rawNeedle = trimmed.toLowerCase();
  const normNeedle = normalizePaletteText(trimmed);

  let best = scoreField(rawNeedle, normNeedle, item.labelDe, 1.0);

  if (item.keywords !== undefined) {
    for (const kw of item.keywords) {
      const kwScore = scoreField(rawNeedle, normNeedle, kw, 0.85);
      if (kwScore > best) {
        best = kwScore;
      }
    }
  }

  if (item.descriptionDe !== undefined && item.descriptionDe.length > 0) {
    const descScore = scoreField(rawNeedle, normNeedle, item.descriptionDe, 0.6);
    if (descScore > best) {
      best = descScore;
    }
  }

  return best;
}

/**
 * Filters and ranks command palette items with exam-mode gating,
 * German/English umlaut-aware fuzzy matching, and RAM-only MRU boosting.
 */
export function filterCommandPaletteItems(
  items: readonly CommandPaletteItem[],
  query: string,
  options: CommandPaletteFilterOptions = {},
): readonly CommandPaletteItem[] {
  const { examMode = false, recentIds = [] } = options;
  const recentRank = new Map<string, number>();
  for (let i = 0; i < recentIds.length; i += 1) {
    const id = recentIds[i]!;
    if (!recentRank.has(id)) {
      recentRank.set(id, i);
    }
  }

  const eligible = examMode ? items.filter((item) => item.hideInExam !== true) : items;
  const trimmed = query.trim();

  if (trimmed.length === 0) {
    if (recentRank.size === 0) {
      return eligible;
    }
    return [...eligible].sort((a, b) => {
      const ra = recentRank.get(a.id);
      const rb = recentRank.get(b.id);
      if (ra !== undefined && rb !== undefined) {
        return ra - rb;
      }
      if (ra !== undefined) {
        return -1;
      }
      if (rb !== undefined) {
        return 1;
      }
      return 0;
    });
  }

  const scored: Array<{ readonly item: CommandPaletteItem; readonly score: number; readonly idx: number }> = [];
  for (let i = 0; i < eligible.length; i += 1) {
    const item = eligible[i]!;
    const base = scoreCommandMatch(trimmed, item);
    if (base >= 0) {
      const recentIdx = recentRank.get(item.id);
      const boost = recentIdx !== undefined ? Math.max(1, 20 - recentIdx * 2) : 0;
      scored.push({ item, score: base + boost, idx: i });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    return a.idx - b.idx;
  });

  return scored.map((entry) => entry.item);
}

/**
 * Groups filtered items into display sections and assigns sequential `flatIndex`
 * values in strict visual render order, returning both the grouped sections and
 * the matching flattened `orderedItems` list for keyboard navigation.
 */
export function groupCommandPaletteItems(
  items: readonly CommandPaletteItem[],
): GroupedCommandPaletteResult {
  const buckets = new Map<CommandPaletteGroup, CommandPaletteItem[]>();
  const order: CommandPaletteGroup[] = [];
  for (const item of items) {
    let list = buckets.get(item.group);
    if (list === undefined) {
      list = [];
      buckets.set(item.group, list);
      order.push(item.group);
    }
    list.push(item);
  }

  const sections: CommandPaletteSection[] = [];
  const orderedItems: CommandPaletteItem[] = [];
  let flatIndex = 0;

  for (const group of order) {
    const groupItems = buckets.get(group)!;
    const entries: CommandPaletteGroupedEntry[] = [];
    for (const item of groupItems) {
      entries.push({ item, flatIndex });
      orderedItems.push(item);
      flatIndex += 1;
    }
    sections.push({
      group,
      labelDe: GROUP_LABELS_DE[group],
      entries,
    });
  }

  return { sections, orderedItems };
}

/**
 * Zero-dependency accessible Command Palette (`Strg+K` / `⌘K`) with fuzzy
 * German/English search, grouped commands, keyboard navigation, and focus restoration.
 */
export function CommandPalette({ open, ...props }: CommandPaletteProps) {
  // Starts anew each time it opens. Clearing the last search afterwards would also clear what has
  // been typed until then, and Enter would run another command.
  return open ? <OpenCommandPalette {...props} /> : null;
}

function OpenCommandPalette({
  items,
  recentIds,
  examMode = false,
  theme,
  profileId,
  motionMode,
  placeholder = "Datei, Aufgabe oder Befehl suchen…",
  onClose,
  onOpenShortcuts,
}: Omit<CommandPaletteProps, "open">) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const filtered = useMemo(
    () =>
      filterCommandPaletteItems(items, query, {
        examMode,
        ...(recentIds !== undefined ? { recentIds } : {}),
      }),
    [examMode, items, query, recentIds],
  );

  // Assign flatIndex AFTER grouping so keyboard navigation strictly follows visual order.
  const { sections: groupedSections, orderedItems } = useMemo(
    () => groupCommandPaletteItems(filtered),
    [filtered],
  );

  useDialogFocusTrap(true, dialogRef, {
    initialFocusRef: inputRef,
    onEscape: () => onCloseRef.current(),
  });

  useEffect(() => {
    if (activeIndex >= orderedItems.length) {
      setActiveIndex(0);
    }
  }, [activeIndex, orderedItems.length]);

  const activeItem = orderedItems[activeIndex];

  useEffect(() => {
    if (activeItem === undefined || typeof document === "undefined") {
      return;
    }
    const activeEl = document.getElementById(`oide-palette-opt-${activeItem.id}`);
    if (activeEl !== null && typeof activeEl.scrollIntoView === "function") {
      activeEl.scrollIntoView({ block: "nearest" });
    }
  }, [activeItem]);

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (orderedItems.length > 0) {
        setActiveIndex((prev) => (prev + 1) % orderedItems.length);
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (orderedItems.length > 0) {
        setActiveIndex((prev) => (prev - 1 + orderedItems.length) % orderedItems.length);
      }
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (activeItem !== undefined && activeItem.disabled !== true) {
        onClose();
        activeItem.onSelect();
      }
    }
  };

  return (
    <div
      class="oide-modal-backdrop oide-palette-backdrop"
      data-theme={theme}
      data-profile={profileId}
      data-motion={motionMode}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        class="oide-modal oide-palette"
        role="dialog"
        aria-modal="true"
        aria-label="Befehlspalette"
        onKeyDown={handleKeyDown}
      >
        <div class="oide-palette-search">
          <SearchIcon size={16} />
          <input
            ref={inputRef}
            type="text"
            class="oide-palette-input"
            role="combobox"
            aria-expanded="true"
            aria-controls="oide-palette-listbox"
            aria-activedescendant={
              activeItem !== undefined ? `oide-palette-opt-${activeItem.id}` : undefined
            }
            aria-label="Befehl suchen"
            placeholder={placeholder}
            value={query}
            onInput={(event) => {
              setQuery((event.currentTarget as HTMLInputElement).value);
              setActiveIndex(0);
            }}
          />
          <button
            type="button"
            class="oide-btn oide-btn--ghost oide-btn--compact oide-btn--icon"
            aria-label="Befehlspalette schließen"
            onClick={onClose}
          >
            <CloseIcon size={15} />
          </button>
        </div>

        <div
          id="oide-palette-listbox"
          class="oide-palette-list"
          role="listbox"
          aria-label="Suchergebnisse"
        >
          {filtered.length === 0 ? (
            <div class="oide-empty-state">
              Keine passenden Dateien, Aufgaben oder Befehle gefunden.
            </div>
          ) : (
            groupedSections.map((section) => (
              <div key={section.group} role="group" aria-label={section.labelDe}>
                <div class="oide-palette-group-label">{section.labelDe}</div>
                {section.entries.map(({ item, flatIndex }) => {
                  const selected = flatIndex === activeIndex;
                  return (
                    <button
                      key={item.id}
                      id={`oide-palette-opt-${item.id}`}
                      type="button"
                      tabIndex={-1}
                      role="option"
                      aria-selected={selected}
                      class="oide-palette-item"
                      disabled={item.disabled}
                      onMouseEnter={() => setActiveIndex(flatIndex)}
                      onClick={() => {
                        if (item.disabled !== true) {
                          onClose();
                          item.onSelect();
                        }
                      }}
                    >
                      <span class="oide-palette-item-main">
                        {item.icon !== undefined && (
                          <span class="oide-menu-item-icon">{item.icon}</span>
                        )}
                        <span class="oide-palette-item-text">
                          <span class="oide-palette-item-label">{item.labelDe}</span>
                          {item.descriptionDe !== undefined && (
                            <span class="oide-palette-item-desc">{item.descriptionDe}</span>
                          )}
                        </span>
                      </span>
                      {item.shortcut !== undefined && (
                        <kbd class="oide-kbd">{item.shortcut}</kbd>
                      )}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>

        <div class="oide-palette-footer">
          <span>↑↓ Navigieren · ↵ Ausführen · Esc Schließen</span>
          {onOpenShortcuts !== undefined && (
            <button
              type="button"
              class="oide-btn oide-btn--ghost oide-btn--compact"
              onClick={() => {
                onClose();
                onOpenShortcuts();
              }}
            >
              <KeyboardIcon size={14} />
              <span>Tastenkürzel (?)</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

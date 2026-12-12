import { useEffect, useMemo, useRef } from "preact/hooks";
import type { ThemeId } from "@oide/contracts";
import { isApplePlatform } from "../shortcuts.js";
import { CloseIcon, KeyboardIcon } from "./Icons.js";

export type ShortcutGroup = "execution" | "navigation" | "editor";

export interface ShortcutReferenceItem {
  readonly id: string;
  readonly keys: readonly string[];
  readonly labelDe: string;
  readonly group: ShortcutGroup;
}

export interface ShortcutHelpModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly shortcuts?: readonly ShortcutReferenceItem[];
  readonly theme?: ThemeId;
  readonly profileId?: string;
  readonly motionMode?: "reduce" | "normal";
}

const GROUP_TITLES_DE: Readonly<Record<ShortcutGroup, string>> = {
  execution: "Ausführen & Prüfen",
  navigation: "Navigation & Ansicht",
  editor: "Editor",
};

const GROUP_ORDER: readonly ShortcutGroup[] = ["execution", "navigation", "editor"];

/**
 * Returns the platform-appropriate German keyboard shortcut reference list.
 */
export function getDefaultShortcuts(apple?: boolean): readonly ShortcutReferenceItem[] {
  const mod = (apple ?? isApplePlatform()) ? "⌘" : "Strg";
  const enter = (apple ?? isApplePlatform()) ? "↵" : "Enter";
  const shift = (apple ?? isApplePlatform()) ? "⇧" : "Umschalt";

  return [
    {
      id: "run",
      keys: [mod, enter],
      labelDe: "Programm ausführen",
      group: "execution",
    },
    {
      id: "command-palette",
      keys: [mod, "K"],
      labelDe: "Befehlspalette öffnen",
      group: "navigation",
    },
    {
      id: "shortcut-help",
      keys: ["?"],
      labelDe: "Tastenkürzel-Übersicht anzeigen",
      group: "navigation",
    },
    {
      id: "escape",
      keys: ["Esc"],
      labelDe: "Dialog, Menü oder Vollbild schließen",
      group: "navigation",
    },
    {
      id: "undo",
      keys: [mod, "Z"],
      labelDe: "Letzte Eingabe rückgängig machen",
      group: "editor",
    },
    {
      id: "redo",
      keys: [mod, shift, "Z"],
      labelDe: "Rückgängig gemachte Eingabe wiederholen",
      group: "editor",
    },
    {
      id: "indent",
      keys: ["Tab"],
      labelDe: "Zeile oder Auswahl einrücken",
      group: "editor",
    },
    {
      id: "escape-tab",
      keys: ["Esc", "→", "Tab"],
      labelDe: "Tastaturfokus aus dem Editor herausbewegen",
      group: "editor",
    },
  ];
}

/**
 * Structured German keyboard shortcut overview dialog (`?`),
 * zero dependencies, accessible focus management and Escape dismissal.
 */
export function ShortcutHelpModal({
  open,
  onClose,
  shortcuts,
  theme,
  profileId,
  motionMode,
}: ShortcutHelpModalProps) {
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const items = useMemo(() => shortcuts ?? getDefaultShortcuts(), [shortcuts]);

  useEffect(() => {
    if (!open || typeof document === "undefined") {
      return;
    }
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeBtnRef.current?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      previousFocusRef.current?.focus();
    };
  }, [open]);

  if (!open) {
    return null;
  }

  return (
    <div
      class="oide-modal-backdrop"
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
        class="oide-modal oide-shortcut-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="oide-shortcut-help-title"
      >
        <div class="oide-shortcut-header">
          <div class="oide-topbar-group">
            <KeyboardIcon size={18} />
            <h2 id="oide-shortcut-help-title" style={{ margin: 0, fontSize: "1.05rem" }}>
              Tastenkürzel
            </h2>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            class="oide-btn oide-btn--ghost oide-btn--compact oide-btn--icon"
            aria-label="Tastenkürzel-Übersicht schließen"
            onClick={onClose}
          >
            <CloseIcon size={15} />
          </button>
        </div>

        <div class="oide-shortcut-groups">
          {GROUP_ORDER.map((group) => {
            const groupItems = items.filter((item) => item.group === group);
            if (groupItems.length === 0) {
              return null;
            }
            return (
              <section key={group} aria-label={GROUP_TITLES_DE[group]}>
                <h3 class="oide-section-heading">{GROUP_TITLES_DE[group]}</h3>
                <ul class="oide-shortcut-list">
                  {groupItems.map((item) => (
                    <li key={item.id} class="oide-shortcut-row">
                      <span>{item.labelDe}</span>
                      <span class="oide-shortcut-keys">
                        {item.keys.map((keyLabel, idx) => (
                          <kbd key={`${item.id}-${idx}`} class="oide-kbd">
                            {keyLabel}
                          </kbd>
                        ))}
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
        </div>

        <div class="oide-modal-actions">
          <button type="button" class="oide-btn" onClick={onClose}>
            Schließen
          </button>
        </div>
      </div>
    </div>
  );
}

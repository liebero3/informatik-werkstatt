import type { ComponentChildren } from "preact";
import { TrashIcon } from "@oide/ui";

export type BlockAction = "up" | "down" | "duplicate" | "delete";

function ActionIcon({ path }: { readonly path: string }) {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={path} />
    </svg>
  );
}

const ACTIONS: readonly {
  readonly id: BlockAction;
  readonly labelDe: string;
  readonly shortcutDe?: string;
  readonly icon: ComponentChildren;
}[] = [
  {
    id: "up",
    labelDe: "Block nach oben",
    shortcutDe: "Alt+↑",
    icon: <ActionIcon path="M12 20V5M6 11l6-6 6 6" />,
  },
  {
    id: "down",
    labelDe: "Block nach unten",
    shortcutDe: "Alt+↓",
    icon: <ActionIcon path="M12 4v15M6 13l6 6 6-6" />,
  },
  {
    id: "duplicate",
    labelDe: "Block duplizieren",
    icon: <ActionIcon path="M9 9h11v11H9zM5 15H4V4h11v1" />,
  },
  {
    id: "delete",
    labelDe: "Block löschen",
    shortcutDe: "Entf",
    icon: <TrashIcon size={20} />,
  },
];

export interface BlockActionBarProps {
  /** Text of the selected block, or `null` while nothing is selected. */
  readonly selectedTextDe: string | null;
  readonly isEnabled: (action: BlockAction) => boolean;
  readonly onAction: (action: BlockAction) => void;
}

/**
 * Actions for the selected block, always at the same spot so nothing jumps under the finger.
 * Unavailable actions stay focusable (`aria-disabled`): moving a block to the very top must not
 * throw keyboard users out of the bar.
 */
export function BlockActionBar({ selectedTextDe, isEnabled, onAction }: BlockActionBarProps) {
  return (
    <div
      role="toolbar"
      aria-label={
        selectedTextDe === null
          ? "Aktionen (kein Baustein ausgewählt)"
          : `Aktionen für „${selectedTextDe}“`
      }
      class="oide-blk-actions"
    >
      {ACTIONS.map(({ id, labelDe, shortcutDe, icon }) => {
        const enabled = selectedTextDe !== null && isEnabled(id);
        return (
          <button
            key={id}
            type="button"
            class="oide-btn oide-btn--icon"
            aria-label={labelDe}
            title={shortcutDe === undefined ? labelDe : `${labelDe} (${shortcutDe})`}
            aria-disabled={!enabled}
            onClick={() => {
              if (enabled) {
                onAction(id);
              }
            }}
          >
            {icon}
          </button>
        );
      })}
    </div>
  );
}

import type { ComponentChildren } from "preact";
import { TrashIcon } from "@oide/ui";
import type { HistoryDirection } from "./history.js";

export type BlockAction = "up" | "down" | "duplicate" | "wrap" | "pause" | "delete";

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
    id: "wrap",
    labelDe: "Blöcke umschließen",
    shortcutDe: "Umschalt+↓",
    icon: <ActionIcon path="M20 4H5v16h15M11 9h9M11 15h9" />,
  },
  {
    id: "pause",
    labelDe: "Block pausieren",
    icon: <ActionIcon path="M8 5v14M16 5v14" />,
  },
  {
    id: "delete",
    labelDe: "Block löschen",
    shortcutDe: "Entf",
    icon: <TrashIcon size={20} />,
  },
];

/**
 * Unavailable actions stay focusable (`aria-disabled`): moving a block to the very top or undoing
 * the last step must not throw keyboard users out of the bar.
 */
function IconButton({
  labelDe,
  shortcutDe,
  icon,
  isEnabled,
  onClick,
  ...state
}: {
  readonly labelDe: string;
  readonly shortcutDe?: string | undefined;
  readonly icon: ComponentChildren;
  readonly isEnabled: boolean;
  readonly onClick: () => void;
  readonly "aria-pressed"?: boolean;
  readonly "data-bin"?: "button";
  readonly "data-over"?: boolean;
}) {
  return (
    <button
      type="button"
      class="oide-btn oide-btn--icon"
      aria-label={labelDe}
      title={shortcutDe === undefined ? labelDe : `${labelDe} (${shortcutDe})`}
      aria-disabled={!isEnabled}
      onClick={() => {
        if (isEnabled) {
          onClick();
        }
      }}
      {...state}
    >
      {icon}
    </button>
  );
}

export interface HistoryButtonsProps {
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly onTravel: (direction: HistoryDirection) => void;
}

export function HistoryButtons({ canUndo, canRedo, onTravel }: HistoryButtonsProps) {
  return (
    <div class="oide-blk-history" role="group" aria-label="Verlauf">
      <IconButton
        labelDe="Rückgängig"
        shortcutDe="Strg+Z"
        icon={<ActionIcon path="M8 4L3 9l5 5M3 9h11a6 6 0 0 1 0 12h-4" />}
        isEnabled={canUndo}
        onClick={() => onTravel("undo")}
      />
      <IconButton
        labelDe="Wiederholen"
        shortcutDe="Strg+Umschalt+Z"
        icon={<ActionIcon path="M16 4l5 5-5 5M21 9H10a6 6 0 0 0 0 12h4" />}
        isEnabled={canRedo}
        onClick={() => onTravel("redo")}
      />
    </div>
  );
}

export interface BlockActionBarProps {
  /** Text of the selected block, or `null` while nothing is selected. */
  readonly selectedTextDe: string | null;
  readonly isEnabled: (action: BlockAction) => boolean;
  /** Actions that are switched on for the selected block (paused, being wrapped). */
  readonly pressedActions: readonly BlockAction[];
  /** `null` while no block is dragged; the bin is a drop zone then. */
  readonly isOverBin: boolean | null;
  readonly onAction: (action: BlockAction) => void;
}

/**
 * Actions for the selected block, always at the same spot so nothing jumps under the finger.
 */
export function BlockActionBar({
  selectedTextDe,
  isEnabled,
  pressedActions,
  isOverBin,
  onAction,
}: BlockActionBarProps) {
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
      {ACTIONS.map(({ id, labelDe, shortcutDe, icon }) => (
        <IconButton
          key={id}
          labelDe={labelDe}
          shortcutDe={shortcutDe}
          icon={icon}
          isEnabled={selectedTextDe !== null && isEnabled(id)}
          onClick={() => onAction(id)}
          {...(id === "pause" || id === "wrap" ? { "aria-pressed": pressedActions.includes(id) } : {})}
          {...(id === "delete"
            ? {
                "data-bin": "button" as const,
                ...(isOverBin !== null ? { "data-over": isOverBin } : {}),
              }
            : {})}
        />
      ))}
    </div>
  );
}

import type { ComponentChildren } from "preact";

export interface EmptyStateAction {
  readonly labelDe: string;
  readonly onClick: () => void;
  readonly variant?: "primary" | "default";
  readonly icon?: ComponentChildren;
  readonly disabled?: boolean;
}

export interface EmptyStateProps {
  readonly icon?: ComponentChildren;
  readonly title: string;
  readonly description: string;
  readonly action?: EmptyStateAction;
  /** Optional keyboard shortcut hint (automatically hidden on coarse touch devices). */
  readonly shortcutHint?: string;
  readonly compact?: boolean;
  readonly class?: string;
}

/**
 * Reusable designed empty state (#73) with decorative icon badge, concise
 * German title/description, optional primary CTA, and pointer-aware shortcut hint.
 */
export function EmptyState({
  icon,
  title,
  description,
  action,
  shortcutHint,
  compact = false,
  class: className,
}: EmptyStateProps) {
  const rootClass = [
    "oide-empty-card",
    compact ? "oide-empty-card--compact" : "",
    className ?? "",
  ]
    .filter((part) => part.length > 0)
    .join(" ");

  return (
    <div class={rootClass}>
      {icon !== undefined && (
        <div class="oide-empty-icon" aria-hidden="true">
          {icon}
        </div>
      )}
      <h3 class="oide-empty-title">{title}</h3>
      <p class="oide-empty-desc">{description}</p>
      {action !== undefined && (
        <button
          type="button"
          class={
            action.variant === "primary"
              ? "oide-btn oide-btn--primary"
              : "oide-btn"
          }
          disabled={action.disabled}
          onClick={action.onClick}
        >
          {action.icon}
          <span>{action.labelDe}</span>
        </button>
      )}
      {shortcutHint !== undefined && shortcutHint.length > 0 && (
        <span class="oide-empty-shortcut">
          Tastenkürzel: <kbd class="oide-kbd">{shortcutHint}</kbd>
        </span>
      )}
    </div>
  );
}

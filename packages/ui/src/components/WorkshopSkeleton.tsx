export interface WorkshopSkeletonProps {
  /** Accessible German status label announced to screen readers while loading. */
  readonly labelDe?: string;
  /** Whether to render the 2-pane silhouette (editor + output/stage). Defaults to true. */
  readonly showSecondaryPane?: boolean;
  readonly class?: string;
}

const EDITOR_LINE_WIDTHS = ["58%", "74%", "46%", "82%", "64%", "52%", "70%"] as const;

/**
 * Calm 2-pane loading silhouette (`role="status"`, `aria-busy="true"`) designed
 * for lazy-loaded workshops (#57) and async workspace fetches (#72).
 * Automatically becomes static under `prefers-reduced-motion: reduce` and `[data-motion="reduce"]`.
 */
export function WorkshopSkeleton({
  labelDe = "Werkstatt wird geladen…",
  showSecondaryPane = true,
  class: className,
}: WorkshopSkeletonProps) {
  const rootClass = [
    "oide-workshop-skeleton",
    showSecondaryPane ? "" : "oide-workshop-skeleton--single",
    className ?? "",
  ]
    .filter((part) => part.length > 0)
    .join(" ");

  return (
    <div
      class={rootClass}
      role="status"
      aria-busy="true"
      aria-live="polite"
      aria-label={labelDe}
    >
      <span class="oide-sr-only">{labelDe}</span>
      <div class="oide-skeleton-pane oide-skeleton-pane--primary" aria-hidden="true">
        <div class="oide-skeleton-bar oide-skeleton-bar--header" />
        {EDITOR_LINE_WIDTHS.map((width, index) => (
          <div
            key={index}
            class="oide-skeleton-bar"
            style={{ width }}
          />
        ))}
      </div>
      {showSecondaryPane && (
        <div class="oide-skeleton-pane oide-skeleton-pane--secondary" aria-hidden="true">
          <div class="oide-skeleton-bar oide-skeleton-bar--header" style={{ width: "55%" }} />
          <div class="oide-skeleton-bar oide-skeleton-bar--card" />
          <div class="oide-skeleton-bar" style={{ width: "68%" }} />
          <div class="oide-skeleton-bar" style={{ width: "44%" }} />
        </div>
      )}
    </div>
  );
}

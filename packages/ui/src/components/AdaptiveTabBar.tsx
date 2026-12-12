import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { CheckIcon, MoreHorizontalIcon } from "./Icons.js";

export type AdaptiveTabCompactMode = "icon-active-label" | "overflow-only";

export interface AdaptiveTabItem {
  readonly id: string;
  readonly label: string;
  readonly shortLabel?: string;
  readonly ariaLabel?: string;
  readonly icon?: ComponentChildren;
  readonly badgeCount?: number;
  readonly disabled?: boolean;
}

export interface PartitionAdaptiveTabsOptions {
  readonly compactMode?: AdaptiveTabCompactMode;
  readonly minTabWidthPx?: number;
  readonly moreButtonWidthPx?: number;
  readonly gapPx?: number;
  readonly paddingPx?: number;
}

export interface PartitionedAdaptiveTabs {
  readonly visible: readonly AdaptiveTabItem[];
  readonly overflow: readonly AdaptiveTabItem[];
  readonly useCompactLabels: boolean;
  readonly iconOnlyInactive: boolean;
  readonly activeInOverflow: boolean;
}

export function estimateTabWidthPx(
  item: AdaptiveTabItem,
  options: {
    readonly useShortLabel: boolean;
    readonly iconOnly: boolean;
    readonly minTabWidthPx: number;
  },
): number {
  const hasBadge = item.badgeCount !== undefined && item.badgeCount > 0;
  if (options.iconOnly && item.icon !== undefined) {
    return Math.max(options.minTabWidthPx, hasBadge ? 54 : 38);
  }
  const text =
    options.useShortLabel && item.shortLabel !== undefined && item.shortLabel.length > 0
      ? item.shortLabel
      : item.label;
  const textPx = Math.ceil(text.length * 7.5);
  const iconPx = item.icon !== undefined ? 20 : 0;
  const badgePx = hasBadge ? 28 : 0;
  const paddingPx = 22;
  return Math.max(options.minTabWidthPx, textPx + iconPx + badgePx + paddingPx);
}

function sumTabWidths(widths: readonly number[], gapPx: number): number {
  if (widths.length === 0) {
    return 0;
  }
  let total = 0;
  for (let i = 0; i < widths.length; i++) {
    total += widths[i]!;
  }
  return total + gapPx * (widths.length - 1);
}

/**
 * Pure three-stage tab partitioning algorithm for `<AdaptiveTabBar>`:
 * 1. Full labels if all tabs fit within `availableWidthPx`.
 * 2. Short labels (`shortLabel`) and optionally icon-only inactive tabs
 *    (when `compactMode === "icon-active-label"` and inactive tabs have icons),
 *    keeping the active tab's label visible.
 * 3. Overflow excess tabs into a `"Mehr"` popover menu while keeping the active
 *    tab visible whenever its width fits the remaining budget.
 */
export function partitionAdaptiveTabs(
  items: readonly AdaptiveTabItem[],
  activeId: string,
  availableWidthPx: number,
  options: PartitionAdaptiveTabsOptions = {},
): PartitionedAdaptiveTabs {
  if (items.length === 0 || !Number.isFinite(availableWidthPx) || availableWidthPx <= 0) {
    return {
      visible: items,
      overflow: [],
      useCompactLabels: false,
      iconOnlyInactive: false,
      activeInOverflow: false,
    };
  }

  const compactMode = options.compactMode ?? "icon-active-label";
  const minTabWidthPx = options.minTabWidthPx ?? 36;
  const moreButtonWidthPx = options.moreButtonWidthPx ?? 48;
  const gapPx = options.gapPx ?? 2;
  const paddingPx = options.paddingPx ?? 8;
  const budget = Math.max(0, availableWidthPx - paddingPx);

  // Stage 1: Full labels
  const fullWidths = items.map((item) =>
    estimateTabWidthPx(item, { useShortLabel: false, iconOnly: false, minTabWidthPx }),
  );
  if (sumTabWidths(fullWidths, gapPx) <= budget) {
    return {
      visible: items,
      overflow: [],
      useCompactLabels: false,
      iconOnlyInactive: false,
      activeInOverflow: false,
    };
  }

  // Stage 2a: Short labels
  const hasShortLabels = items.some(
    (item) => item.shortLabel !== undefined && item.shortLabel.length > 0,
  );
  if (hasShortLabels) {
    const shortWidths = items.map((item) =>
      estimateTabWidthPx(item, { useShortLabel: true, iconOnly: false, minTabWidthPx }),
    );
    if (sumTabWidths(shortWidths, gapPx) <= budget) {
      return {
        visible: items,
        overflow: [],
        useCompactLabels: true,
        iconOnlyInactive: false,
        activeInOverflow: false,
      };
    }
  }

  // Stage 2b: Icon-only inactive tabs (keep active tab label visible)
  const canUseIconOnly =
    compactMode === "icon-active-label" &&
    items.some((item) => item.id !== activeId && item.icon !== undefined);

  if (canUseIconOnly) {
    const iconWidths = items.map((item) =>
      estimateTabWidthPx(item, {
        useShortLabel: true,
        iconOnly: item.id !== activeId,
        minTabWidthPx,
      }),
    );
    if (sumTabWidths(iconWidths, gapPx) <= budget) {
      return {
        visible: items,
        overflow: [],
        useCompactLabels: true,
        iconOnlyInactive: true,
        activeInOverflow: false,
      };
    }
  }

  // Stage 3: Overflow excess tabs into "Mehr" popover
  const tabBudget = Math.max(0, budget - moreButtonWidthPx - gapPx);
  const measuredWidths = items.map((item) =>
    estimateTabWidthPx(item, {
      useShortLabel: true,
      iconOnly: canUseIconOnly && item.id !== activeId,
      minTabWidthPx,
    }),
  );

  const visibleIndices: number[] = [];
  let usedWidth = 0;

  for (let i = 0; i < items.length; i++) {
    const nextWidth = measuredWidths[i]!;
    const addedWidth = visibleIndices.length === 0 ? nextWidth : gapPx + nextWidth;
    if (usedWidth + addedWidth <= tabBudget) {
      visibleIndices.push(i);
      usedWidth += addedWidth;
    } else {
      break;
    }
  }

  // Ensure the active tab stays visible if it fits in the budget
  const activeIndex = items.findIndex((item) => item.id === activeId);
  if (activeIndex !== -1 && !visibleIndices.includes(activeIndex)) {
    const activeWidth = measuredWidths[activeIndex]!;
    if (activeWidth <= tabBudget) {
      const kept: number[] = [];
      let keptWidth = activeWidth;
      for (const idx of visibleIndices) {
        const w = measuredWidths[idx]!;
        if (keptWidth + gapPx + w <= tabBudget) {
          kept.push(idx);
          keptWidth += gapPx + w;
        } else {
          break;
        }
      }
      kept.push(activeIndex);
      visibleIndices.length = 0;
      for (const idx of kept) {
        visibleIndices.push(idx);
      }
    }
  }

  const visibleSet = new Set(visibleIndices);
  const visible: AdaptiveTabItem[] = [];
  const overflow: AdaptiveTabItem[] = [];
  for (let i = 0; i < items.length; i++) {
    if (visibleSet.has(i)) {
      visible.push(items[i]!);
    } else {
      overflow.push(items[i]!);
    }
  }

  const activeInOverflow = overflow.some((item) => item.id === activeId);

  return {
    visible,
    overflow,
    useCompactLabels: true,
    iconOnlyInactive: canUseIconOnly,
    activeInOverflow,
  };
}

export interface AdaptiveTabBarProps {
  readonly items: readonly AdaptiveTabItem[];
  readonly activeId: string;
  readonly onSelect: (id: string) => void;
  readonly ariaLabel: string;
  readonly compactMode?: AdaptiveTabCompactMode;
  readonly variant?: "tabs" | "segmented";
  readonly class?: string;
  readonly moreLabelDe?: string;
}

interface PopoverCoords {
  readonly top: number;
  readonly left: number;
}

/**
 * Reusable overflow-aware tab bar with `ResizeObserver` width adaptation,
 * keyboard arrow navigation, and a fixed-position `"Mehr"` overflow popover
 * that cannot be clipped by ancestor `overflow: hidden` containers.
 */
export function AdaptiveTabBar({
  items,
  activeId,
  onSelect,
  ariaLabel,
  compactMode = "icon-active-label",
  variant = "tabs",
  class: extraClass,
  moreLabelDe = "Mehr Ansichten",
}: AdaptiveTabBarProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const moreBtnRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [containerWidthPx, setContainerWidthPx] = useState<number>(0);
  const [overflowOpen, setOverflowOpen] = useState<boolean>(false);
  const [popoverCoords, setPopoverCoords] = useState<PopoverCoords | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (el === null) {
      return;
    }

    const updateWidth = (rawWidth: number) => {
      const rounded = Math.round(rawWidth);
      setContainerWidthPx((prev) => (Math.abs(prev - rounded) >= 2 ? rounded : prev));
    };

    updateWidth(el.getBoundingClientRect().width);

    if (typeof ResizeObserver === "undefined") {
      return;
    }

    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        updateWidth(entry.contentRect.width);
      }
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, []);

  const partitioned = useMemo(
    () =>
      partitionAdaptiveTabs(items, activeId, containerWidthPx, {
        compactMode,
      }),
    [items, activeId, containerWidthPx, compactMode],
  );

  // Close overflow popover automatically if resize makes all tabs fit.
  useEffect(() => {
    if (partitioned.overflow.length === 0 && overflowOpen) {
      setOverflowOpen(false);
    }
  }, [partitioned.overflow.length, overflowOpen]);

  const computePopoverCoords = useCallback((): PopoverCoords | null => {
    const btn = moreBtnRef.current;
    if (btn === null || typeof window === "undefined") {
      return null;
    }
    const rect = btn.getBoundingClientRect();
    const estimatedWidth = 220;
    const left = Math.max(
      8,
      Math.min(rect.right - estimatedWidth, window.innerWidth - estimatedWidth - 8),
    );
    const top = Math.max(8, Math.min(rect.bottom + 6, window.innerHeight - 120));
    return { top: Math.round(top), left: Math.round(left) };
  }, []);

  // Close overflow popover on Escape (restoring focus) or outside pointerdown.
  useEffect(() => {
    if (!overflowOpen || typeof document === "undefined") {
      return;
    }
    setPopoverCoords(computePopoverCoords());

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOverflowOpen(false);
        moreBtnRef.current?.focus();
      }
    };
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (
        popoverRef.current !== null &&
        !popoverRef.current.contains(target) &&
        moreBtnRef.current !== null &&
        !moreBtnRef.current.contains(target)
      ) {
        setOverflowOpen(false);
      }
    };
    const handleReposition = () => {
      setPopoverCoords(computePopoverCoords());
    };

    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("resize", handleReposition, { passive: true });
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("resize", handleReposition);
    };
  }, [computePopoverCoords, overflowOpen]);

  const handleTabKeyDown = useCallback(
    (event: KeyboardEvent, index: number) => {
      const count = partitioned.visible.length;
      if (count <= 1) {
        return;
      }
      let nextIndex: number | null = null;
      if (event.key === "ArrowRight") {
        nextIndex = (index + 1) % count;
      } else if (event.key === "ArrowLeft") {
        nextIndex = (index - 1 + count) % count;
      } else if (event.key === "Home") {
        nextIndex = 0;
      } else if (event.key === "End") {
        nextIndex = count - 1;
      }
      if (nextIndex !== null) {
        event.preventDefault();
        const targetItem = partitioned.visible[nextIndex];
        if (targetItem !== undefined && !targetItem.disabled) {
          onSelect(targetItem.id);
        }
        tabRefs.current[nextIndex]?.focus();
      }
    },
    [onSelect, partitioned.visible],
  );

  const overflowBadgeTotal = partitioned.overflow.reduce(
    (acc, item) => acc + (item.badgeCount ?? 0),
    0,
  );

  const rootClasses = [
    "oide-adaptive-tabs",
    variant === "segmented" ? "oide-adaptive-tabs--segmented" : "",
    extraClass ?? "",
  ]
    .filter((c) => c.length > 0)
    .join(" ");

  return (
    <div ref={containerRef} class={rootClasses} role="tablist" aria-label={ariaLabel}>
      {partitioned.visible.map((item, idx) => {
        const isActive = item.id === activeId;
        const hideLabel =
          partitioned.iconOnlyInactive && !isActive && item.icon !== undefined;
        const displayLabel =
          partitioned.useCompactLabels && item.shortLabel !== undefined && item.shortLabel.length > 0
            ? item.shortLabel
            : item.label;
        const fullTitle = item.ariaLabel ?? item.label;

        return (
          <button
            key={item.id}
            ref={(el) => {
              tabRefs.current[idx] = el;
            }}
            type="button"
            role="tab"
            class={`oide-tab${hideLabel ? " oide-adaptive-tab-icon-only" : ""}`}
            aria-selected={isActive}
            aria-label={fullTitle}
            title={fullTitle}
            tabIndex={isActive ? 0 : -1}
            disabled={item.disabled}
            onClick={() => onSelect(item.id)}
            onKeyDown={(event) => handleTabKeyDown(event, idx)}
          >
            {item.icon !== undefined ? item.icon : null}
            {!hideLabel ? <span>{displayLabel}</span> : null}
            {item.badgeCount !== undefined && item.badgeCount > 0 ? (
              <span class="oide-adaptive-tab-badge">{item.badgeCount}</span>
            ) : null}
          </button>
        );
      })}

      {partitioned.overflow.length > 0 ? (
        <>
          <button
            ref={moreBtnRef}
            type="button"
            class="oide-tab oide-adaptive-tab-more"
            aria-label={moreLabelDe}
            title={moreLabelDe}
            aria-haspopup="menu"
            aria-expanded={overflowOpen}
            data-active-overflow={partitioned.activeInOverflow ? "true" : "false"}
            onClick={() => setOverflowOpen((prev) => !prev)}
          >
            <MoreHorizontalIcon size={15} />
            {partitioned.activeInOverflow || overflowBadgeTotal > 0 ? (
              <span class="oide-adaptive-tab-badge">
                {overflowBadgeTotal > 0 ? overflowBadgeTotal : "•"}
              </span>
            ) : null}
          </button>

          {overflowOpen ? (
            <div
              ref={popoverRef}
              class="oide-menu-popover oide-adaptive-tab-popover"
              role="menu"
              aria-label={moreLabelDe}
              style={
                popoverCoords !== null
                  ? { top: `${popoverCoords.top}px`, left: `${popoverCoords.left}px` }
                  : undefined
              }
            >
              {partitioned.overflow.map((item) => {
                const isActive = item.id === activeId;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="menuitemradio"
                    class="oide-menu-item"
                    aria-checked={isActive}
                    aria-label={item.ariaLabel ?? item.label}
                    disabled={item.disabled}
                    onClick={() => {
                      setOverflowOpen(false);
                      onSelect(item.id);
                    }}
                  >
                    {item.icon !== undefined ? (
                      <span class="oide-menu-item-icon">{item.icon}</span>
                    ) : null}
                    <span class="oide-menu-item-label">
                      {item.label}
                      {item.badgeCount !== undefined && item.badgeCount > 0
                        ? ` (${item.badgeCount})`
                        : ""}
                    </span>
                    {isActive ? (
                      <span class="oide-menu-item-check">
                        <CheckIcon size={14} />
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

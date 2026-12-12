import type { ComponentChildren } from "preact";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "preact/hooks";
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
  /** When true, this tab always keeps a visible text label and never collapses to icon-only (#129). */
  readonly alwaysShowLabel?: boolean;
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
  if (options.iconOnly && item.icon !== undefined && item.alwaysShowLabel !== true) {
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
  const moreButtonWidthPx = options.moreButtonWidthPx ?? 96;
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

  // Stage 2b: Icon-only inactive tabs (keep active tab & alwaysShowLabel tabs readable;
  // avoid aggressive icon-only collapse at laptop widths >= 360px by preferring overflow with labels, #129).
  const allowIconOnlyAtWidth = availableWidthPx < 360;
  const canUseIconOnly =
    compactMode === "icon-active-label" &&
    allowIconOnlyAtWidth &&
    items.some(
      (item) =>
        item.id !== activeId && item.icon !== undefined && item.alwaysShowLabel !== true,
    );

  if (canUseIconOnly) {
    const iconWidths = items.map((item) =>
      estimateTabWidthPx(item, {
        useShortLabel: true,
        iconOnly: item.id !== activeId && item.alwaysShowLabel !== true,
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
      iconOnly: canUseIconOnly && item.id !== activeId && item.alwaysShowLabel !== true,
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

export interface PopoverRectLike {
  readonly top: number;
  readonly bottom: number;
  readonly right: number;
}

export interface AdaptivePopoverLayout {
  readonly top?: number;
  readonly bottom?: number;
  readonly right: number;
  readonly maxHeight: number;
  readonly placement: "below" | "above";
}

const POPOVER_VIEWPORT_MARGIN_PX = 8;
const POPOVER_TRIGGER_GAP_PX = 6;
const POPOVER_FLIP_THRESHOLD_PX = 200;

/**
 * Pure viewport-aware popover positioning for `<AdaptiveTabBar>`:
 * - Anchors `right` cleanly within the viewport (clamped so 320/390px screens never clip).
 * - Flips above the trigger when space below is smaller than space above and below 200px.
 * - Caps `maxHeight` to the available vertical space so the menu scrolls cleanly.
 */
export function computeAdaptivePopoverLayout(
  triggerRect: PopoverRectLike,
  viewportWidth: number,
  viewportHeight: number,
): AdaptivePopoverLayout {
  const margin = POPOVER_VIEWPORT_MARGIN_PX;
  const gap = POPOVER_TRIGGER_GAP_PX;
  const spaceBelow = Math.max(0, viewportHeight - triggerRect.bottom - margin - gap);
  const spaceAbove = Math.max(0, triggerRect.top - margin - gap);
  const placeAbove = spaceBelow < spaceAbove && spaceBelow < POPOVER_FLIP_THRESHOLD_PX;

  const minReadableWidth = Math.min(200, Math.max(0, viewportWidth - margin * 2));
  const maxRightOffset = Math.max(margin, viewportWidth - minReadableWidth - margin);
  const rawRight = Math.round(viewportWidth - triggerRect.right);
  const right = Math.max(margin, Math.min(rawRight, maxRightOffset));

  if (placeAbove) {
    return {
      bottom: Math.max(margin, Math.round(viewportHeight - triggerRect.top + gap)),
      right,
      maxHeight: Math.max(80, Math.floor(spaceAbove)),
      placement: "above",
    };
  }

  return {
    top: Math.max(margin, Math.round(triggerRect.bottom + gap)),
    right,
    maxHeight: Math.max(80, Math.floor(spaceBelow)),
    placement: "below",
  };
}

/**
 * Finds the next enabled item index for keyboard navigation (`Arrow*`, `Home`, `End`),
 * skipping `disabled` items. Returns `-1` if all items are disabled or list is empty.
 */
export function findNextEnabledIndex(
  items: readonly Pick<AdaptiveTabItem, "disabled">[],
  currentIndex: number,
  direction: "next" | "prev" | "first" | "last",
): number {
  const count = items.length;
  if (count === 0) {
    return -1;
  }
  if (direction === "first") {
    for (let i = 0; i < count; i++) {
      if (!items[i]!.disabled) {
        return i;
      }
    }
    return -1;
  }
  if (direction === "last") {
    for (let i = count - 1; i >= 0; i--) {
      if (!items[i]!.disabled) {
        return i;
      }
    }
    return -1;
  }
  const step = direction === "next" ? 1 : -1;
  for (let offset = 1; offset <= count; offset++) {
    const candidate = (currentIndex + step * offset + count) % count;
    if (!items[candidate]!.disabled) {
      return candidate;
    }
  }
  return -1;
}

/**
 * Computes the roving `tabIndex` (0 or -1) for a visible tab item.
 * When the active tab is in overflow (or disabled), the first enabled visible tab
 * receives `tabIndex={0}` so the tablist remains keyboard-reachable via `Tab`.
 */
export function getVisibleTabTabIndex(
  visibleItems: readonly AdaptiveTabItem[],
  activeId: string,
  index: number,
): 0 | -1 {
  const item = visibleItems[index];
  if (item === undefined || item.disabled) {
    return -1;
  }
  const activeVisibleIndex = visibleItems.findIndex(
    (candidate) => candidate.id === activeId && !candidate.disabled,
  );
  if (activeVisibleIndex !== -1) {
    return index === activeVisibleIndex ? 0 : -1;
  }
  const firstEnabledIndex = findNextEnabledIndex(visibleItems, 0, "first");
  return index === firstEnabledIndex ? 0 : -1;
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
  const menuItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [containerWidthPx, setContainerWidthPx] = useState<number>(0);
  const [overflowOpen, setOverflowOpen] = useState<boolean>(false);
  const [popoverLayout, setPopoverLayout] = useState<AdaptivePopoverLayout | null>(null);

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

    let rafId: number | null = null;
    const observer = new ResizeObserver((entries) => {
      const lastEntry = entries[entries.length - 1];
      if (lastEntry === undefined) {
        return;
      }
      const nextWidth = lastEntry.contentRect.width;
      if (typeof requestAnimationFrame === "function") {
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
        }
        rafId = requestAnimationFrame(() => {
          rafId = null;
          updateWidth(nextWidth);
        });
      } else {
        updateWidth(nextWidth);
      }
    });
    observer.observe(el);
    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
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

  const computeCurrentLayout = useCallback((): AdaptivePopoverLayout | null => {
    const btn = moreBtnRef.current;
    if (btn === null || typeof window === "undefined") {
      return null;
    }
    return computeAdaptivePopoverLayout(
      btn.getBoundingClientRect(),
      window.innerWidth,
      window.innerHeight,
    );
  }, []);

  // Synchronously position the popover before paint (zero 1-frame jump) and focus first enabled menu item.
  useLayoutEffect(() => {
    if (!overflowOpen) {
      return;
    }
    setPopoverLayout(computeCurrentLayout());
    const firstEnabled = findNextEnabledIndex(partitioned.overflow, 0, "first");
    if (firstEnabled !== -1) {
      menuItemRefs.current[firstEnabled]?.focus();
    }
  }, [computeCurrentLayout, overflowOpen, partitioned.overflow]);

  // Close overflow popover on Escape (restoring focus) or outside pointerdown, and reposition on resize/scroll.
  useEffect(() => {
    if (!overflowOpen || typeof document === "undefined") {
      return;
    }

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
      setPopoverLayout(computeCurrentLayout());
    };

    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("resize", handleReposition, { passive: true });
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("resize", handleReposition);
    };
  }, [computeCurrentLayout, overflowOpen]);

  const handleTabKeyDown = useCallback(
    (event: KeyboardEvent, index: number) => {
      let direction: "next" | "prev" | "first" | "last" | null = null;
      if (event.key === "ArrowRight") {
        direction = "next";
      } else if (event.key === "ArrowLeft") {
        direction = "prev";
      } else if (event.key === "Home") {
        direction = "first";
      } else if (event.key === "End") {
        direction = "last";
      }
      if (direction === null) {
        return;
      }
      const nextIndex = findNextEnabledIndex(partitioned.visible, index, direction);
      if (nextIndex !== -1) {
        event.preventDefault();
        const targetItem = partitioned.visible[nextIndex];
        if (targetItem !== undefined) {
          onSelect(targetItem.id);
        }
        tabRefs.current[nextIndex]?.focus();
      }
    },
    [onSelect, partitioned.visible],
  );

  const handleMenuItemKeyDown = useCallback(
    (event: KeyboardEvent, index: number) => {
      let direction: "next" | "prev" | "first" | "last" | null = null;
      if (event.key === "ArrowDown") {
        direction = "next";
      } else if (event.key === "ArrowUp") {
        direction = "prev";
      } else if (event.key === "Home") {
        direction = "first";
      } else if (event.key === "End") {
        direction = "last";
      }
      if (direction === null) {
        return;
      }
      const nextIndex = findNextEnabledIndex(partitioned.overflow, index, direction);
      if (nextIndex !== -1) {
        event.preventDefault();
        menuItemRefs.current[nextIndex]?.focus();
      }
    },
    [partitioned.overflow],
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
          partitioned.iconOnlyInactive &&
          !isActive &&
          item.icon !== undefined &&
          item.alwaysShowLabel !== true;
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
            tabIndex={getVisibleTabTabIndex(partitioned.visible, activeId, idx)}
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
            <span class="oide-adaptive-tab-more-label">
              {partitioned.activeInOverflow
                ? (partitioned.overflow.find((item) => item.id === activeId)?.shortLabel ??
                  partitioned.overflow.find((item) => item.id === activeId)?.label ??
                  "Mehr")
                : "Mehr"}
            </span>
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
              data-placement={popoverLayout?.placement ?? "below"}
              style={
                popoverLayout !== null
                  ? {
                      ...(popoverLayout.top !== undefined
                        ? { top: `${popoverLayout.top}px`, bottom: "auto" }
                        : { top: "auto", bottom: `${popoverLayout.bottom}px` }),
                      left: "auto",
                      right: `${popoverLayout.right}px`,
                      maxWidth: "min(280px, calc(100vw - 16px))",
                      maxHeight: `${popoverLayout.maxHeight}px`,
                      overflowY: "auto",
                    }
                  : undefined
              }
            >
              {partitioned.overflow.map((item, idx) => {
                const isActive = item.id === activeId;
                return (
                  <button
                    key={item.id}
                    ref={(el) => {
                      menuItemRefs.current[idx] = el;
                    }}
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
                    onKeyDown={(event) => handleMenuItemKeyDown(event, idx)}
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

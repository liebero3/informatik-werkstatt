/**
 * Platform-aware run shortcut helpers (`Ctrl+Enter` / `Cmd+Enter`) for all
 * code workbenches. Pure, zero-storage, and SSR/Node-safe.
 */

export const RUN_SHORTCUT_ARIA = "Control+Enter Meta+Enter";

export interface RunShortcutKeyEvent {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly repeat?: boolean;
  readonly isComposing?: boolean;
  readonly defaultPrevented?: boolean;
}

const APPLE_PLATFORM_RE = /Mac|iPad|iPhone|iPod/i;

/**
 * Detects macOS / iPadOS / iOS platforms (including iPadOS desktop-mode Safari
 * which reports `MacIntel` in `navigator.platform`).
 */
export function isApplePlatform(
  platformOverride?: string,
  userAgentOverride?: string,
): boolean {
  const nav = typeof navigator !== "undefined" ? navigator : undefined;
  const platform = platformOverride ?? nav?.platform ?? "";
  const userAgent = userAgentOverride ?? nav?.userAgent ?? "";
  return APPLE_PLATFORM_RE.test(platform) || APPLE_PLATFORM_RE.test(userAgent);
}

/**
 * Formats the primary run shortcut label for the current (or specified) platform:
 * `⌘↵` on Apple platforms, `Strg+Enter` on Windows/Linux/ChromeOS.
 */
export function formatRunShortcutLabel(apple?: boolean): string {
  const useApple = apple ?? isApplePlatform();
  return useApple ? "⌘↵" : "Strg+Enter";
}

/**
 * Formats a German button tooltip including the platform-appropriate run shortcut,
 * e.g. `Ausführen (Strg+Enter)` or `Ausführen (⌘↵)`.
 */
export function formatRunTooltipDe(
  actionLabel = "Ausführen",
  apple?: boolean,
): string {
  return `${actionLabel} (${formatRunShortcutLabel(apple)})`;
}

/**
 * Checks whether a keyboard event represents a clean `Ctrl+Enter` or `Cmd+Enter`
 * run shortcut (ignoring held-key repeats, IME composition, extra modifiers, and
 * already-handled events).
 */
export function isRunShortcutEvent(event: RunShortcutKeyEvent): boolean {
  if (event.defaultPrevented === true) {
    return false;
  }
  if (event.repeat === true || event.isComposing === true) {
    return false;
  }
  if (event.key !== "Enter") {
    return false;
  }
  if (event.altKey || event.shiftKey) {
    return false;
  }
  return event.ctrlKey || event.metaKey;
}

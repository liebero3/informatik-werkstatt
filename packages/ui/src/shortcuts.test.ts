import { describe, expect, it } from "vitest";
import { UI_PROFILE_MANIFESTS, resolveEffectiveUiConfig } from "./profiles.js";
import {
  formatRunShortcutLabel,
  formatRunTooltipDe,
  isApplePlatform,
  isRunShortcutEvent,
} from "./shortcuts.js";

describe("shortcuts helpers (Issue #48)", () => {
  it("detects Apple platforms including iPadOS MacIntel and non-Apple platforms", () => {
    expect(isApplePlatform("MacIntel", "")).toBe(true);
    expect(isApplePlatform("iPad", "")).toBe(true);
    expect(isApplePlatform("", "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)")).toBe(true);
    expect(isApplePlatform("Win32", "Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe(false);
    expect(isApplePlatform("Linux x86_64", "Mozilla/5.0 (X11; Linux x86_64)")).toBe(false);
  });

  it("formats platform-specific shortcut labels and German tooltips", () => {
    expect(formatRunShortcutLabel(true)).toBe("⌘↵");
    expect(formatRunShortcutLabel(false)).toBe("Strg+Enter");
    expect(formatRunTooltipDe("Ausführen", true)).toBe("Ausführen (⌘↵)");
    expect(formatRunTooltipDe("Ausführen", false)).toBe("Ausführen (Strg+Enter)");
  });

  it("matches clean Ctrl+Enter and Cmd+Enter events while rejecting invalid modifiers and repeats", () => {
    expect(
      isRunShortcutEvent({
        key: "Enter",
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: false,
      }),
    ).toBe(true);

    expect(
      isRunShortcutEvent({
        key: "Enter",
        ctrlKey: false,
        metaKey: true,
        altKey: false,
        shiftKey: false,
      }),
    ).toBe(true);

    // Reject plain Enter, Shift+Ctrl+Enter, Alt+Ctrl+Enter, repeat, IME composing, defaultPrevented
    expect(
      isRunShortcutEvent({
        key: "Enter",
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
      }),
    ).toBe(false);

    expect(
      isRunShortcutEvent({
        key: "Enter",
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: true,
      }),
    ).toBe(false);

    expect(
      isRunShortcutEvent({
        key: "Enter",
        ctrlKey: true,
        metaKey: false,
        altKey: true,
        shiftKey: false,
      }),
    ).toBe(false);

    expect(
      isRunShortcutEvent({
        key: "Enter",
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        repeat: true,
      }),
    ).toBe(false);

    expect(
      isRunShortcutEvent({
        key: "Enter",
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        isComposing: true,
      }),
    ).toBe(false);

    expect(
      isRunShortcutEvent({
        key: "Enter",
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        defaultPrevented: true,
      }),
    ).toBe(false);
  });
});

describe("showVmMetrics profile defaults (Issue #53)", () => {
  it("hides VM metrics for explorer/workshop and enables them for sek2", () => {
    expect(UI_PROFILE_MANIFESTS.explorer.showVmMetrics).toBe(false);
    expect(UI_PROFILE_MANIFESTS.workshop.showVmMetrics).toBe(false);
    expect(UI_PROFILE_MANIFESTS.sek2.showVmMetrics).toBe(true);

    const workshopCfg = resolveEffectiveUiConfig({
      profile: "workshop",
      preset: "practice",
      sharedDevice: false,
      hostKind: "standalone",
    });
    expect(workshopCfg.showVmMetrics).toBe(false);

    const sek2Cfg = resolveEffectiveUiConfig({
      profile: "sek2",
      preset: "practice",
      sharedDevice: false,
      hostKind: "standalone",
    });
    expect(sek2Cfg.showVmMetrics).toBe(true);

    const overridden = resolveEffectiveUiConfig({
      profile: "workshop",
      preset: "practice",
      sharedDevice: false,
      hostKind: "standalone",
      overrides: { showVmMetrics: true },
    });
    expect(overridden.showVmMetrics).toBe(true);
  });
});

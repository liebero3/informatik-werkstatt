import { describe, expect, it } from "vitest";
import {
  UI_PROFILE_MANIFESTS,
  resolveEffectiveUiConfig,
} from "./profiles.js";

describe("UI_PROFILE_MANIFESTS & resolveEffectiveUiConfig", () => {
  it("enforces CR2-02 hard TopBar budgets and touch targets across all 3 profiles", () => {
    expect(UI_PROFILE_MANIFESTS.explorer.topBarMaxItems).toBeLessThanOrEqual(5);
    expect(UI_PROFILE_MANIFESTS.explorer.touchTargetMinPx).toBeGreaterThanOrEqual(48);
    expect(UI_PROFILE_MANIFESTS.explorer.showFileTree).toBe(false);
    expect(UI_PROFILE_MANIFESTS.explorer.gitLevel).toBe("none");

    expect(UI_PROFILE_MANIFESTS.workshop.topBarMaxItems).toBeLessThanOrEqual(7);
    expect(UI_PROFILE_MANIFESTS.workshop.touchTargetMinPx).toBeGreaterThanOrEqual(40);
    expect(UI_PROFILE_MANIFESTS.workshop.gitLevel).toBe("milestones");
    expect(UI_PROFILE_MANIFESTS.workshop.codeIntelligence).toBe("basic");

    expect(UI_PROFILE_MANIFESTS.sek2.topBarMaxItems).toBeLessThanOrEqual(9);
    expect(UI_PROFILE_MANIFESTS.sek2.touchTargetMinPx).toBeGreaterThanOrEqual(32);
    expect(UI_PROFILE_MANIFESTS.sek2.pinnableDrawer).toBe(true);
    expect(UI_PROFILE_MANIFESTS.sek2.codeIntelligence).toBe("full-ide");
  });

  it("never allows assignment overrides to exceed the base profile TopBar budget", () => {
    const explorer = resolveEffectiveUiConfig({
      profile: "explorer",
      preset: "practice",
      sharedDevice: false,
      hostKind: "standalone",
      overrides: { topBarMaxItems: 20 },
    });
    expect(explorer.topBarMaxItems).toBe(5);

    const workshop = resolveEffectiveUiConfig({
      profile: "workshop",
      preset: "practice",
      sharedDevice: false,
      hostKind: "standalone",
      overrides: { topBarMaxItems: 12 },
    });
    expect(workshop.topBarMaxItems).toBe(7);

    const sek2 = resolveEffectiveUiConfig({
      profile: "sek2",
      preset: "practice",
      sharedDevice: false,
      hostKind: "standalone",
      overrides: { topBarMaxItems: 6 },
    });
    expect(sek2.topBarMaxItems).toBe(6);
  });

  it("applies pedagogical preset cascade for abitur_training and exam", () => {
    const abitur = resolveEffectiveUiConfig({
      profile: "sek2",
      preset: "abitur_training",
      sharedDevice: false,
      hostKind: "standalone",
    });
    expect(abitur.reducedAutocomplete).toBe(true);
    expect(abitur.codeIntelligence).toBe("basic");
    expect(abitur.examMode).toBe(false);

    const exam = resolveEffectiveUiConfig({
      profile: "sek2",
      preset: "exam",
      sharedDevice: false,
      hostKind: "ipad-app",
    });
    expect(exam.examMode).toBe(true);
    expect(exam.reducedAutocomplete).toBe(true);
    expect(exam.codeIntelligence).toBe("none");
    expect(exam.gitLevel).toBe("none");
  });

  it("enforces zero local storage and shared wipe button when sharedDevice is true", () => {
    const shared = resolveEffectiveUiConfig({
      profile: "workshop",
      preset: "practice",
      sharedDevice: true,
      hostKind: "standalone",
    });
    expect(shared.allowLocalStorage).toBe(false);
    expect(shared.showSharedWipeButton).toBe(true);
    expect(shared.sharedDevice).toBe(true);
  });

  it("strips auth/git/drawer/storage chrome for embed hostKind", () => {
    const embed = resolveEffectiveUiConfig({
      profile: "sek2",
      preset: "practice",
      sharedDevice: false,
      hostKind: "embed",
    });
    expect(embed.allowLocalStorage).toBe(false);
    expect(embed.showFileTree).toBe(false);
    expect(embed.pinnableDrawer).toBe(false);
    expect(embed.gitLevel).toBe("none");
    expect(embed.showBugButton).toBe(false);
    expect(embed.topBarMaxItems).toBeLessThanOrEqual(4);
  });
});

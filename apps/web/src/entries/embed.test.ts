import { describe, expect, it } from "vitest";
import type { EmbedFrameToHostMessage } from "@oide/contracts/embed-protocol";
import {
  EMBED_UNSUPPORTED_RUN_MESSAGE_DE,
  EMBED_UNSUPPORTED_TESTS_MESSAGE_DE,
  computeExpandedEmbedHeightPx,
  decodeEmbedHashState,
  defaultEmbedFileForModule,
  defaultEmbedFilePathForModule,
  embedNoticeDe,
  embedWorkbenchHref,
  isCompactEmbedHeight,
  isEmbedStageDemoParam,
  resolveEmbedModuleKind,
  resolveEmbedStageDemo,
  resolveEmbedTemplate,
  resolveEmbedViewMode,
  resolveInitialEmbedTheme,
} from "./embed-helpers.js";
import { encodeInlineCodeState } from "./loader.js";

describe("Zone-3 embed-helpers (#109 honest embed & accurate filenames)", () => {
  it("resolves /e/:module and ?module= to accurate ModuleKind and EmbedViewMode", () => {
    expect(resolveEmbedModuleKind("/e/java", "")).toBe("java");
    expect(resolveEmbedModuleKind("/e/java/intro", "")).toBe("java");
    expect(resolveEmbedModuleKind("/e/python", "")).toBe("python");
    expect(resolveEmbedModuleKind("/e/sql", "")).toBe("sql");
    expect(resolveEmbedModuleKind("/e/web", "")).toBe("web");
    expect(resolveEmbedModuleKind("/e/blocks", "")).toBe("blocks");
    expect(resolveEmbedModuleKind("/e/struktogramm", "")).toBe("struktogramm");
    expect(resolveEmbedModuleKind("/e/automata", "")).toBe("automata");
    expect(resolveEmbedModuleKind("/embed.html", "?module=java")).toBe("java");
    expect(resolveEmbedModuleKind("/embed.html", "")).toBe("python");

    expect(resolveEmbedViewMode("/e/sql", "")).toBe("sql");
    expect(resolveEmbedViewMode("/e/stage", "?demo=grid")).toBe("stage");
    expect(resolveEmbedViewMode("/e/java", "")).toBe("code");
    expect(resolveEmbedViewMode("/embed.html", "?module=sql")).toBe("sql");
  });

  it("maps every language to its canonical filename (Java -> Main.java, never main.py)", () => {
    expect(defaultEmbedFilePathForModule("java")).toBe("Main.java");
    expect(defaultEmbedFileForModule("java").path).toBe("Main.java");
    expect(defaultEmbedFileForModule("java").content).toContain("class Main");

    expect(defaultEmbedFilePathForModule("python")).toBe("main.py");
    expect(defaultEmbedFilePathForModule("sql")).toBe("query.sql");
    expect(defaultEmbedFilePathForModule("web")).toBe("index.html");
    expect(defaultEmbedFilePathForModule("blocks")).toBe("blocks.json");
    expect(defaultEmbedFilePathForModule("struktogramm")).toBe("diagram.json");
    expect(defaultEmbedFilePathForModule("automata")).toBe("automaton.json");
  });

  it("round-trips inline code hash state encoded by loader.ts including UTF-8 umlauts", () => {
    const javaCode = 'public class Main {\n  // Grüße aus der Q1\n}\n';
    const encoded = encodeInlineCodeState("java", javaCode);
    const decoded = decodeEmbedHashState(`#s=${encoded}`);
    expect(decoded).not.toBeNull();
    expect(decoded?.moduleKind).toBe("java");
    expect(decoded?.files).toEqual([{ path: "Main.java", content: javaCode }]);

    expect(decodeEmbedHashState("")).toBeNull();
    expect(decodeEmbedHashState("#s=v1.!!!invalid!!!")).toBeNull();
    expect(decodeEmbedHashState("#other=1")).toBeNull();
  });

  it("resolves initial theme including legacy high-contrast alias and stage demos", () => {
    expect(resolveInitialEmbedTheme("?theme=dark")).toBe("dark");
    expect(resolveInitialEmbedTheme("?theme=hc-dark")).toBe("hc-dark");
    expect(resolveInitialEmbedTheme("?theme=high-contrast")).toBe("hc-light");
    expect(resolveInitialEmbedTheme("?theme=unknown")).toBe("light");

    expect(resolveEmbedStageDemo("turtle")).toBe("koch");
    expect(resolveEmbedStageDemo("grid")).toBe("grid-maze");
    expect(resolveEmbedStageDemo("sprite")).toBe("sprite-2d");
    expect(resolveEmbedStageDemo("plot")).toBe("plot-demo");
    expect(resolveEmbedStageDemo("invalid")).toBe("koch");
    expect(resolveEmbedStageDemo(" Grid ")).toBe("grid-maze");

    expect(isEmbedStageDemoParam(" Grid ")).toBe(true);
    for (const raw of [null, "", "   ", "invalid", "toString"]) {
      expect(isEmbedStageDemoParam(raw)).toBe(false);
    }
  });

  it("explains content the embed cannot show and links to the matching workbench page", () => {
    expect(resolveEmbedTemplate("?template=%20q1-db/instahub-u1%20")).toBe("q1-db/instahub-u1");
    expect(resolveEmbedTemplate("?template=%20")).toBeNull();
    expect(resolveEmbedTemplate("")).toBeNull();

    for (const viewMode of ["code", "sql", "stage"] as const) {
      expect(embedNoticeDe("q1-db/instahub-u1", viewMode, "python", true)).toContain("q1-db/instahub-u1");
    }
    for (const moduleKind of ["blocks", "struktogramm", "automata"] as const) {
      expect(embedNoticeDe(null, "code", moduleKind, false)).toContain("nicht grafisch anzeigen");
    }
    for (const moduleKind of ["java", "python", "web"] as const) {
      expect(embedNoticeDe(null, "code", moduleKind, true)).toBeNull();
    }
    expect(embedNoticeDe(null, "stage", "python", false)).toBeNull();
    expect(embedNoticeDe(null, "stage", "python", true)).toContain("eigenen Code nicht ausführen");
    expect(embedNoticeDe(null, "sql", "sql", true)).toBeNull();

    expect(embedWorkbenchHref(null, "java")).toBe("/e/werkbank/java");
    expect(embedWorkbenchHref("q1-db/instahub-u1", "sql")).toBe("/e/werkbank");
  });

  it("constructs honest unsupported run/test protocol messages conforming to EmbedFrameToHostMessage", () => {
    const unsupportedRun: EmbedFrameToHostMessage = {
      type: "oide:run-complete",
      protocolVersion: 1,
      status: "unsupported",
      executed: false,
      stdout: "",
      stderr: EMBED_UNSUPPORTED_RUN_MESSAGE_DE,
      diagnosticCount: 0,
    };
    expect(unsupportedRun.status).toBe("unsupported");
    expect(unsupportedRun.executed).toBe(false);

    const unsupportedTests: EmbedFrameToHostMessage = {
      type: "oide:tests-complete",
      protocolVersion: 1,
      passed: false,
      passedCount: 0,
      totalCount: 0,
      status: "unsupported",
      executed: false,
      message: EMBED_UNSUPPORTED_TESTS_MESSAGE_DE,
    };
    expect(unsupportedTests.passed).toBe(false);
    expect(unsupportedTests.passedCount).toBe(0);
    expect(unsupportedTests.totalCount).toBe(0);
    expect(unsupportedTests.status).toBe("unsupported");
    expect(unsupportedTests.executed).toBe(false);
  });

  it("detects compact embed heights (320px, 420px) and computes safe expanded heights (#130)", () => {
    expect(isCompactEmbedHeight(320)).toBe(true);
    expect(isCompactEmbedHeight(420)).toBe(true);
    expect(isCompactEmbedHeight(460)).toBe(true);
    expect(isCompactEmbedHeight(461)).toBe(false);
    expect(isCompactEmbedHeight(680)).toBe(false);
    expect(isCompactEmbedHeight(0)).toBe(false);

    expect(computeExpandedEmbedHeightPx(320, 900)).toBe(702);
    expect(computeExpandedEmbedHeightPx(420, 600)).toBe(660);
    expect(computeExpandedEmbedHeightPx(320, 2000)).toBe(960);
    expect(computeExpandedEmbedHeightPx(320)).toBe(680);
  });
});

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { beforeEach, describe, expect, it } from "vitest";

/**
 * Checks for the parts of `apps/ipad` that can be verified without a Swift toolchain:
 * the injected bridge script (plain JavaScript) and the configuration files.
 */
const IPAD_ROOT = join(import.meta.dirname, "../apps/ipad");

function readIpadFile(relativePath: string): string {
  return readFileSync(join(IPAD_ROOT, relativePath), "utf8");
}

function extractBridgeScript(): string {
  const source = readIpadFile("Sources/Web/OideWebView.swift");
  const literal = /func makeBridgeBootstrapScript[\s\S]*?return """\n([\s\S]*?)\n\s*"""/.exec(source);
  if (literal === null) {
    throw new Error("bridge bootstrap script not found in OideWebView.swift");
  }
  return literal[1]!
    .replace("\\(originJson)", '"https://ide.example.org"')
    .replace("\\(handlerNameJson)", '"oideNativeV1"')
    .replace("\\(OideNativeBridgeVersion.current)", "1");
}

interface FakeElement {
  readonly closest: (selector: string) => FakeElement | null;
}

function fakeElement(insideEditor: boolean): FakeElement {
  const element: FakeElement = {
    closest: (selector) => (insideEditor && selector === ".cm-content" ? element : null),
  };
  return element;
}

describe("iPad bridge script: Tab belongs to the editor only while it has focus", () => {
  const editor = fakeElement(true);
  const runButton = fakeElement(false);
  let posted: unknown[];
  let now: number;
  let timers: { readonly at: number; readonly run: () => void }[];
  let listeners: Map<string, ((event: unknown) => void)[]>;
  let setEditorContext: (context: unknown) => void;
  let fakeDocument: { activeElement: FakeElement | null; addEventListener: unknown };

  function emit(type: string, event: unknown = {}): void {
    for (const listener of listeners.get(type) ?? []) {
      listener(event);
    }
  }

  function moveFocus(target: FakeElement | null): void {
    fakeDocument.activeElement = null;
    emit("focusout");
    fakeDocument.activeElement = target;
    if (target !== null) {
      emit("focusin");
    }
  }

  function advance(ms: number): void {
    now += ms;
    const due = timers.filter((timer) => timer.at <= now);
    timers = timers.filter((timer) => timer.at > now);
    for (const timer of due) {
      timer.run();
    }
  }

  function editorFocused(): boolean {
    const last = posted.at(-1) as { editorFocused?: boolean } | undefined;
    return last?.editorFocused ?? false;
  }

  beforeEach(() => {
    posted = [];
    now = 1_000_000;
    timers = [];
    listeners = new Map();
    const addEventListener = (type: string, listener: (event: unknown) => void) => {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    };
    fakeDocument = { activeElement: null, addEventListener };
    const window: Record<string, unknown> = {
      location: { origin: "https://ide.example.org" },
      webkit: {
        messageHandlers: { oideNativeV1: { postMessage: (body: unknown) => posted.push(body) } },
      },
      addEventListener,
    };
    runInNewContext(extractBridgeScript(), {
      window,
      document: fakeDocument,
      Date: { now: () => now },
      setTimeout: (run: () => void, ms: number) => timers.push({ at: now + ms, run }),
    });
    ({ setEditorContext } = window["oideNative"] as {
      setEditorContext: (context: unknown) => void;
    });
  });

  it("reports editor focus and releases Tab as soon as a button has focus", () => {
    expect(editorFocused()).toBe(false);
    moveFocus(editor);
    expect(editorFocused()).toBe(true);
    moveFocus(runButton);
    expect(editorFocused()).toBe(false);
  });

  it("releases Tab for two seconds after Escape, like the web editor does", () => {
    moveFocus(editor);
    emit("keydown", { key: "Escape" });
    expect(editorFocused()).toBe(false);
    // Shift is part of Shift+Tab and must not end the release.
    emit("keydown", { key: "Shift" });
    expect(editorFocused()).toBe(false);
    advance(2_000);
    expect(editorFocused()).toBe(true);
  });

  it("claims Tab again when typing continues after Escape", () => {
    moveFocus(editor);
    emit("keydown", { key: "Escape" });
    emit("keydown", { key: "a" });
    expect(editorFocused()).toBe(true);
  });

  it("reports the focus again when a page is restored from the page cache", () => {
    moveFocus(editor);
    posted = [];
    emit("pageshow");
    expect(posted).toEqual([{ editorFocused: true }]);
  });

  it("reports the editor context again only when a page is restored from the page cache", () => {
    const context = { moduleKind: "java", readOnly: false, inExam: true };
    setEditorContext(context);
    posted = [];
    emit("pageshow", { persisted: false });
    expect(posted).toEqual([]);
    emit("pageshow", { persisted: true });
    expect(posted.map((body) => JSON.parse(body as string))).toEqual([
      { type: "setEditorContext", context },
    ]);
  });
});

/** Returns the source of one Swift function; its body ends at the closing brace of the same indentation. */
function swiftFunction(relativePath: string, signature: string): string {
  const source = readIpadFile(relativePath);
  const start = source.indexOf(signature);
  if (start < 0 || source.indexOf(signature, start + 1) >= 0) {
    throw new Error(`expected exactly one "${signature}" in ${relativePath}`);
  }
  return source.slice(start, source.indexOf("\n    }\n", start));
}

// Source checks only: they keep the wiring in place, but do not replace the manual iPad test.
describe("iPad shell wiring", () => {
  const WEB_VIEW = "Sources/Web/OideWebView.swift";
  const ROOT = "Sources/App/RootViewController.swift";

  it("retries saving before the idle wipe and wipes in any case", () => {
    const idleWipe = swiftFunction(ROOT, "func runIdleWipe()");
    expect(idleWipe).toMatch(
      /await backgroundSaveManager\.flushBeforeWipe\(\)\n\s+_ = await wipeCoordinator\.executeWipe/,
    );
    const flush = swiftFunction("Sources/Web/BackgroundSaveManager.swift", "func flushBeforeWipe()");
    expect(flush).toContain("result.remainingCount > 0, SuspendingClock.now < retryUntil");
    expect(flush).toContain("wipeFlushLimitSeconds");
  });

  it("drops the exam restriction of the previous page as soon as a new page is shown", () => {
    expect(swiftFunction(WEB_VIEW, "didCommit navigation: WKNavigation!")).toContain(
      "editorContext = Self.initialEditorContext",
    );
    expect(readIpadFile(WEB_VIEW)).toMatch(
      /initialEditorContext = NativeEditorContext\(\s*moduleKind: \.java,\s*readOnly: true,\s*inExam: false\s*\)/,
    );
  });

  it("reports a failed download even before its destination is chosen", () => {
    const didFail = swiftFunction(WEB_VIEW, "didFailWithError error: any Error,\n        resumeData");
    // Top level of the function, so no missing entry can skip it.
    expect(didFail).toMatch(/\n {8}reportDownload\(\.failed\)$/);
    expect(didFail).not.toContain("return");
  });

  it("leaves a link page before closing it, so that the page saves its last changes", () => {
    expect(swiftFunction(WEB_VIEW, "func closePage()")).toContain('URL(string: "about:blank")!');
  });
});

describe("iPad app configuration", () => {
  it("allows a single window only, so a wipe never leaves a second account open", () => {
    const project = readIpadFile("project.yml");
    // Xcode's generated scene manifest always opts in to multiple windows.
    expect(project).not.toContain("UIApplicationSceneManifest_Generation");
    expect(project).toMatch(/^\s+INFOPLIST_FILE: Resources\/Info\.plist$/m);
    expect(readIpadFile("Resources/Info.plist")).toMatch(
      /<key>UIApplicationSceneManifest<\/key>\s*<dict>\s*<key>UIApplicationSupportsMultipleScenes<\/key>\s*<false\/>/,
    );
  });

  it("documents exactly the managed configuration keys that the app reads", () => {
    const store = readIpadFile("Sources/Config/ManagedConfigStore.swift");
    const parsed = [...store.matchAll(/dict\["(\w+)"\]/g)].map((match) => match[1]!);
    const table = readIpadFile("README.md").split("### Managed App Feedback")[0]!;
    const documented = [...table.matchAll(/^\| `(\w+)` \|/gm)].map((match) => match[1]!);
    expect([...new Set(parsed)].sort()).toEqual([...documented].sort());
  });

  it("uses every documented configuration key outside of parsing it", () => {
    const sources = readdirSync(join(IPAD_ROOT, "Sources"), { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".swift"))
      .map((file) => readIpadFile(join("Sources", file)))
      .join("\n");
    const navigationRule = /func isAllowedNavigationUrl[\s\S]*?\n {4}\}/.exec(sources)![0];
    const readme = readIpadFile("README.md").split("### Managed App Feedback")[0]!;
    const unused = [...readme.matchAll(/^\| `(\w+)` \|/gm)]
      .map((match) => match[1]!)
      .filter(
        (key) =>
          !new RegExp(`\\b(?:current|cfg)\\.${key}\\b`).test(sources) &&
          !new RegExp(`\\b${key}\\b`).test(navigationRule),
      );
    expect(unused).toEqual([]);
  });
});

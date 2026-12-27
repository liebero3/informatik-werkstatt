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
  readonly hasAttribute: (name: string) => boolean;
}

function fakeElement(insideEditor: boolean, attributes = new Set<string>()): FakeElement {
  const element: FakeElement = {
    closest: (selector) => (insideEditor && selector === ".cm-content" ? element : null),
    hasAttribute: (name) => attributes.has(name),
  };
  return element;
}

describe("iPad bridge script: Tab belongs to the editor only while it has focus", () => {
  const editorAttributes = new Set<string>();
  const editor = fakeElement(true, editorAttributes);
  const runButton = fakeElement(false);
  let posted: unknown[];
  let now: number;
  let lastTimerId: number;
  let timers: { readonly id: number; readonly at: number; readonly run: () => void }[];
  let listeners: Map<string, ((event: unknown) => void)[]>;
  let setEditorContext: (context: unknown) => void;
  let onAttributeChange: () => void;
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

  /** The web editor marks its content element while the next Tab leaves the editor. */
  function setTabLeavesEditor(leaves: boolean): void {
    if (leaves) {
      editorAttributes.add("data-tab-leaves-editor");
    } else {
      editorAttributes.delete("data-tab-leaves-editor");
    }
    onAttributeChange();
  }

  function editorFocused(): boolean {
    const last = posted.at(-1) as { editorFocused?: boolean } | undefined;
    return last?.editorFocused ?? false;
  }

  beforeEach(() => {
    posted = [];
    now = 1_000_000;
    timers = [];
    lastTimerId = 0;
    listeners = new Map();
    editorAttributes.clear();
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
      // No `Date` on purpose: a timer may fire before the wall clock shows its due time.
      setTimeout: (run: () => void, ms: number) => {
        lastTimerId += 1;
        timers.push({ id: lastTimerId, at: now + ms, run });
        return lastTimerId;
      },
      clearTimeout: (id: number) => {
        timers = timers.filter((timer) => timer.id !== id);
      },
      MutationObserver: class {
        constructor(callback: () => void) {
          onAttributeChange = callback;
        }
        observe(_target: unknown, options: { readonly attributeFilter: readonly string[] }): void {
          expect(options.attributeFilter).toEqual(["data-tab-leaves-editor"]);
        }
      },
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

  it("releases Tab after Escape until the web editor takes it back", () => {
    moveFocus(editor);
    emit("keydown", { key: "Escape" });
    setTabLeavesEditor(true);
    advance(60_000);
    expect(editorFocused()).toBe(false);
    setTabLeavesEditor(false);
    expect(editorFocused()).toBe(true);
  });

  it("does not release Tab when Escape was pressed outside the editor", () => {
    moveFocus(runButton);
    emit("keydown", { key: "Escape" });
    moveFocus(editor);
    expect(editorFocused()).toBe(true);
  });

  it("releases Tab for two seconds when Escape only closes a popup, like CodeMirror does", () => {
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

  it("uses every documented configuration key and does not only parse it", () => {
    // `ManagedConfigStore` itself applies these: navigation rule and Managed App Feedback.
    const usedByStore = ["moodleBaseUrl", "oidcIssuerUrl", "allowedHostSuffixes", "deviceAssetTag"];
    const code = readdirSync(join(IPAD_ROOT, "Sources"), { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".swift") && !file.endsWith("ManagedConfigStore.swift"))
      .map((file) => readIpadFile(join("Sources", file)).replace(/\/\/.*$/gm, ""))
      .join("\n");
    const readme = readIpadFile("README.md").split("### Managed App Feedback")[0]!;
    const unused = [...readme.matchAll(/^\| `(\w+)` \|/gm)]
      .map((match) => match[1]!)
      .filter((key) => !usedByStore.includes(key) && !new RegExp(`\\.${key}\\b`).test(code));
    expect(unused).toEqual([]);
  });
});

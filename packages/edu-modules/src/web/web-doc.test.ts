import { describe, expect, it } from "vitest";
import {
  MAX_WEB_FILES,
  MAX_WEB_FILE_BYTES,
  WEB_SCHEMA_VERSION,
  WebProjectValidationError,
  buildSandboxIframeUrl,
  createSandboxHandshakeConfig,
  hasWebOptOut,
  normalizeWebFilePath,
  openWebProject,
  parseWebProjectDocument,
  resolveSandboxUrl,
  serializeWebProjectDocument,
  setWebOptOut,
  validateWebProjectDocument,
  type WebWorkspaceFile,
} from "./web-doc.js";
import { WEB_PRESETS, getWebPreset } from "./examples.js";
import { setModuleOptOut } from "../meta/index.js";

describe("Diffkurs Web Document Model & Zone-4 Sandbox Handshake", () => {
  it("parses and validates all built-in Diffkurs starter presets", () => {
    expect(WEB_PRESETS).toHaveLength(2);
    for (const preset of WEB_PRESETS) {
      const serialized = serializeWebProjectDocument(preset.document);
      const parsed = parseWebProjectDocument(serialized);
      expect(parsed.schema).toBe(WEB_SCHEMA_VERSION);
      expect(parsed.entryHtml).toBe("index.html");
      expect(parsed.files.length).toBeGreaterThanOrEqual(3);
    }
  });

  it("rejects path traversal, leading slashes, backslashes, and prototype keys", () => {
    expect(normalizeWebFilePath("../etc/passwd")).toBeNull();
    expect(normalizeWebFilePath("/etc/passwd")).toBeNull();
    expect(normalizeWebFilePath("foo\\bar.js")).toBeNull();
    expect(normalizeWebFilePath("__proto__/evil.js")).toBeNull();
    expect(normalizeWebFilePath("constructor")).toBeNull();
    expect(normalizeWebFilePath("assets/app.js")).toBe("assets/app.js");

    expect(() =>
      parseWebProjectDocument({
        schema: WEB_SCHEMA_VERSION,
        entryHtml: "index.html",
        files: [
          { path: "index.html", mimeType: "text/html", content: "<h1>Hi</h1>" },
          { path: "../etc/passwd", mimeType: "text/plain", content: "nope" },
        ],
      }),
    ).toThrow(WebProjectValidationError);
  });

  it("rejects oversized files (> 256 KiB) and too many files (> 32)", () => {
    const oversized = validateWebProjectDocument({
      schema: WEB_SCHEMA_VERSION,
      entryHtml: "index.html",
      files: [
        {
          path: "index.html",
          mimeType: "text/html",
          content: "a".repeat(MAX_WEB_FILE_BYTES + 10),
        },
      ],
    });
    expect(oversized.valid).toBe(false);
    expect(oversized.issues.some((i) => i.message.includes("exceeds maximum size"))).toBe(true);

    const tooMany = validateWebProjectDocument({
      schema: WEB_SCHEMA_VERSION,
      entryHtml: "f0.html",
      files: Array.from({ length: MAX_WEB_FILES + 2 }, (_, idx) => ({
        path: `f${idx}.html`,
        mimeType: "text/html",
        content: "",
      })),
    });
    expect(tooMany.valid).toBe(false);
    expect(tooMany.issues.some((i) => i.message.includes("File count limit"))).toBe(true);
  });

  it("preserves Beamer opt-out metadata cleanly", () => {
    const raw = serializeWebProjectDocument(getWebPreset("business-card").document);
    expect(hasWebOptOut(raw)).toBe(false);
    const optedOut = setWebOptOut(raw, true);
    expect(hasWebOptOut(optedOut)).toBe(true);
    const cleared = setWebOptOut(optedOut, false);
    expect(hasWebOptOut(cleared)).toBe(false);
  });

  it("puts the Beamer opt-out only into intact projects", () => {
    const raw = serializeWebProjectDocument(getWebPreset("business-card").document);
    expect(hasWebOptOut(setModuleOptOut("web", raw, true))).toBe(true);
    const damaged = raw.replace('"entryHtml": "index.html"', '"entryHtml": "fehlt.html"');
    for (const text of [damaged, '{"name":"Kim","score":10}', "<h1>Hi</h1>"]) {
      expect(setModuleOptOut("web", text, true)).toBe(text);
    }
  });

  it("builds valid Zone-4 sandbox URLs for both relative paths and dedicated Zone-4 origins", () => {
    const rel = buildSandboxIframeUrl("/sandbox.html", "abc123", "http://localhost:5580");
    expect(rel).toBe("/sandbox.html?nonce=abc123&parentOrigin=http%3A%2F%2Flocalhost%3A5580");

    const cross = buildSandboxIframeUrl(
      "https://sandbox.online-ide.luisen-gym.de/sandbox.html",
      "xyz789",
      "https://online-ide.luisen-gym.de",
    );
    expect(cross).toBe(
      "https://sandbox.online-ide.luisen-gym.de/sandbox.html?nonce=xyz789&parentOrigin=https%3A%2F%2Fonline-ide.luisen-gym.de",
    );

    expect(() => buildSandboxIframeUrl("/sandbox.html", "", "https://example.org")).toThrow();
    expect(() => buildSandboxIframeUrl("/sandbox.html", "abc", "javascript:alert(1)")).toThrow();
  });

  it("takes the sandbox address from the server-provided meta tag, else from the own host", () => {
    const docWith = (meta: object | null) =>
      ({
        querySelector: (selector: string) =>
          selector === 'meta[name="oide-sandbox-origin"]' ? meta : null,
      }) as unknown as Pick<Document, "querySelector">;
    expect(resolveSandboxUrl(docWith({ content: "https://sandbox.example.org" }))).toBe(
      "https://sandbox.example.org/sandbox.html",
    );
    expect(resolveSandboxUrl(docWith(null))).toBe("/sandbox.html");
  });

  it("enforces strict event.source, origin, and nonce checks on Zone-4 ready handshake", () => {
    const cfg = createSandboxHandshakeConfig("/sandbox.html", "http://localhost:5580");
    expect(cfg.nonce.length).toBeGreaterThanOrEqual(32);

    const fakeIframeWin = { id: "iframe-window" };
    const otherWin = { id: "other-window" };

    // Valid opaque-origin ready event (`sandbox="allow-scripts"` without `allow-same-origin`)
    expect(
      cfg.isValidReadyEvent(
        {
          source: fakeIframeWin,
          origin: "null",
          data: { type: "oide:sandbox:ready", nonce: cfg.nonce },
        },
        fakeIframeWin,
      ),
    ).toBe(true);
    expect(cfg.getInitTargetOrigin("null")).toBe("*");

    // Reject wrong source window
    expect(
      cfg.isValidReadyEvent(
        {
          source: otherWin,
          origin: "null",
          data: { type: "oide:sandbox:ready", nonce: cfg.nonce },
        },
        fakeIframeWin,
      ),
    ).toBe(false);

    // Reject wrong nonce
    expect(
      cfg.isValidReadyEvent(
        {
          source: fakeIframeWin,
          origin: "null",
          data: { type: "oide:sandbox:ready", nonce: "forged-nonce" },
        },
        fakeIframeWin,
      ),
    ).toBe(false);

    // Reject unexpected cross-origin
    expect(
      cfg.isValidReadyEvent(
        {
          source: fakeIframeWin,
          origin: "https://evil.example",
          data: { type: "oide:sandbox:ready", nonce: cfg.nonce },
        },
        fakeIframeWin,
      ),
    ).toBe(false);

    // Verify wire format matches `apps/web/src/entries/sandbox.ts`
    const initMsg = cfg.createInitMessage();
    expect(initMsg).toEqual({ type: "oide:sandbox:init", nonce: cfg.nonce });

    const renderMsg = cfg.createRenderMessage(getWebPreset("color-game").document);
    expect(renderMsg.type).toBe("render");
    expect(renderMsg.entryHtml).toBe("index.html");
    expect(renderMsg.files).toHaveLength(3);
    expect(renderMsg.bridge).toMatch(/^function\b/);
  });

  it("enforces one-shot acceptance on ready handshake so repeated ready events are rejected", () => {
    const cfg = createSandboxHandshakeConfig("/sandbox.html", "http://localhost:5580");
    const fakeIframeWin = { id: "iframe-window" };
    const readyEvent = {
      source: fakeIframeWin,
      origin: "null",
      data: { type: "oide:sandbox:ready", nonce: cfg.nonce },
    };

    // First valid ready event succeeds
    expect(cfg.acceptReadyEvent(readyEvent, fakeIframeWin)).toBe(true);
    // Repeated ready event with same nonce/source is rejected (one-shot!)
    expect(cfg.acceptReadyEvent(readyEvent, fakeIframeWin)).toBe(false);
  });
});

describe("openWebProject", () => {
  const page = { path: "index.html", content: "<h1>Steckbrief</h1>" };
  const style = { path: "style.css", content: "h1 { color: red; }" };
  const project = (files: readonly { path: string; content: string }[]) =>
    JSON.stringify({ schema: WEB_SCHEMA_VERSION, entryHtml: "index.html", files });

  it("builds the project from separate files with the current text of the open one", () => {
    const opened = openWebProject("h1 { color: blue; }", "style.css", [style, page]);
    expect(opened.stored).toBeNull();
    expect(opened.isDamaged).toBe(false);
    expect(opened.doc.entryHtml).toBe("index.html");
    expect(opened.doc.files).toEqual([
      { path: "style.css", mimeType: "text/css;charset=utf-8", content: "h1 { color: blue; }" },
      { path: "index.html", mimeType: "text/html;charset=utf-8", content: page.content },
    ]);
  });

  it("shows the page opened last, else index.html, an editable page or any page", () => {
    const start = { path: "start.htm", content: "" };
    const example = { path: "beispiel.html", content: "", readOnly: true };
    const entry = (files: readonly WebWorkspaceFile[], openedPage?: string) =>
      openWebProject(style.content, "style.css", [style, ...files], openedPage).doc.entryHtml;
    expect(entry([example, start, page], "start.htm")).toBe("start.htm");
    expect(entry([example, start, page], "geloescht.html")).toBe("index.html");
    expect(entry([example, start, page])).toBe("index.html");
    expect(entry([example, start])).toBe("start.htm");
    expect(entry([example])).toBe("beispiel.html");
    expect(entry([])).toBe("");
  });

  it("keeps the start page when another page is opened", () => {
    const second = { path: "zweite.html", content: "" };
    const opened = openWebProject("", second.path, [page, second], second.path);
    expect([opened.doc.entryHtml, opened.startPage]).toEqual(["zweite.html", "index.html"]);
    const stored = openWebProject(project([page, second]), "p.json", undefined, second.path);
    expect([stored.doc.entryHtml, stored.startPage]).toEqual(["index.html", "index.html"]);
  });

  it("marks read-only files", () => {
    const opened = openWebProject(page.content, "index.html", [page, { ...style, readOnly: true }]);
    expect([...opened.readOnlyPaths]).toEqual(["style.css"]);
  });

  it("opens a stored project and shows the other files read-only next to it", () => {
    const source = project([page, { ...style, content: "/* mine */" }]);
    const data = { path: "data.json", content: "{}" };
    const opened = openWebProject(source, "index.html", [
      { path: "index.html", content: source },
      style,
      data,
    ]);
    expect(opened.stored?.files.map((f) => f.content)).toEqual([page.content, "/* mine */"]);
    expect(opened.doc.files.map((f) => f.path)).toEqual([
      "index.html",
      "style.css",
      "Aufgabe: style.css",
      "data.json",
    ]);
    expect([...opened.readOnlyPaths]).toEqual(["Aufgabe: style.css", "data.json"]);

    const example = { path: "example.web.json", content: source, readOnly: true };
    expect(openWebProject(source, example.path, [page, example]).doc.files.at(-1)?.path).toBe(
      "Meine Datei: index.html",
    );
  });

  it("still opens stored projects that are larger than allowed", () => {
    const big = { path: "index.html", content: "a".repeat(MAX_WEB_FILE_BYTES + 1) };
    const many = Array.from({ length: MAX_WEB_FILES }, (_, i) => ({ path: `f${i}.js`, content: "" }));
    const opened = openWebProject(project([big, ...many]));
    expect(opened.stored?.files).toHaveLength(MAX_WEB_FILES + 1);
    expect(opened.stored?.files[0]?.content).toBe(big.content);
  });

  it("shows a damaged project as read-only text instead of a template", () => {
    const source = project([page]).slice(0, -5);
    const opened = openWebProject(source);
    expect(opened.isDamaged).toBe(true);
    expect(opened.stored).toBeNull();
    expect(opened.doc.files.map((f) => f.content)).toEqual([source]);
    expect(opened.readOnlyPaths.size).toBe(1);
  });
});

import { describe, expect, it } from "vitest";
import {
  isValidSandboxInitEvent,
  isValidSandboxRenderMessage,
  normalizeSandboxPath,
  resolveSandboxParentOrigin,
  serializeJsonForScript,
} from "./sandbox-helpers.js";

describe("sandbox-helpers (Zone 4 fail-closed security)", () => {
  it("resolves only http(s) parentOrigin or referrer and fails closed otherwise", () => {
    expect(
      resolveSandboxParentOrigin("?nonce=abc&parentOrigin=https://ide.example.org/app", ""),
    ).toBe("https://ide.example.org");

    expect(
      resolveSandboxParentOrigin("?nonce=abc", "http://localhost:5173/ide.html"),
    ).toBe("http://localhost:5173");

    expect(
      resolveSandboxParentOrigin("?nonce=abc&parentOrigin=javascript:alert(1)", ""),
    ).toBeNull();

    expect(resolveSandboxParentOrigin("?nonce=abc&parentOrigin=*", "")).toBeNull();
    expect(resolveSandboxParentOrigin("?nonce=abc", "")).toBeNull();
  });

  it("enforces strict source, origin, and non-empty nonce on sandbox init", () => {
    const parentWin = { id: "parent" };
    const selfWin = { id: "self" };
    const otherWin = { id: "other" };

    expect(
      isValidSandboxInitEvent(
        {
          source: parentWin,
          origin: "https://ide.example.org",
          data: { type: "oide:sandbox:init", nonce: "n123" },
        },
        parentWin,
        selfWin,
        "https://ide.example.org",
        "n123",
      ),
    ).toBe(true);

    // Reject empty nonce
    expect(
      isValidSandboxInitEvent(
        {
          source: parentWin,
          origin: "https://ide.example.org",
          data: { type: "oide:sandbox:init", nonce: "" },
        },
        parentWin,
        selfWin,
        "https://ide.example.org",
        "",
      ),
    ).toBe(false);

    // Reject wrong source
    expect(
      isValidSandboxInitEvent(
        {
          source: otherWin,
          origin: "https://ide.example.org",
          data: { type: "oide:sandbox:init", nonce: "n123" },
        },
        parentWin,
        selfWin,
        "https://ide.example.org",
        "n123",
      ),
    ).toBe(false);

    // Reject wrong origin
    expect(
      isValidSandboxInitEvent(
        {
          source: parentWin,
          origin: "https://attacker.example.org",
          data: { type: "oide:sandbox:init", nonce: "n123" },
        },
        parentWin,
        selfWin,
        "https://ide.example.org",
        "n123",
      ),
    ).toBe(false);
  });

  it("normalizes entryHtml and file paths identically and validates render payloads", () => {
    expect(normalizeSandboxPath("./index.html")).toBe("index.html");
    expect(normalizeSandboxPath("/index.html")).toBe("index.html");
    expect(normalizeSandboxPath("index.html")).toBe("index.html");

    expect(
      isValidSandboxRenderMessage({
        type: "render",
        entryHtml: "./index.html",
        bridge: "() => {}",
        files: [{ path: "index.html", mimeType: "text/html", content: "<h1>Hi</h1>" }],
      }),
    ).toBe(true);

    expect(isValidSandboxRenderMessage({ type: "render", bridge: "", files: "bad" })).toBe(false);
    expect(
      isValidSandboxRenderMessage({
        type: "render",
        bridge: "",
        files: [{ path: "", mimeType: "text/html", content: "" }],
      }),
    ).toBe(false);
    expect(isValidSandboxRenderMessage({ type: "render", bridge: 1, files: [] })).toBe(false);
    // An IDE that was opened before an update does not send the bridge.
    expect(isValidSandboxRenderMessage({ type: "render", files: [] })).toBe(true);
  });

  it("escapes '<' as \\u003c when serializing JSON for inline script tags", () => {
    const serialized = serializeJsonForScript({
      imports: { "./a.js": "blob:null/</script><script>alert(1)</script>" },
    });
    expect(serialized).not.toContain("<");
    expect(serialized).toContain("\\u003c/script>");
  });
});

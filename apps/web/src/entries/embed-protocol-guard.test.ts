import { describe, expect, it } from "vitest";
import {
  isEmbedHostToFrameMessage,
  isValidEmbedParentMessageEvent,
} from "./embed-protocol-guard.js";

describe("embed-protocol-guard", () => {
  it("accepts only messages from window.parent matching allowedOrigin", () => {
    const parentWin = { id: "parent" };
    const selfWin = { parent: parentWin };
    const otherWin = { id: "other" };

    expect(
      isValidEmbedParentMessageEvent(
        { source: parentWin, origin: "https://school.example.org" },
        selfWin,
        "https://school.example.org",
      ),
    ).toBe(true);

    // Reject non-parent source
    expect(
      isValidEmbedParentMessageEvent(
        { source: otherWin, origin: "https://school.example.org" },
        selfWin,
        "https://school.example.org",
      ),
    ).toBe(false);

    // Reject wrong origin
    expect(
      isValidEmbedParentMessageEvent(
        { source: parentWin, origin: "https://evil.example.org" },
        selfWin,
        "https://school.example.org",
      ),
    ).toBe(false);

    // Reject null allowedOrigin
    expect(
      isValidEmbedParentMessageEvent(
        { source: parentWin, origin: "https://school.example.org" },
        selfWin,
        null,
      ),
    ).toBe(false);

    // Reject top-level window (not embedded)
    const topWin: { parent: unknown } = { parent: null };
    topWin.parent = topWin;
    expect(
      isValidEmbedParentMessageEvent(
        { source: topWin, origin: "https://school.example.org" },
        topWin,
        "https://school.example.org",
      ),
    ).toBe(false);
  });

  it("accepts all valid EmbedHostToFrameMessage variants", () => {
    expect(
      isEmbedHostToFrameMessage({
        type: "oide:set-theme",
        protocolVersion: 1,
        theme: "hc-light",
      }),
    ).toBe(true);

    expect(
      isEmbedHostToFrameMessage({
        type: "oide:set-files",
        protocolVersion: 1,
        files: [{ path: "main.py", content: "print(1)" }],
      }),
    ).toBe(true);

    expect(
      isEmbedHostToFrameMessage({
        type: "oide:run",
        protocolVersion: 1,
      }),
    ).toBe(true);

    expect(
      isEmbedHostToFrameMessage({
        type: "oide:run",
        protocolVersion: 1,
        stdin: "42\n",
      }),
    ).toBe(true);

    expect(
      isEmbedHostToFrameMessage({
        type: "oide:run-tests",
        protocolVersion: 1,
      }),
    ).toBe(true);

    expect(
      isEmbedHostToFrameMessage({
        type: "oide:request-snapshot",
        protocolVersion: 1,
      }),
    ).toBe(true);
  });

  it("rejects malformed variants, invalid files, invalid themes, and wrong protocol versions", () => {
    // Wrong protocolVersion
    expect(
      isEmbedHostToFrameMessage({
        type: "oide:run-tests",
        protocolVersion: 2,
      }),
    ).toBe(false);

    // Unknown type
    expect(
      isEmbedHostToFrameMessage({
        type: "oide:evil-action",
        protocolVersion: 1,
      }),
    ).toBe(false);

    // Invalid theme
    expect(
      isEmbedHostToFrameMessage({
        type: "oide:set-theme",
        protocolVersion: 1,
        theme: "neon-purple",
      }),
    ).toBe(false);

    // Invalid oide:set-files items (empty path, missing content, non-object, non-array)
    expect(
      isEmbedHostToFrameMessage({
        type: "oide:set-files",
        protocolVersion: 1,
        files: [{ path: "", content: "x" }],
      }),
    ).toBe(false);

    expect(
      isEmbedHostToFrameMessage({
        type: "oide:set-files",
        protocolVersion: 1,
        files: [{ path: "a.py" }],
      }),
    ).toBe(false);

    expect(
      isEmbedHostToFrameMessage({
        type: "oide:set-files",
        protocolVersion: 1,
        files: [null],
      }),
    ).toBe(false);

    expect(
      isEmbedHostToFrameMessage({
        type: "oide:set-files",
        protocolVersion: 1,
        files: "not-an-array",
      }),
    ).toBe(false);

    // Non-string stdin
    expect(
      isEmbedHostToFrameMessage({
        type: "oide:run",
        protocolVersion: 1,
        stdin: 123,
      }),
    ).toBe(false);
  });
});

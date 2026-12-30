import { describe, expect, it } from "vitest";
import { decodeEmbedHashState } from "./embed-helpers.js";
import { parseFocusMode } from "./ide-router.js";
import { encodeInlineCodeState } from "./loader.js";
import {
  buildServerlessTaskUrl,
  decodeServerlessTaskHash,
  encodeServerlessTaskHash,
} from "./task-hash-link.js";

describe("task-hash-link — serverless #s=v1... task distribution & ?focus=1", () => {
  it("round-trips multi-file tasks with Unicode, title, instructionsMarkdown, and seedSql", () => {
    const encoded = encodeServerlessTaskHash({
      moduleKind: "sql",
      title: "Übung: Bücher & Ausleihen",
      instructionsMarkdown: "# Aufgabe\nFinde alle Bücher mit mehr als 200 Seiten.",
      seedSql: "CREATE TABLE buecher (id INTEGER PRIMARY KEY, titel TEXT, seiten INTEGER);",
      activeFilePath: "loesung.sql",
      files: [
        { path: "loesung.sql", content: "SELECT titel FROM buecher WHERE seiten > 200;" },
      ],
    });

    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;
    expect(encoded.hash.startsWith("#s=v1.")).toBe(true);

    const decoded = decodeServerlessTaskHash(encoded.hash);
    expect(decoded).toEqual({
      moduleKind: "sql",
      title: "Übung: Bücher & Ausleihen",
      instructionsMarkdown: "# Aufgabe\nFinde alle Bücher mit mehr als 200 Seiten.",
      seedSql: "CREATE TABLE buecher (id INTEGER PRIMARY KEY, titel TEXT, seiten INTEGER);",
      activeFilePath: "loesung.sql",
      files: [
        { path: "loesung.sql", content: "SELECT titel FROM buecher WHERE seiten > 200;" },
      ],
    });

    // Backwards-compatible with Zone 3 decodeEmbedHashState
    const embedDecoded = decodeEmbedHashState(encoded.hash);
    expect(embedDecoded).toEqual({
      moduleKind: "sql",
      files: [
        { path: "loesung.sql", content: "SELECT titel FROM buecher WHERE seiten > 200;" },
      ],
    });
  });

  it("decodes inline code links created by Zone-3 loader.ts (encodeInlineCodeState)", () => {
    const token = encodeInlineCodeState("python", 'print("Hallo Welt!")\n');
    const decoded = decodeServerlessTaskHash(`#s=${token}`);
    expect(decoded).toEqual({
      moduleKind: "python",
      activeFilePath: "main.py",
      files: [{ path: "main.py", content: 'print("Hallo Welt!")\n' }],
    });
  });

  it("builds complete shareable URLs combinable with ?focus=1 in both static and server mode", () => {
    const staticOut = buildServerlessTaskUrl({
      baseHref: "https://school.github.io/werkstatt/index.html",
      staticMode: true,
      focus: true,
      payload: {
        moduleKind: "java",
        title: "Queue-Übung",
        files: [
          { path: "Main.java", content: "public class Main {}" },
          { path: "Queue.java", content: "public class Queue {}" },
        ],
        activeFilePath: "Queue.java",
      },
    });
    expect(staticOut.ok).toBe(true);
    if (!staticOut.ok) return;

    const parsedUrl = new URL(staticOut.url);
    expect(parsedUrl.pathname).toBe("/werkstatt/index.html");
    expect(parseFocusMode(parsedUrl.search, parsedUrl.hash)).toBe(true);

    const decoded = decodeServerlessTaskHash(parsedUrl.hash);
    expect(decoded?.moduleKind).toBe("java");
    expect(decoded?.title).toBe("Queue-Übung");
    expect(decoded?.activeFilePath).toBe("Queue.java");
    expect(decoded?.files).toHaveLength(2);

    const serverOut = buildServerlessTaskUrl({
      baseHref: "https://ide.school.example/app",
      staticMode: false,
      focus: false,
      payload: {
        moduleKind: "python",
        files: [{ path: "main.py", content: "print(1)" }],
      },
    });
    expect(serverOut.ok).toBe(true);
    if (serverOut.ok) {
      const u = new URL(serverOut.url);
      expect(u.pathname).toBe("/app/werkstatt/python");
      expect(parseFocusMode(u.search, u.hash)).toBe(false);
    }
  });

  it("also decodes #/werkstatt/java?s=v1... combined hash fragments and rejects invalid payloads", () => {
    const encoded = encodeServerlessTaskHash({
      moduleKind: "java",
      files: [{ path: "Main.java", content: "class Main {}" }],
    });
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;

    const combined = `#/werkstatt/java?focus=1&s=${encoded.token}`;
    expect(parseFocusMode("", combined)).toBe(true);
    expect(decodeServerlessTaskHash(combined)?.moduleKind).toBe("java");

    // Malformed / traversal / unsupported version
    expect(decodeServerlessTaskHash("")).toBeNull();
    expect(decodeServerlessTaskHash("#s=v2.abc")).toBeNull();
    expect(decodeServerlessTaskHash("#s=v1.not-valid-json")).toBeNull();

    const traversalB64 = btoa(
      JSON.stringify({ m: "java", f: [{ p: "../evil.java", c: "x" }] }),
    )
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    expect(decodeServerlessTaskHash(`#s=v1.${traversalB64}`)).toBeNull();
  });
});

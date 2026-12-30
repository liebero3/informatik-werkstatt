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

  it("packages multi-file and single-file web #s=v1 links into oide.web.v1 project.web.json (#164)", () => {
    const multiWebEncoded = encodeServerlessTaskHash({
      moduleKind: "web",
      title: "Interaktive Seite",
      activeFilePath: "index.html",
      files: [
        { path: "index.html", content: "<!doctype html><html><body><p>Hi</p></body></html>" },
        { path: "style.css", content: "p { font-weight: bold; }" },
        { path: "app.js", content: "console.log('loaded');" },
      ],
    });
    expect(multiWebEncoded.ok).toBe(true);
    if (!multiWebEncoded.ok) return;

    const decodedMulti = decodeServerlessTaskHash(multiWebEncoded.hash);
    expect(decodedMulti).not.toBeNull();
    expect(decodedMulti?.moduleKind).toBe("web");
    expect(decodedMulti?.activeFilePath).toBe("project.web.json");
    expect(decodedMulti?.files).toHaveLength(1);
    const multiDoc = JSON.parse(decodedMulti!.files[0]!.content) as {
      schema: string;
      entryHtml: string;
      files: { path: string; content: string }[];
    };
    expect(multiDoc.schema).toBe("oide.web.v1");
    expect(multiDoc.entryHtml).toBe("index.html");
    expect(multiDoc.files.map((f) => f.path)).toEqual(["index.html", "style.css", "app.js"]);

    // Zone-3 <oide-embed module="web"> single-file inline HTML also decodes cleanly to oide.web.v1
    const embedWebToken = encodeInlineCodeState("web", "<h1>Hallo Web</h1>");
    const decodedEmbedWeb = decodeServerlessTaskHash(`#s=${embedWebToken}`);
    expect(decodedEmbedWeb?.moduleKind).toBe("web");
    expect(decodedEmbedWeb?.activeFilePath).toBe("project.web.json");
    const singleDoc = JSON.parse(decodedEmbedWeb!.files[0]!.content) as {
      schema: string;
      entryHtml: string;
      files: { path: string; content: string }[];
    };
    expect(singleDoc.schema).toBe("oide.web.v1");
    expect(singleDoc.entryHtml).toBe("index.html");
    expect(singleDoc.files[0]!.content).toBe("<h1>Hallo Web</h1>");
  });

  it("targets real static entry URLs (HTTP 200) instead of virtual /app/werkstatt/... paths in Static Mode (#164)", () => {
    const sqlPayload = {
      moduleKind: "sql" as const,
      files: [{ path: "query.sql", content: "SELECT 1;" }],
    };

    // 1. GitHub Pages / subpath static base
    const subpathOut = buildServerlessTaskUrl({
      baseHref: "https://org.github.io/informatik-werkstatt/app/werkstatt/sql",
      staticMode: true,
      staticBasePath: "/informatik-werkstatt/",
      focus: true,
      payload: sqlPayload,
    });
    expect(subpathOut.ok).toBe(true);
    if (subpathOut.ok) {
      expect(subpathOut.url).toBe(
        `https://org.github.io/informatik-werkstatt/?focus=1${subpathOut.hash}`,
      );
    }

    // 2. Root static base (`/`)
    const rootOut = buildServerlessTaskUrl({
      baseHref: "https://example.org/app/werkstatt/python",
      staticMode: true,
      staticBasePath: "/",
      focus: true,
      payload: {
        moduleKind: "python",
        files: [{ path: "main.py", content: "print(1)" }],
      },
    });
    expect(rootOut.ok).toBe(true);
    if (rootOut.ok) {
      expect(rootOut.url).toBe(`https://example.org/?focus=1${rootOut.hash}`);
    }

    // 3. Relative `./` build after 404.html deep-link with `<base href="/" />`
    const deepLinkOut = buildServerlessTaskUrl({
      baseHref: "https://example.org/app/werkstatt/sql",
      staticMode: true,
      staticBasePath: "./",
      documentBaseUri: "https://example.org/",
      focus: true,
      payload: sqlPayload,
    });
    expect(deepLinkOut.ok).toBe(true);
    if (deepLinkOut.ok) {
      expect(deepLinkOut.url).toBe(`https://example.org/?focus=1${deepLinkOut.hash}`);
    }

    // 4. Relative `./` build loaded from real `index.html` preserves `index.html`
    const indexHtmlOut = buildServerlessTaskUrl({
      baseHref: "https://school.github.io/werkstatt/index.html",
      staticMode: true,
      staticBasePath: "./",
      documentBaseUri: "https://school.github.io/werkstatt/index.html",
      focus: true,
      payload: sqlPayload,
    });
    expect(indexHtmlOut.ok).toBe(true);
    if (indexHtmlOut.ok) {
      expect(indexHtmlOut.url).toBe(
        `https://school.github.io/werkstatt/index.html?focus=1${indexHtmlOut.hash}`,
      );
    }
  });
});

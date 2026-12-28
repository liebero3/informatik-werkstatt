import { describe, expect, it } from "vitest";
import { describeDeadLink, describeLoadProblem } from "./preview-messages.js";

const files = ["index.html", "seite2.html", "css/style.css", "app.js", "logo.svg"].map((path) => ({
  path,
  mimeType: "text/plain",
  content: "",
}));

describe("messages about files, blocked content and links of the web preview", () => {
  const load = (path: string | null, directive = "", address = path ?? "https://example.org/x.png") =>
    describeLoadProblem({ address, path }, directive, files);

  it("suggests a file with a similar name", () => {
    expect(load("ap.js")).toBe("Die Datei „ap.js“ gibt es im Projekt nicht. Meinst du „app.js“?");
    expect(load("styles.css")).toContain("Meinst du „css/style.css“?");
    expect(load("Logo.svg")).toContain("Meinst du „logo.svg“?");
    expect(load("", "", "./")).toBe("Die Datei „./“ gibt es im Projekt nicht.");
    expect(load("bild.png")).toBe("Die Datei „bild.png“ gibt es im Projekt nicht.");
  });

  it("does not claim that an existing file is missing", () => {
    expect(load("logo.svg")).toContain('gibt es im Projekt. Die Vorschau findet sie aber nur');
    expect(load("logo.svg")).toContain('zum Beispiel src="logo.svg".');
    expect(load("logo.svg", "", "../logo.svg")).toContain('zum Beispiel src="../logo.svg".');
    expect(load("app.js")).toContain("gibt es im Projekt, aber");
  });

  it("explains imports of files that are not JavaScript", () => {
    expect(load("css/style.css", "script-src-elem")).toBe(
      "JavaScript kann nur JavaScript-Dateien importieren, nicht „css/style.css“.",
    );
    expect(load("app.js", "script-src-elem")).toContain("gibt es im Projekt, aber");
    expect(load("", "script-src-elem", "")).toBe("Die Datei „./“ gibt es im Projekt nicht.");
  });

  it("explains blocked content", () => {
    expect(load(null, "img-src")).toBe(
      "Inhalte aus dem Internet sind in der Vorschau gesperrt: https://example.org/x.png",
    );
    expect(load("daten.json", "connect-src")).toContain("keine Daten nachladen: daten.json");
    expect(load(null, "frame-src")).toContain("<iframe>");
    expect(load("sandbox.html", "form-action")).toContain("event.preventDefault()");
  });

  it("explains links that open nothing", () => {
    const link = (path: string | null, address = path ?? "https://example.org/") =>
      describeDeadLink({ address, path }, files);
    expect(link(null)).toContain("nicht öffnen: https://example.org/");
    expect(link("app.js")).toBe("Die Vorschau kann nur HTML-Dateien öffnen, nicht „app.js“.");
    expect(link("seite3.html")).toContain("gibt es im Projekt nicht. Meinst du „seite2.html“?");
  });
});

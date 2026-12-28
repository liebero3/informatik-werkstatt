import { describe, expect, it } from "vitest";
import { buildSandboxSrcdoc, resolveProjectPath } from "./sandbox-helpers.js";

const BRIDGE = `function bridge(runId) {\n  report("</script>", runId);\n}`;

function build(files: Readonly<Record<string, string>>, entryHtml = "index.html") {
  return buildSandboxSrcdoc(
    {
      type: "render",
      entryHtml,
      bridge: BRIDGE,
      files: Object.entries(files).map(([path, content]) => ({
        path,
        mimeType: path.endsWith(".svg") ? "image/svg+xml" : "text/plain;charset=utf-8",
        content,
      })),
    },
    7,
  );
}

/** Text of the project file behind the `data:` URL of an attribute such as `src`. */
function decodeAttribute(html: string, before: string): string {
  const url = html.split(before)[1]!.split(/["'\s>]/)[0]!;
  expect(url).toMatch(/^data:[a-z/+]+;charset=utf-8,/);
  return decodeURIComponent(url.slice(url.indexOf(",") + 1));
}

describe("Zone-4 sandbox page (#123)", () => {
  it("includes every file as a source of its own without changing line numbers", () => {
    const css = `.card { content: "$& </STYLE>"; }\n`.repeat(20);
    const js = `console.log("</ScRiPt>", '$&');\nconst c = ;`;
    const page = `<!doctype html>\n<html><head>\n<link rel="stylesheet" href="./style.css">\n<script defer src="app.js"></script></head>\n<body><img src='logo.svg'>\n<script src=app.js></script></body></html>`;
    const { html, entryHtml, urlMap } = build({
      "index.html": page,
      "style.css": css,
      "app.js": js,
      "logo.svg": "<svg title='x'></svg>",
    });

    expect(entryHtml).toBe("index.html");
    expect(html.split("\n")).toHaveLength(page.split("\n").length);
    expect(html).not.toContain("blob:");
    expect(decodeAttribute(html, 'rel="stylesheet" href="')).toBe(css);
    expect(decodeAttribute(html, 'defer src="')).toBe(`${js}\n//# sourceURL=app.js`);
    expect(decodeAttribute(html, "<script crossorigin src=")).toContain(js);
    expect(decodeAttribute(html, "<img src='")).toBe("<svg title='x'></svg>");
    expect(Object.values(urlMap)).toEqual(
      expect.arrayContaining(["style.css", "app.js", "logo.svg"]),
    );
  });

  it("puts the bridge with the run id in front of the page once", () => {
    const { html } = build({
      "index.html": `<!doctype html><html><head><title>T</title></head><body><header><h1>Titel</h1></header></body></html>`,
      "app.js": `console.log("<head>");`,
    });
    const bridge = `<script src="data:text/javascript,${encodeURIComponent(`(${BRIDGE})?.(7)`)}"></script>`;
    expect(html.split(bridge)).toHaveLength(2);
    expect(html.split('<script type="importmap">')).toHaveLength(2);
    expect(html).toContain("<header><h1>Titel</h1></header>");
    expect(html.indexOf(bridge)).toBeLessThan(html.indexOf("</head>"));
  });

  it("resolves imports relative to the importing file", () => {
    const { html } = build({
      "index.html": `<head></head><script type="module">import "./js/main.js";</script><script type="module" src="js/main.js"></script>`,
      "js/main.js": `import { a } from "./hilfe.js";\nimport '../wurzel.js';\nimport("./fehlt.js");\nimport x from "paket";\nimport(\`./\${name}.js\`);\nimport("../" + name);`,
      "js/hilfe.js": "export const a = 1;",
      "wurzel.js": "",
    });
    const imports = (
      JSON.parse(html.split('<script type="importmap">')[1]!.split("</script>")[0]!) as {
        imports: Record<string, string>;
      }
    ).imports;
    expect(Object.keys(imports)).toEqual([
      "https://projekt.invalid/js/main.js",
      "https://projekt.invalid/js/hilfe.js",
      "https://projekt.invalid/wurzel.js",
    ]);
    expect(html).toContain('import "https://projekt.invalid/js/main.js";');
    const main = decodeAttribute(html, 'type="module" src="');
    expect(main).toContain('from "https://projekt.invalid/js/hilfe.js";');
    expect(main).toContain("import 'https://projekt.invalid/wurzel.js';");
    expect(main).toContain('import("https://projekt.invalid/js/fehlt.js");');
    expect(main).toContain('from "paket";');
    expect(main).toContain("import(`https://projekt.invalid/js/${name}.js`);");
    expect(main).toContain('import("https://projekt.invalid/" + name);');
  });

  it("does not change paths in ordinary function calls", () => {
    const script = `Array.from("/abc"); Array.from("./x"); teile.from("../y");`;
    const { html } = build({
      "index.html": `<head></head><script>${script}</script><script type="module" src="app.js"></script>`,
      "app.js": script,
    });
    expect(html).toContain(`<script>${script}</script>`);
    expect(decodeAttribute(html, 'type="module" src="')).toContain(script);
  });

  it.each([
    ["<!doctype html>", "\n<html lang='de'><h1>Kopf</h1>"],
    ["<!-- Seite -->\n<!DOCTYPE html>", "<header>Kopf</header>"],
    ["<!doctype html>", "<!-- <head> --><html lang='de'><head></head></html>"],
    ["", "<h1>Kopf</h1>"],
  ])("only keeps %j before the bridge", (start, rest) => {
    const { html } = build({ "index.html": start + rest });
    expect(html.startsWith(`${start}<script type="importmap">`)).toBe(true);
    expect(html.endsWith(`</script>${rest}`)).toBe(true);
  });

  it.each([
    ["before", { "logo.svg": "<svg/>", "dunkel.css": "p {}" }, {}],
    ["after", {}, { "logo.svg": "<svg/>", "dunkel.css": "p {}" }],
  ])("finds files named in JavaScript if they come %s it in the project", (_, before, after) => {
    const script = [
      `box.innerHTML = '<img src="logo.svg">';`,
      `box.innerHTML = "<img src=\\"logo.svg\\"><img src=logo.svg>";`,
      "bild.src = `logo.svg`;",
      `thema.href = "dunkel.css";`,
      `if (bild.src == "logo.svg") box.innerHTML = '<a href="logo.svg">Logo</a>';`,
    ].join("\n");
    const { html } = build({
      ...before,
      "index.html": `<head></head><a href="#" onclick="bild.src='logo.svg'">x</a><script>${script}</script><script src="js/app.js"></script>`,
      "js/app.js": script,
      ...after,
    });
    const svg = "data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E";
    const expected = [
      `box.innerHTML = '<img src="${svg}">';`,
      `box.innerHTML = "<img src=\\"${svg}\\"><img src=${svg}>";`,
      `bild.src = \`${svg}\`;`,
      `thema.href = "data:text/css;charset=utf-8,p%20%7B%7D";`,
      `if (bild.src == "logo.svg") box.innerHTML = '<a href="logo.svg">Logo</a>';`,
    ].join("\n");
    expect(html).toContain(`<script>${expected}</script>`);
    expect(html).toContain(`<a href="#" onclick="bild.src='${svg}'">x</a>`);
    expect(decodeAttribute(html, '<script crossorigin src="')).toBe(
      `${expected}\n//# sourceURL=js/app.js`,
    );
  });

  it("does not change code that is shown as text", () => {
    const page = `<head></head><pre>&lt;script src="app.js"&gt; &lt;link href="style.css"&gt; import {a} from "./app.js"</pre>`;
    const { html } = build({ "index.html": page, "app.js": "", "style.css": "" });
    expect(html.endsWith(page.slice("<head>".length))).toBe(true);
  });

  it("leaves links, missing files and other addresses as they are", () => {
    const page = `<head></head><a class="x" href="style.css">CSS</a><a class="src" onclick="if (a > b) c.src='x'" href="style.css">CSS</a><a href="seite2.html">2</a><img src="fehlt.svg"><img src="https://example.org/style.css"><script>if (src == null) href = "#";</script>`;
    const { html } = build({ "index.html": page, "seite2.html": "", "style.css": "" });
    expect(html.replace(/<script type="importmap">.*?<\/script><script src=.*?<\/script>/, "")).toBe(page);
  });

  it("does not use a file whose name contains a colon for other addresses", () => {
    const page = `<img src="https://example.org/a.png"><img src="data:image/svg+xml,x"><script src="https://example.org/a.js"></script>`;
    const { html } = build({
      "index.html": `${page}<img src="./teil1:bild.svg">`,
      "Aufgabe: app.js": "f();",
      "teil1:bild.svg": "<svg/>",
    });
    expect(html).toContain(page.replace("<script ", "<script crossorigin "));
    expect(html).toContain('{"imports":{"https://projekt.invalid/Aufgabe:%20app.js":"data:');
    expect(decodeAttribute(html.split("a.js")[1]!, '<img src="')).toBe("<svg/>");
  });

  it("stays fast for a long script with many addresses", () => {
    const script = `x.href = 1; ${"y".repeat(100)}`.repeat(2200);
    const start = performance.now();
    build({ "index.html": "", "app.js": script });
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it("resolves addresses relative to the page", () => {
    expect(resolveProjectPath("./a%20b.svg?v=1#x", "index.html")).toBe("a%20b.svg");
    expect(resolveProjectPath("../style.css", "seiten/a.html")).toBe("style.css");
    expect(resolveProjectPath("für.html", "seiten/a.html")).toBe("seiten/f%C3%BCr.html");
    expect(resolveProjectPath("100%.svg", "index.html")).toBe("100%.svg");
    expect(resolveProjectPath("../100%.svg", "seiten/a.html")).toBe("100%.svg");
    expect(resolveProjectPath("https://[ungültig", "index.html")).toBeNull();
    expect(resolveProjectPath("https://projekt.invalid/js/a.js", "index.html")).toBe("js/a.js");
    expect(resolveProjectPath("https://example.org/a.js", "index.html")).toBeNull();
    expect(resolveProjectPath("//example.org/a.js", "index.html")).toBeNull();
    expect(resolveProjectPath("mailto:a@example.org", "index.html")).toBeNull();

    const { html } = build(
      { "seiten/a.html": `<head></head><link href="../style.css">`, "style.css": "p {}" },
      "seiten/a.html",
    );
    expect(decodeAttribute(html, '<link href="')).toBe("p {}");

    const named = build({
      "index.html": `<head></head><img src="100% süß.svg"><img src='100%%20s%C3%BC%C3%9F.svg'><script src="a b.js"></script>`,
      "100% süß.svg": "<svg/>",
      "a b.js": "f();",
    });
    expect(decodeAttribute(named.html, '<img src="')).toBe("<svg/>");
    expect(decodeAttribute(named.html, "<img src='")).toBe("<svg/>");
    expect(decodeAttribute(named.html, '<script crossorigin src="')).toContain("f();");
    expect(named.html).toContain('"https://projekt.invalid/a%20b.js":');
  });
});

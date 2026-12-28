import { describe, expect, it } from "vitest";
import { buildSandboxConsoleBridgeScript } from "./sandbox.js";
import { buildSandboxSrcdoc } from "./sandbox-helpers.js";

describe("Zone-4 sandbox console & error bridge (#123)", () => {
  it("builds a compact, bounded console/error bridge without eval or innerHTML", () => {
    const script = buildSandboxConsoleBridgeScript(7);
    expect(script.startsWith("<script>")).toBe(true);
    expect(script.endsWith("</script>")).toBe(true);
    expect(script).toContain("runId:7");
    expect(script).toContain(">100");
    expect(script).toContain(".slice(0,1e3)");
    expect(script).toContain("onerror=");
    expect(script).toContain("onunhandledrejection=");
    expect(script).toContain('"alert","prompt","confirm"');
    expect(script).not.toContain("eval(");
    expect(script).not.toContain("innerHTML");
  });

  it("inlines CSS and JS with safe closing-tag escaping, sourceURL, and data: importmap (zero blob: URLs)", () => {
    const bridge = buildSandboxConsoleBridgeScript(1);
    const { html, entryHtml, urlMap } = buildSandboxSrcdoc(
      {
        type: "render",
        entryHtml: "index.html",
        files: [
          {
            path: "index.html",
            mimeType: "text/html;charset=utf-8",
            content: `<!doctype html><html><head><link rel="stylesheet" href="./style.css" /></head><body><img src="logo.svg" /><script type="module" src="app.js"></script></body></html>`,
          },
          {
            path: "style.css",
            mimeType: "text/css;charset=utf-8",
            content: `.card { border-radius: 16px; content: "$& </STYLE>"; }`,
          },
          {
            path: "app.js",
            mimeType: "text/javascript;charset=utf-8",
            content: `import { hi } from "./helper.js";\nconsole.log(hi(), "</ScRiPt>", "$&");`,
          },
          {
            path: "helper.js",
            mimeType: "text/javascript;charset=utf-8",
            content: `export const hi = () => "Hallo";`,
          },
          {
            path: "logo.svg",
            mimeType: "image/svg+xml",
            content: `<svg xmlns="http://www.w3.org/2000/svg"></svg>`,
          },
        ],
      },
      bridge,
    );

    expect(entryHtml).toBe("index.html");
    expect(html).not.toContain("blob:");
    // CSS inlined with safe </style escaping and no $& expansion
    expect(html).toContain('<style data-oide-file="style.css">');
    expect(html).toContain('border-radius: 16px; content: "$& <\\/STYLE>";');
    expect(html).not.toContain('<link rel="stylesheet"');
    // JS inlined preserving type="module", escaping </script, and appending sourceURL
    expect(html).toContain('<script type="module" >import { hi } from "./helper.js";');
    expect(html).toContain('"<\\/ScRiPt>", "$&"');
    expect(html).toContain("//# sourceURL=app.js</script>");
    // Importmap uses data:text/javascript;charset=utf-8 URIs
    expect(html).toContain('<script type="importmap">');
    expect(html).toContain('"./helper.js":"data:text/javascript;charset=utf-8,');
    // Non-CSS/JS assets rewritten to data: URIs
    expect(html).toContain('src="data:image/svg+xml;charset=utf-8,');
    // urlMap maps data: URIs back to virtual file paths
    expect(Object.values(urlMap)).toContain("helper.js");
    expect(Object.values(urlMap)).toContain("logo.svg");
    // Console bridge injected into <head>
    expect(html).toContain(bridge);
  });

  it("injects importmap and console bridge strictly once into <head> and never into <header>", () => {
    const bridge = buildSandboxConsoleBridgeScript(2);
    const { html } = buildSandboxSrcdoc(
      {
        type: "render",
        entryHtml: "index.html",
        files: [
          {
            path: "index.html",
            mimeType: "text/html;charset=utf-8",
            content: `<!doctype html><html><head><title>T</title></head><body><header><h1>Titel</h1></header><script type="module" src="app.js"></script></body></html>`,
          },
          {
            path: "app.js",
            mimeType: "text/javascript;charset=utf-8",
            content: `console.log("<head>");`,
          },
        ],
      },
      bridge,
    );

    expect(html.split(bridge)).toHaveLength(2);
    expect(html.split('<script type="importmap">')).toHaveLength(2);
    expect(html).toContain("<header><h1>Titel</h1></header>");
    expect(html.indexOf(bridge)).toBeLessThan(html.indexOf("</head>"));
  });
});

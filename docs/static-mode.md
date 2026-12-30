# Static- / Serverless-Modus (`OIDE_STATIC_MODE=1`)

Die Informatik-Werkstatt lässt sich aus derselben Codebasis heraus als **100 % statisches Web-Paket ohne Backend-Server** bauen und betreiben — etwa auf **GitHub Pages**, einem einfachen Schul-Webspace, einem statischen CDN oder lokal im Intranet. Der reguläre Schulserver-Betrieb (`OIDE_STATIC_MODE` aus, Standard) bleibt unverändert.

## Funktionsumfang im Static-Modus

- **Alle 7 Werkstätten laufen zu 100 % im Browser:**
  - **Java 21** (Compiler, VM, Web Worker, LSP, JUnit 5, Time-Travel-Debugger, Zeiger-Kamera **inkl. `DatabaseConnector` / `QueryResult` über clientseitiges SQLite-WASM**)
  - **Python** (VM, Web Worker, Turtle/Bühne, Debugger)
  - **SQL (Instahub & eigenes Seed-SQL)** über den lazy-geladenen, MIT-lizenzierten **SQLite-WASM-Adapter (`sql.js`)** inkl. ER-Diagramm, Live-Diagnosen (`NRW-Abitur SQL` / `SQLite Standard`) und Query-Stepper
  - **Blöcke & Bühne**, **Web (HTML/CSS/JS + isolierte Zone-4-`sandbox.html`)**, **Automaten & Grammatiken**, **Struktogramme**, **Üben (PRIMM/Parsons)**, **DaZ-Glossar**, **Projekt-Suche/Ersetzen** und **Themen-Fokus (`?focus=1`)**
- **0 `/api/...`-Hintergrundanfragen** (keine 401/404-Konsolenfehler) und **0 Bytes lokaler Browser-Speicher** (`localStorage` / `IndexedDB` werden im Static-Modus und auf geteilten Geräten nicht beschrieben).
- **Datei-Export/-Import:** Einzeldateien (`.java`, `.py`, `.sql`, `.json`) sowie mehrdateiige Projekte als `.oide-project.json` herunterladen und wieder laden.
- **Serverlose Aufgaben-Links (`#s=v1…`):** Startcode, Titel, Aufgabenstellung (Markdown) und optionales SQL-Schema lassen sich als URL-Fragment `#s=v1.<base64url>` teilen (kompatibel mit `<oide-embed>` und kombinierbar mit `?focus=1`).
- **RAM-Checkpoints („Stand merken“):** Zwischenstände in der laufenden Sitzung benennen, merken und wiederherstellen — rein im Arbeitsspeicher.

### Bewusst server-exklusive Funktionen (im Static-Modus ausgeblendet)

Schul-Login (OIDC/LTI 1.3), Kurse & Cloud-Autosave, serverseitiger Git-Verlauf, Echtzeit-Partnerarbeit, Lehrer-Cockpit, Beamer-Modus, Live-Hilfeschlange, versteckte Server-Prüfungen (`is_hidden_test`) und Klausurmodus.

## Bauen

```bash
# Standard-Build für beliebigen Root- oder Unterpfad (Hash-Routing `#/werkstatt/...`)
pnpm build:static

# Build für einen festen Unterpfad (z. B. GitHub Pages Projektseite) inkl. 404.html-SPA-Fallback
OIDE_STATIC_BASE=/informatik-werkstatt/ pnpm build:static

# Build für eine Root-Domain mit Pfad-Routing (`/app/werkstatt/...`)
OIDE_STATIC_BASE=/ pnpm build:static
```

Das fertige statische Paket liegt anschließend in `apps/web/dist-static/` und enthält:

- `index.html` (Zone-1-IDE-Startseite)
- `404.html` (SPA-Fallback ohne Inline-JavaScript)
- `embed.html` & `loader.js` (Zone-3-Einbettung mit clientseitigem SQLite-WASM; `loader.js` verweist im Static-Build automatisch auf `<base>/embed.html?module=<modul>` inkl. Subpath-Unterstützung)
- `sandbox.html` (Zone-4-Web-Vorschau-Sandbox inkl. strikter CSP-`<meta>`-Policy und inline gebündeltem Classic-Bootstrap ohne CORS-Abhängigkeit)
- `assets/` (lazy-geladene Werkstätten, Web Worker, `sql-wasm-browser-*.wasm`, `.br`/`.gz`)
- `.nojekyll` (für GitHub Pages)

## Deployment

### GitHub Pages

1. Baue das Paket mit passendem Basis-Pfad:
   ```bash
   OIDE_STATIC_BASE=/<dein-repo>/ pnpm build:static
   ```
2. Veröffentliche den Inhalt von `apps/web/dist-static/` als Pages-Artefakt (z. B. über `actions/upload-pages-artifact` mit `path: apps/web/dist-static`).
3. Sowohl direkte Werkstatt-Pfade (`/<dein-repo>/app/werkstatt/sql` über `404.html`) als auch Hash-Routen (`#/werkstatt/sql`) und Aufgaben-Links (`?focus=1#s=v1…`) funktionieren sofort ohne Backend.

### Einfacher Webspace / Caddy / Nginx

Den Ordner `apps/web/dist-static/` direkt ausliefern. Vorhandene `.br`- und `.gz`-Dateien können statisch (`gzip_static on; brotli_static on;`) bedient werden; `.map`-Dateien sind nicht vorkomprimiert und sollten öffentlich nicht ausgeliefert werden.

`dist-static/sandbox.html` bettet seinen kleinen Bootstrap direkt als klassisches Inline-Skript (ohne `type="module"`/`crossorigin`) ein, sodass die isolierte Web-Werkstatt-Vorschau im opaken `sandbox`-Iframe auch auf einfachem Schul-Webspace **ohne eigene CORS-Header** sofort funktioniert.

Für `<oide-embed>` auf externen Seiten (z. B. Moodle oder Kurs-Webseiten) kann `dist-static/loader.js` direkt eingebunden werden:

```html
<script src="https://org.github.io/informatik-werkstatt/loader.js" defer></script>
<oide-embed origin="https://org.github.io/informatik-werkstatt/" module="sql" height="420">
  <pre><code>SELECT username FROM users ORDER BY id;</code></pre>
</oide-embed>
```

## Sicherheit: Zone-4-Sandbox, CORS & CSP-Header

- **0 `'unsafe-eval'`**, **0 `COOP`/`COEP`/`SharedArrayBuffer`**, **0 Service Worker**.
- Die Web-Werkstatt rendert Schüler-HTML/CSS/JS weiterhin strikt in einem opaken `<iframe sandbox="allow-scripts allow-forms">` über `sandbox.html` und einen Fail-Closed-`MessageChannel`-Handshake.
- `dist-static/sandbox.html` enthält eine eingebettete `<meta http-equiv="Content-Security-Policy">`-Direktive (`default-src 'none'; connect-src 'none'; worker-src 'none'; ...`) für Hosts ohne eigene HTTP-Header.
- Wenn dein Hosting-Anbieter eigene HTTP-Response-Header erlaubt (z. B. Netlify `_headers`, Cloudflare Pages, Nginx, Caddy), empfiehlt sich zusätzlich:

```text
# Für index.html / ide.html / embed.html
Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'self';

# Für sandbox.html (zusätzlich frame-ancestors per HTTP-Header; falls externe Assets/Fonts oder eine dedizierte Sandbox-Origin genutzt werden, CORS/CORP erlauben)
Content-Security-Policy: default-src 'none'; script-src 'self' 'unsafe-inline' data:; style-src 'self' 'unsafe-inline' data:; img-src 'self' data: blob:; font-src 'self' data:; media-src data: blob:; connect-src 'none'; worker-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self';
Access-Control-Allow-Origin: *
Cross-Origin-Resource-Policy: cross-origin
```

> **Hinweis zu dedizierter Sandbox-Domain:** Falls `sandbox.html` auf einer getrennten Origin betrieben wird, kann in `index.html` ein `<meta name="oide-sandbox-origin" content="https://sandbox.example.org" />` gesetzt und `frame-src` / `frame-ancestors` entsprechend ergänzt werden.

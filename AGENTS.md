# informatik-werkstatt

100 % MIT Clean-Room-Plattform für den Informatikunterricht (Kl. 6–Q2: Blockly/Scratch, Python, Web/JS, Java 21, SQL, Struktogramme, Automaten).

## Arbeitsweise

- Änderungen immer in einem eigenen Git-Worktree auf einem Arbeitsbranch entwickeln, nie direkt auf `main`. Fertige Arbeit als Pull Request gegen `main` (`liebero3/informatik-werkstatt`).
- Kommunikation auf Deutsch; Code, Schema, Bezeichner und Kommentare auf Englisch.
- Lokale Planungs- und Architekturunterlagen liegen ggf. unter `_planung/` (in `.gitignore` — niemals committen!).

## Clean-Room-Regel („Chinese Wall“)

- **0 % GPL-/LGPL-/AGPL-Eigen-Code, 0 % Code-Übernahme aus Dritt-Repos** (`vendor/online-ide-client`, `vendor/sql-ide-client` o. Ä.).
- Zulässige Quellen sind ausschließlich offizielle Sprach-/Plattform-Spezifikationen (JLS/OpenJDK, SQLite, HTML/CSS/ECMAScript, öffentliche NRW-Abitur-Dokumentationen) und eigene Spezifikationen.
- CI-Lizenz-Allowlist: `MIT`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `ISC`, `0BSD`, `CC0-1.0`, `OFL-1.1`, `Unlicense` (+ explizit `MPL-2.0` nur für unveränderte Third-Party-WASM-Assets wie `pyodide` und `EPL-2.0` nur für Dev-Orakel-Tooling wie JUnit-Standalone-JAR).

## Technik-Invarianten

- **Toolchain:** Node `26.12.0`, `pnpm@10` (`npm install -g pnpm` im Docker-Image, kein `corepack`), TypeScript `7.0.2` (`strict: true`), Vite 8 (Rolldown), Fastify 5, `typebox` (`^1.4.9`, ESM), Preact 11 + `@preact/signals`, CodeMirror 6, `node:sqlite` (WAL, `STRICT`, 0 BLOBs in SQLite → CAS `/data/blobs/sha256/`).
- **Sicherheits-Invarianten:** 0 `'unsafe-eval'`, 0 `COOP`/`COEP`/`SharedArrayBuffer`, 0 Service Worker, 0 Bytes lokaler Browser-Speicher bei `auth.sharedDevice === true`, `node:sqlite`-Bootstrap-Lockdown (`Object.create(null)`-Fassade + `--no-experimental-sqlite` für Nicht-SQLite-Grader) + Parent-`SIGKILL`-Watchdog.
- **LMS-ID-Drift:** Externe Bezüge (Vorlagen, Aufgaben, `continue_from`) ausschließlich über kanonische Slugs oder Titel auflösen, niemals über numerische LMS-IDs.
- **Safari-iframe:** Keine Abhängigkeit von Third-Party-Cookies im Cross-Origin-iframe; Einmal-Token-Tausch → `Authorization: Bearer`.

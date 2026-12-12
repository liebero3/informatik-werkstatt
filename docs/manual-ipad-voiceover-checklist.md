# Manuelle iPad-, Tastatur- & VoiceOver-Checkliste

Kurze, praxisnahe Abnahme-Checkliste für echte iPad-Hardware (Safari/WKWebView), da Desktop-Emulation und Headless-Browser echte iPadOS-Bildschirmtastaturen, Hardwaretastatur-Shortcuts und VoiceOver nicht vollständig abbilden.

## Testumgebung

- **Gerät:** Echtes iPad (iPadOS aktuell), Safari und/oder iPad-App-Shell.
- **Testdaten:** Ausschließlich synthetische Dev-/Demo-Konten (`Dev: Schüler`, `Dev: Lehrkraft`), keine echten Schülerdaten.
- **Ausrichtungen:** Hochformat, Querformat sowie Split View (50/50 und 1/3).

---

## 1. Bildschirmtastatur (Software-Tastatur)

- [ ] **Java / Python / Web / SQL:** Antippen im Editor öffnet die Bildschirmtastatur, ohne dass der Editor auf 0 px gequetscht wird oder die aktive Zeile hinter der Tastatur verschwindet.
- [ ] **Web-Symbolleiste (`CodeSymbolBar`) / iPad-Accessory-Bar:** Tippen auf `{`, `}`, `(`, `)`, `;`, `<`, `>` fügt das Zeichen direkt an der Cursorposition in der aktiven Datei ein (auch nach Dateiwechsel `index.html` → `style.css` → `app.js`).
- [ ] **Fremdfokus-Schutz:** Beim Tippen in Such-, Umbenennen-, Stdin- oder Dialogfeldern fügen Symbolleiste und Tastaturkürzel **keine** Zeichen im Quelltext-Editor ein.
- [ ] **Tastatur schließen:** Das Ausblenden der Bildschirmtastatur stellt die volle Editor- und Arbeitsflächenhöhe sauber wieder her (kein leerer weißer Streifen am unteren Rand).

## 2. Hardwaretastatur (Magic Keyboard / Bluetooth-Tastatur)

- [ ] **Fokus & Tab-Reihenfolge:** `Tab` / `Shift+Tab` bewegen den Fokus logisch durch Werkzeugleiste, Dateireiter und Hauptaktionen; Fokusring bleibt sichtbar.
- [ ] **Befehlspalette (`Cmd+K`):** Öffnet die Befehlspalette, `Tab` / `Shift+Tab` bleiben innerhalb des Dialogs (Fokusfalle), `Escape` schließt und stellt den vorherigen Fokus wieder her.
- [ ] **Ausführen (`Cmd+Enter`):** Startet die Ausführung in Java, Python, Web und SQL ohne Browser-Seiteneffekt.
- [ ] **Umlaute & Sonderzeichen (DE-Layout):** `{`, `}`, `[`, `]`, `\`, `|` sowie `ä`, `ö`, `ü`, `ß` lassen sich fehlerfrei im CodeMirror-Editor eingeben.

## 3. Split View, Slide Over & Drehung

- [ ] **Drehung Hoch ↔ Quer:** Eingegebener Quelltext, aktive Datei, gewählter Ausgabe-Unterreiter und Scrollposition bleiben erhalten; kein horizontaler Dokument-Überlauf.
- [ ] **Split View (schmal / 1/3):** Kompakte Navigationsleiste (`Code` / `Ausgabe` / `Aufgabe`) ist erreichbar; alle Tippflächen bleiben bequem treffbar (≥ 44 px).
- [ ] **Blöcke, Struktogramm & Automaten:** Bei geringer sichtbarer Höhe (Querformat + Bildschirmtastatur oder Split View) bleiben Blockstapel, Struktogramm-Canvas und Automaten-SVG sichtbar und bedienbar.

## 4. VoiceOver (iPadOS Bedienungshilfen)

- [ ] **Landmarks & Überschriften:** Rotor findet `Werkzeugleiste`, `Arbeitsbereich`, `Bühne und Inspektor` sowie auf der Startseite `Startseite` und `Freie Werkstätten`.
- [ ] **Werkstätten & Aktionen:** Alle Hauptbuttons (`Ausführen`, `Prüfen`, `+ Bausteine einfügen`, `Pseudocode anzeigen`, `+ Übergang anlegen`) haben verständliche deutsche Namen und Zustände (`aria-pressed` / `aria-expanded` / `aria-selected`).
- [ ] **Modale Dialoge:** Beim Öffnen von Befehlspalette, Projekt-Suche oder Bestätigungsdialogen liest VoiceOver den Dialogtitel vor und verlässt den Dialog beim Wischen nicht; `Escape` / Schließen kehrt zum Auslöser zurück.
- [ ] **Statusmeldungen & Fehler:** Speicherfehler vor „Prüfen“, Gastmodus-Hinweis in SQL und Prüf-Ergebnisse werden über `role="status"` / `role="alert"` angesagt.
- [ ] **Automaten-Zustände:** Zustände sind per VoiceOver anwählbar (`Zustand q0, Startzustand`) und aktivierbar.

## 5. Geteiltes Gerät (Shared-Device-Wipe)

- [ ] **0 Bytes lokaler Speicher:** Im Shared-Device-Modus bleiben `localStorage` und `sessionStorage` leer (`0` Einträge).
- [ ] **Abmelden & Sitzung löschen:** Nach „Abmelden / Sitzung löschen“ sind keine Entwürfe, Dateien oder Sitzungshinweise der vorherigen Person mehr sichtbar (auch nach „Zurück“ im Browser).

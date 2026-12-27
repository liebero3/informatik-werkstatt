# Aufgaben in Lernseiten einbetten

Mit `<oide-embed>` erscheinen Code, SQL-Aufgaben und Bühnen direkt in einer Lernseite. Die Einbettung kommt ohne Anmeldung und ohne Cookies aus und speichert nichts.

```html
<script src="https://embed.example.org/loader.js" defer></script>

<oide-embed origin="https://embed.example.org" module="java">
  <pre><code>public class Main { /* Meine Aufgabe */ }</code></pre>
</oide-embed>

<oide-embed origin="https://embed.example.org" module="stage" demo="grid"></oide-embed>
```

Das Skript darf im Seitenkopf oder im Text stehen, mit oder ohne `defer`. Zeichen wie `<` und `&` im Code müssen als `&lt;` und `&amp;` geschrieben werden.

| Attribut | Bedeutung |
| :--- | :--- |
| `origin` | Adresse des Einbettungsservers. Ohne Angabe gilt die Adresse der Lernseite. |
| `module` | `java`, `python`, `web`, `sql`, `stage`, `blocks`, `struktogramm` oder `automata`. Alles andere wird zu `python`. |
| `demo` | Nur bei `stage`: `turtle`, `grid`, `sprite` oder `plot`. Alles andere wird zu `turtle`. |
| `theme` | `light`, `dark`, `hc-light` oder `hc-dark`. |
| `height` | Höhe in Pixeln von 120 bis 2400, Standard 420. Mit Code auf dem Handy mindestens 320. |
| `lazy` | `false` lädt sofort statt erst beim Scrollen in die Nähe. |
| `template` | Slug einer Vorlage, siehe unten. |

## Grenzen

- Ausführen lässt sich in der Einbettung nur SQL; die Bühne spielt nur ihre eingebauten Beispiele ab. Für alles andere führt der Link „In der Werkbank öffnen“ in die Werkstatt. Er überträgt den Code nicht.
- Steht in einer Einbettung mit `stage` Code aus der Lernseite, erscheint dieser Code als Python-Text mit einem Hinweis und dem Link, und keine Bühne. Das gilt auch, wenn `demo` gesetzt ist. Wer die Bühne zeigen will, lässt den Code weg.
- Vorlagen kann die Einbettung noch nicht laden. Mit `template` erscheint ein Hinweis mit dem Namen der Vorlage und darunter der Code aus der Lernseite, falls einer angegeben ist. Bei `sql` ohne eigenen Code steht darunter die Beispielabfrage, bei `stage` nur dann ein Beispiel, wenn `demo` einen der vier Werte aus der Tabelle hat.
- `blocks`, `struktogramm` und `automata` werden nicht grafisch angezeigt. Es erscheint ein Hinweis mit Link und darunter der Code aus der Lernseite, falls einer angegeben ist.

## Server

Lernseiten anderer Adressen müssen in `OIDE_EMBED_ANCESTORS` stehen, sonst blockiert der Browser den Rahmen. Der Link in die Werkstatt führt zu `OIDE_IDE_ORIGIN`.

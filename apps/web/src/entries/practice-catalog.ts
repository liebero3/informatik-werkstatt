import type { ModuleKind, UiProfileId } from "@oide/contracts";
import type { ParsonsBlock, TieredHintItem } from "@oide/ui";

export interface PracticeParsonsSpec {
  readonly titleDe: string;
  readonly blocks: readonly ParsonsBlock[];
  readonly initialOrder: readonly string[];
  readonly maxIndent: number;
  readonly targetModuleKind: ModuleKind;
  readonly solvedMessageDe: string;
  readonly allowOpenInEditor: boolean;
}

export interface PracticeCheckItem {
  readonly id: string;
  readonly promptDe: string;
  readonly answerDe: string;
}

export interface WorkshopPracticeEntry {
  readonly moduleKind: ModuleKind;
  readonly workshopLabelDe: string;
  readonly starterTitleDe: string;
  readonly starterTaskMarkdown: string;
  readonly primmHeadingDe: string;
  readonly predictQuestionDe: string;
  readonly predictPlaceholderDe: string;
  readonly expectedResultDe: string;
  readonly hintsHeadingDe: string;
  readonly hints: readonly TieredHintItem[];
  readonly parsons?: PracticeParsonsSpec;
  readonly alternativeTitleDe?: string;
  readonly alternativeIntroDe?: string;
  readonly alternativeChecks?: readonly PracticeCheckItem[];
}

export interface ProfilePracticeLabels {
  readonly badgeDe: string;
  readonly extensionHintDe: string;
}

export const PROFILE_PRACTICE_LABELS: Readonly<Record<UiProfileId, ProfilePracticeLabels>> = {
  explorer: {
    badgeDe: "Entdecker (Kl. 6)",
    extensionHintDe: "Tipp für den Einstieg: Erst kurz raten, dann starten und genau beobachten.",
  },
  workshop: {
    badgeDe: "Werkstatt (Kl. 9/10)",
    extensionHintDe: "Tipp: Vergleiche deine Vermutung mit dem Lauf und verändere danach gezielt einen Wert.",
  },
  sek2: {
    badgeDe: "Sek II / Abitur",
    extensionHintDe: "Tipp: Formuliere eine präzise Vorhersage inklusive Randfällen und prüfe sie am Lauf.",
  },
};

export const WORKSHOP_LABELS_DE: Readonly<Record<ModuleKind, string>> = {
  blocks: "Blöcke (Kl. 6)",
  python: "Python",
  web: "Web",
  java: "Java 21",
  sql: "SQL",
  struktogramm: "Struktogramm",
  automata: "Automaten",
};

const QUEUE_PARSONS_BLOCKS: readonly ParsonsBlock[] = [
  {
    id: "q-sig",
    code: "public int anzahlElemente(Queue<String> q) {",
    expectedIndent: 0,
  },
  {
    id: "q-init-help",
    code: "Queue<String> hilfe = new Queue<String>();",
    expectedIndent: 1,
  },
  {
    id: "q-init-count",
    code: "int anzahl = 0;",
    expectedIndent: 1,
  },
  {
    id: "q-while-count",
    code: "while (!q.isEmpty()) {",
    expectedIndent: 1,
  },
  {
    id: "q-distractor-early-deq",
    code: "q.dequeue(); // vor front()!",
    expectedIndent: 2,
    isDistractor: true,
  },
  {
    id: "q-enqueue-help",
    code: "hilfe.enqueue(q.front());",
    expectedIndent: 2,
  },
  {
    id: "q-dequeue",
    code: "q.dequeue();",
    expectedIndent: 2,
  },
  {
    id: "q-inc",
    code: "anzahl++;",
    expectedIndent: 2,
  },
  {
    id: "q-end-while-1",
    code: "}",
    expectedIndent: 1,
  },
  {
    id: "q-while-restore",
    code: "while (!hilfe.isEmpty()) {",
    expectedIndent: 1,
  },
  {
    id: "q-restore-enq",
    code: "q.enqueue(hilfe.front());",
    expectedIndent: 2,
  },
  {
    id: "q-restore-deq",
    code: "hilfe.dequeue();",
    expectedIndent: 2,
  },
  {
    id: "q-end-while-2",
    code: "}",
    expectedIndent: 1,
  },
  {
    id: "q-return",
    code: "return anzahl;",
    expectedIndent: 1,
  },
  {
    id: "q-end-method",
    code: "}",
    expectedIndent: 0,
  },
];

const QUEUE_PARSONS_INITIAL_ORDER: readonly string[] = [
  "q-sig",
  "q-init-count",
  "q-init-help",
  "q-while-count",
  "q-distractor-early-deq",
  "q-dequeue",
  "q-enqueue-help",
  "q-inc",
  "q-end-while-1",
  "q-while-restore",
  "q-restore-deq",
  "q-restore-enq",
  "q-end-while-2",
  "q-return",
  "q-end-method",
];

const JAVA_STARTER_PARSONS_BLOCKS: readonly ParsonsBlock[] = [
  {
    id: "j-sig",
    code: "public static void zeigeBegruessung(String name) {",
    expectedIndent: 0,
  },
  {
    id: "j-msg",
    code: 'String text = "Hallo " + name + "!";',
    expectedIndent: 1,
  },
  {
    id: "j-distractor",
    code: "System.out.println(text); // vor der Deklaration",
    expectedIndent: 1,
    isDistractor: true,
  },
  {
    id: "j-print",
    code: "System.out.println(text);",
    expectedIndent: 1,
  },
  {
    id: "j-end",
    code: "}",
    expectedIndent: 0,
  },
];

const JAVA_STARTER_PARSONS_ORDER: readonly string[] = [
  "j-sig",
  "j-distractor",
  "j-print",
  "j-msg",
  "j-end",
];

const PYTHON_FLOWER_PARSONS_BLOCKS: readonly ParsonsBlock[] = [
  {
    id: "py-def",
    code: "def draw_petal(size):",
    expectedIndent: 0,
  },
  {
    id: "py-for",
    code: "for _ in range(4):",
    expectedIndent: 1,
  },
  {
    id: "py-distractor",
    code: "t.left(30)  # falscher Winkel für ein Quadrat",
    expectedIndent: 2,
    isDistractor: true,
  },
  {
    id: "py-fwd",
    code: "t.forward(size)",
    expectedIndent: 2,
  },
  {
    id: "py-turn",
    code: "t.left(90)",
    expectedIndent: 2,
  },
];

const PYTHON_FLOWER_PARSONS_ORDER: readonly string[] = [
  "py-def",
  "py-for",
  "py-turn",
  "py-distractor",
  "py-fwd",
];

const SQL_JOIN_PARSONS_BLOCKS: readonly ParsonsBlock[] = [
  {
    id: "sql-select",
    code: "SELECT u.username, COUNT(l.post_id) AS likes",
    expectedIndent: 0,
  },
  {
    id: "sql-from",
    code: "FROM users u",
    expectedIndent: 0,
  },
  {
    id: "sql-join",
    code: "JOIN posts p ON p.user_id = u.id",
    expectedIndent: 0,
  },
  {
    id: "sql-left",
    code: "LEFT JOIN likes l ON l.post_id = p.id",
    expectedIndent: 0,
  },
  {
    id: "sql-distractor",
    code: "INNER JOIN likes l ON l.post_id = p.id -- verliert 0-Like-Beiträge",
    expectedIndent: 0,
    isDistractor: true,
  },
  {
    id: "sql-where",
    code: "WHERE u.grade_level = 'Q1'",
    expectedIndent: 0,
  },
  {
    id: "sql-group",
    code: "GROUP BY u.username",
    expectedIndent: 0,
  },
  {
    id: "sql-order",
    code: "ORDER BY likes DESC;",
    expectedIndent: 0,
  },
];

const SQL_JOIN_PARSONS_ORDER: readonly string[] = [
  "sql-select",
  "sql-from",
  "sql-left",
  "sql-join",
  "sql-distractor",
  "sql-group",
  "sql-where",
  "sql-order",
];

const WEB_CLICK_PARSONS_BLOCKS: readonly ParsonsBlock[] = [
  {
    id: "web-btn",
    code: 'const btn = document.getElementById("toggle-btn");',
    expectedIndent: 0,
  },
  {
    id: "web-count",
    code: "let clicks = 0;",
    expectedIndent: 0,
  },
  {
    id: "web-listen",
    code: 'btn?.addEventListener("click", () => {',
    expectedIndent: 0,
  },
  {
    id: "web-distractor",
    code: "clicks = 0; // setzt den Zähler bei jedem Klick zurück",
    expectedIndent: 1,
    isDistractor: true,
  },
  {
    id: "web-inc",
    code: "clicks += 1;",
    expectedIndent: 1,
  },
  {
    id: "web-toggle",
    code: 'document.querySelector(".card")?.classList.toggle("accent");',
    expectedIndent: 1,
  },
  {
    id: "web-end",
    code: "});",
    expectedIndent: 0,
  },
];

const WEB_CLICK_PARSONS_ORDER: readonly string[] = [
  "web-count",
  "web-btn",
  "web-listen",
  "web-toggle",
  "web-distractor",
  "web-inc",
  "web-end",
];

function buildBlocksEntry(profile: UiProfileId): WorkshopPracticeEntry {
  const challengeLine =
    profile === "explorer"
      ? "3. Ändere die Wiederholungen auf `4` und den Winkel auf `90°`, damit ein Quadrat entsteht."
      : profile === "workshop"
        ? "3. Baue das Programm zu einem regelmäßigen Achteck um (überlege vorher: `360° ÷ 8`)."
        : "3. Leite die allgemeine Regel für ein regelmäßiges n-Eck (`Winkel = 360° / n`) her und teste `n = 8`.";

  return {
    moduleKind: "blocks",
    workshopLabelDe: WORKSHOP_LABELS_DE.blocks,
    starterTitleDe: "Wie viele Drehungen braucht das Sechseck?",
    starterTaskMarkdown: `# Einstiegsaufgabe · Blöcke (Buntes Sechseck)

Im geöffneten Beispiel zeichnet die Schildkröte ein **Sechseck** mit einer Wiederholungs-Schleife.

1. Überlege vor dem Start: Wie oft dreht sich die Schildkröte um \`60°\`?
2. Starte das Programm und prüfe, ob die Form geschlossen ist und wohin die Schildkröte am Ende schaut.
${challengeLine}

> **Freie Werkstatt:** Änderungen bleiben in dieser Sitzung im Arbeitsspeicher erhalten (ohne Kursbindung kein Server-Speichern).`,
    primmHeadingDe: "PRIMM-Einstieg · Buntes Sechseck",
    predictQuestionDe:
      "Wie viele Drehungen um 60° führt die Schildkröte im Sechseck aus — und in welche Richtung schaut sie am Ende?",
    predictPlaceholderDe: "Ich vermute: … Drehungen, Blick nach …",
    expectedResultDe:
      "Die Schleife läuft 6-mal: 6 × 60° = 360°. Die Schildkröte schließt das Sechseck, schaut am Ende wieder in ihre Startrichtung und sagt „Sechseck fertig!“.",
    hintsHeadingDe: "Gestufte Hilfen (Blöcke · Sechseck)",
    hints: [
      {
        tier: 1,
        titleDe: "Schleife anschauen",
        markdown:
          "Schau auf den gelben **Wiederhole**-Block: Die Zahl darin gibt an, wie oft alle inneren Blöcke nacheinander laufen.",
      },
      {
        tier: 2,
        titleDe: "Drehwinkel zusammenrechnen",
        markdown:
          "Bei jedem Durchlauf dreht sich die Schildkröte um `60°`. Multipliziere Anzahl der Wiederholungen × Drehwinkel (`6 × 60°`).",
      },
      {
        tier: 3,
        titleDe: "Andere Vielecke bauen",
        markdown:
          "Für eine geschlossene Figur braucht die Schildkröte zusammen genau `360°`: für ein Quadrat `4 × 90°`, für ein Achteck `8 × 45°`.",
      },
    ],
    alternativeTitleDe: "Baustein-Check statt Text-Parsons",
    alternativeIntroDe:
      "In der Block-Werkstatt arbeitest du direkt mit visuellen Bausteinen auf der Bühne. Prüfe diese drei Fragen direkt an deinem Sechseck:",
    alternativeChecks: [
      {
        id: "blocks-check-1",
        promptDe: "Was passiert, wenn du nur die Schrittlänge von 80 auf 40 änderst?",
        answerDe:
          "Das Sechseck wird halb so groß, bleibt aber eine geschlossene Figur, weil die 6 Drehungen um 60° unverändert bleiben.",
      },
      {
        id: "blocks-check-2",
        promptDe: "Warum bleibt das Sechseck offen, wenn du nur 5 Wiederholungen einstellst?",
        answerDe:
          "5 × 60° = 300° — es fehlt genau eine Seite und die letzte 60°-Drehung bis zur vollen 360°-Runde.",
      },
      {
        id: "blocks-check-3",
        promptDe: "Welche zwei Zahlen brauchst du für ein regelmäßiges Achteck?",
        answerDe: "8 Wiederholungen und 45° Drehung (denn 8 × 45° = 360°).",
      },
    ],
  };
}

function buildSqlEntry(profile: UiProfileId): WorkshopPracticeEntry {
  const challengeLine =
    profile === "explorer"
      ? "3. Ändere danach `WHERE u.grade_level = 'Q1'` testweise auf eine andere Stufe und vergleiche die Anzahl der Zeilen."
      : profile === "workshop"
        ? "3. Ersetze `LEFT JOIN likes` durch `JOIN likes` und zähle, welche Personen verschwinden."
        : "3. Ersetze `LEFT JOIN likes` durch `JOIN likes` und begründe mit `COUNT(l.post_id)` vs. `COUNT(*)`, warum `0` Likes korrekt gezählt werden.";

  return {
    moduleKind: "sql",
    workshopLabelDe: WORKSHOP_LABELS_DE.sql,
    starterTitleDe: "Welche Zeilen verschwinden ohne LEFT JOIN?",
    starterTaskMarkdown: `# Einstiegsaufgabe · SQL (Instahub)

Die geöffnete Beispielabfrage zählt Likes pro Q1-Person auf der Schuldatenbank **Instahub**.

1. Lies die Abfrage und halte im Tab **Üben** fest, was passiert, wenn du \`LEFT JOIN likes\` durch \`JOIN likes\` ersetzt.
2. Führe die Abfrage aus und vergleiche das Ergebnis (im Gastmodus kannst du die Klauseln im Stepper/Parsons direkt trainieren; zum Ausführen auf der Datenbank kurz anmelden).
${challengeLine}

> **Freie Werkstatt:** Änderungen bleiben in dieser Sitzung im Arbeitsspeicher erhalten.`,
    primmHeadingDe: "PRIMM-Einstieg · Instahub & LEFT JOIN",
    predictQuestionDe:
      "Welche Zeilen verschwinden aus dem Ergebnis, wenn du `LEFT JOIN likes` durch `JOIN likes` ersetzt?",
    predictPlaceholderDe: "Ich vermute: Alle Personen, die …, weil …",
    expectedResultDe:
      "Mit `LEFT JOIN likes` bleiben Q1-Personen, deren Beiträge keine Likes haben, als Zeile mit `likes = 0` erhalten — hier `katherine_j`. Ein innerer `JOIN` entfernt alle Beiträge ohne passenden Eintrag in `likes`, deshalb fehlt ihre Zeile.",
    hintsHeadingDe: "Gestufte Hilfen (SQL · LEFT JOIN)",
    hints: [
      {
        tier: 1,
        titleDe: "Welche Tabellen werden verbunden?",
        markdown:
          "Zuerst verbindet `JOIN posts` jede Person mit ihren Beiträgen. Erst danach kommt `LEFT JOIN likes` für die Likes dieser Beiträge.",
      },
      {
        tier: 2,
        titleDe: "Unterschied JOIN vs. LEFT JOIN",
        markdown:
          "Ein `JOIN` behält nur Treffer auf **beiden** Seiten. Ein `LEFT JOIN` behält alle Zeilen der linken Seite (`posts`) und füllt fehlende Likes mit `NULL`.",
      },
      {
        tier: 3,
        titleDe: "Warum COUNT(l.post_id) statt COUNT(*)?",
        markdown:
          "`COUNT(l.post_id)` ignoriert `NULL`-Werte aus dem `LEFT JOIN` und liefert daher exakt `0` statt `1` für einen Beitrag ohne Likes.",
      },
    ],
    parsons: {
      titleDe: "SQL-Parsons · Klausel-Reihenfolge mit LEFT JOIN",
      blocks: SQL_JOIN_PARSONS_BLOCKS,
      initialOrder: SQL_JOIN_PARSONS_ORDER,
      maxIndent: 1,
      targetModuleKind: "sql",
      solvedMessageDe:
        "[Parsons] Gelöst! Alle SQL-Klauseln stehen in gültiger Schreibreihenfolge.",
      allowOpenInEditor: false,
    },
  };
}

function buildPythonEntry(profile: UiProfileId): WorkshopPracticeEntry {
  const challengeLine =
    profile === "explorer"
      ? "3. Ändere die Zahl in `for i in range(12):` und den Drehwinkel `t.left(30)` so, dass eine 6-blättrige Blume entsteht (`6 × 60°`)."
      : profile === "workshop"
        ? "3. Verändere `range(12)` und `t.left(30)` zu einer 8-blättrigen Blüte und prüfe die Endrichtung in der Konsole."
        : "3. Parametrisiere die Anzahl der Blütenblätter `n` über eine eigene Funktion `draw_flower(n, size)` mit Winkel `360 / n`.";

  return {
    moduleKind: "python",
    workshopLabelDe: WORKSHOP_LABELS_DE.python,
    starterTitleDe: "Wie entsteht aus 12 Quadraten eine Blüte?",
    starterTaskMarkdown: `# Einstiegsaufgabe · Python (Turtle-Blüte)

Das geöffnete Skript zeichnet mit \`draw_petal(95)\` eine geometrische Blüte und gibt am Ende Position und Richtung aus.

1. Lies die beiden \`for\`-Schleifen und halte im Tab **Üben** deine Vorhersage fest.
2. Starte das Programm und vergleiche Zeichnung sowie Konsolenausgabe mit deiner Vorhersage.
${challengeLine}

> **Freie Werkstatt:** Änderungen bleiben in dieser Sitzung im Arbeitsspeicher erhalten.`,
    primmHeadingDe: "PRIMM-Einstieg · Turtle-Blüte",
    predictQuestionDe:
      "Wie viele Quadrate zeichnet das Skript insgesamt — und welche Endrichtung (in Grad) erscheint in der Konsole?",
    predictPlaceholderDe: "Ich vermute: … Quadrate, Richtung …°",
    expectedResultDe:
      "Die äußere Schleife läuft 12-mal und dreht jeweils um 30° (12 × 30° = 360°). Jedes Blütenblatt ist ein Quadrat (4 × 90°). Die Konsole meldet Position `(0, 0)` und Richtung `0°`.",
    hintsHeadingDe: "Gestufte Hilfen (Python · Turtle-Blüte)",
    hints: [
      {
        tier: 1,
        titleDe: "Innere und äußere Schleife trennen",
        markdown:
          "`draw_petal(size)` enthält `for _ in range(4):` — das zeichnet ein einzelnes Quadrat. Die Schleife am Ende ruft `draw_petal` 12-mal auf.",
      },
      {
        tier: 2,
        titleDe: "Farbauswahl mit Modulo (%)",
        markdown:
          "`colors[i % len(colors)]` läuft die 6 Farben zyklisch durch, sodass die Liste nach Farbe 6 wieder bei Index `0` beginnt.",
      },
      {
        tier: 3,
        titleDe: "Drehwinkel anpassen",
        markdown:
          "Damit die Blüte genau einen Vollkreis füllt, gilt `anzahl * winkel = 360` — also z. B. `8` Blätter mit `t.left(45)`.",
      },
    ],
    parsons: {
      titleDe: "2D-Parsons · Python-Funktion draw_petal(size)",
      blocks: PYTHON_FLOWER_PARSONS_BLOCKS,
      initialOrder: PYTHON_FLOWER_PARSONS_ORDER,
      maxIndent: 2,
      targetModuleKind: "python",
      solvedMessageDe:
        "[Parsons] Gelöst! Die Einrückungen und Befehle von draw_petal(size) sind korrekt.",
      allowOpenInEditor: false,
    },
  };
}

function buildWebEntry(profile: UiProfileId): WorkshopPracticeEntry {
  const challengeLine =
    profile === "explorer"
      ? "3. Ändere in `index.html` den Namen „Kim Beispiel“ in einen eigenen Fantasienamen und teste die Vorschau."
      : profile === "workshop"
        ? "3. Ergänze in `app.js` eine Meldung für genau 5 Klicks oder ändere die Akzentfarbe in `style.css`."
        : "3. Erweitere `app.js` um `aria-pressed` auf `#toggle-btn`, sodass Screenreader den aktiven Zustand erkennen.";

  return {
    moduleKind: "web",
    workshopLabelDe: WORKSHOP_LABELS_DE.web,
    starterTitleDe: "Wie reagiert die Visitenkarte auf Klicks?",
    starterTaskMarkdown: `# Einstiegsaufgabe · Web (Interaktive Visitenkarte)

Das geöffnete Projekt besteht aus \`index.html\`, \`style.css\` und \`app.js\`.

1. Schau in \`app.js\` nach, was beim Klick auf \`#toggle-btn\` passiert, und halte deine Vorhersage fest.
2. Klicke in der Vorschau dreimal auf **„Farbschema wechseln“** und prüfe Aussehen und Statuszeile.
${challengeLine}

> **Freie Werkstatt:** Änderungen bleiben in dieser Sitzung im Arbeitsspeicher erhalten.`,
    primmHeadingDe: "PRIMM-Einstieg · Interaktive Visitenkarte",
    predictQuestionDe:
      "Welchen Zustand hat die Karte (hell oder dunkel) und welcher Text steht in `#status`, nachdem du dreimal geklickt hast?",
    predictPlaceholderDe: "Ich vermute: Karte …, Text …, weil …",
    expectedResultDe:
      "Nach 3 Klicks (ungerade Anzahl) ist die CSS-Klasse `.accent` aktiv (dunkler Hintergrund) und `#status` zeigt „Farbwechsel: 3× geklickt“.",
    hintsHeadingDe: "Gestufte Hilfen (Web · HTML/CSS/JS)",
    hints: [
      {
        tier: 1,
        titleDe: "Zusammenspiel der drei Dateien",
        markdown:
          "`index.html` liefert Struktur und IDs (`#toggle-btn`, `#status`), `style.css` gestaltet `.card.accent`, und `app.js` reagiert auf Klicks.",
      },
      {
        tier: 2,
        titleDe: "Was macht classList.toggle?",
        markdown:
          '`card?.classList.toggle("accent")` fügt die Klasse hinzu, wenn sie fehlt, und entfernt sie, wenn sie schon da ist (1=an, 2=aus, 3=an).',
      },
      {
        tier: 3,
        titleDe: "Text sicher aktualisieren",
        markdown:
          "`status.textContent = ...` ersetzt den sichtbaren Text ohne HTML einzuschleusen — sauber und sicher gegen XSS.",
      },
    ],
    parsons: {
      titleDe: "2D-Parsons · Klick-Handler in app.js",
      blocks: WEB_CLICK_PARSONS_BLOCKS,
      initialOrder: WEB_CLICK_PARSONS_ORDER,
      maxIndent: 2,
      targetModuleKind: "web",
      solvedMessageDe:
        "[Parsons] Gelöst! Klick-Zähler und classList.toggle sind in der richtigen Reihenfolge.",
      allowOpenInEditor: false,
    },
  };
}

function buildJavaEntry(profile: UiProfileId): WorkshopPracticeEntry {
  if (profile === "sek2") {
    return {
      moduleKind: "java",
      workshopLabelDe: WORKSHOP_LABELS_DE.java,
      starterTitleDe: "Einstieg & NRW-Queue zerstörungsfrei zählen",
      starterTaskMarkdown: `# Einstiegsaufgabe · Java 21 (Sek II)

1. Starte \`Main.java\` und prüfe die Ausgabe in der Konsole.
2. Ergänze eine zweite Methode oder wechsle in den Tab **Üben**, um das zerstörungsfreie Zählen einer NRW-\`Queue<String>\` mit PRIMM und 2D-Parsons zu trainieren.
3. Übernimm bei Bedarf die gelöste Parsons-Methode sicher als eigene freie Datei (eine geöffnete Kursaufgabe bleibt unverändert).

> **Freie Werkstatt:** Änderungen bleiben in dieser Sitzung im Arbeitsspeicher erhalten.`,
      primmHeadingDe: "PRIMM-Ablauf · NRW-Queue zählen",
      predictQuestionDe:
        "Was passiert mit einer NRW-Queue, wenn du ihre Elemente nur mit `dequeue()` zählst, ohne sie zwischenzuspeichern?",
      predictPlaceholderDe: "Kurze Prognose eingeben, um die nächsten Phasen freizuschalten…",
      expectedResultDe:
        "Nach dem Zählen ist die Original-Queue leer! Mit einer Hilfs-Queue (`hilfe.enqueue(q.front())`) und anschließender Rückübertragung bleiben Reihenfolge und Inhalt vollständig erhalten.",
      hintsHeadingDe: "Gestufte Hilfen (Java · NRW-Queue)",
      hints: [
        {
          tier: 1,
          titleDe: "Zustandsänderung von dequeue() bedenken",
          markdown:
            "Bei der NRW-`Queue` entfernt `dequeue()` das vorderste Element dauerhaft. Wenn du nur mit `while (!q.isEmpty())` zählst, ist `q` danach leer.",
        },
        {
          tier: 2,
          titleDe: "Hilfs-Queue anlegen",
          markdown:
            "Lege vor der Schleife eine zweite Schlange an: `Queue<String> hilfe = new Queue<String>();` und speichere jedes Element mit `hilfe.enqueue(q.front());` **vor** `q.dequeue();`.",
        },
        {
          tier: 3,
          titleDe: "Reihenfolge wiederherstellen",
          markdown:
            "Übertrage nach dem Zählen alle Elemente in einer zweiten Schleife `while (!hilfe.isEmpty())` zurück nach `q`. Da beide Strukturen FIFO arbeiten, bleibt die ursprüngliche Reihenfolge exakt erhalten.",
        },
      ],
      parsons: {
        titleDe: "2D-Parsons · Elemente einer NRW-Queue zerstörungsfrei zählen",
        blocks: QUEUE_PARSONS_BLOCKS,
        initialOrder: QUEUE_PARSONS_INITIAL_ORDER,
        maxIndent: 3,
        targetModuleKind: "java",
        solvedMessageDe:
          "[Parsons] Gelöst! Alle Zeilen der NRW-Queue-Methode sind korrekt geordnet.",
        allowOpenInEditor: true,
      },
    };
  }

  const challengeLine =
    profile === "explorer"
      ? "3. Ändere den Text in `System.out.println(...)` auf deinen eigenen Begrüßungssatz."
      : "3. Ergänze eine `String`-Variable `name` und gib eine persönliche Begrüßung aus.";

  return {
    moduleKind: "java",
    workshopLabelDe: WORKSHOP_LABELS_DE.java,
    starterTitleDe: "Erste Ausgabe in Main.java prüfen & erweitern",
    starterTaskMarkdown: `# Einstiegsaufgabe · Java 21

In \`Main.java\` steht ein minimales Startprogramm mit der Methode \`main\`.

1. Überlege vor dem Start: Welche exakte Zeile erscheint in der Konsole?
2. Starte \`Main.java\` und vergleiche deine Vorhersage mit der Konsolenausgabe.
${challengeLine}

> **Freie Werkstatt:** Änderungen bleiben in dieser Sitzung im Arbeitsspeicher erhalten.`,
    primmHeadingDe: "PRIMM-Einstieg · Erste Java-Ausgabe",
    predictQuestionDe:
      "Welche exakte Ausgabe erzeugt `Main.java` beim Start — und warum braucht Java die Methode `main`?",
    predictPlaceholderDe: "Ich vermute: …; main ist nötig, weil …",
    expectedResultDe:
      'In der Konsole erscheint genau „Hallo Informatik-Werkstatt!“. Die Methode `public static void main(String[] args)` ist der feste Startpunkt jedes Java-Programms.',
    hintsHeadingDe: "Gestufte Hilfen (Java · Einstieg)",
    hints: [
      {
        tier: 1,
        titleDe: "Anführungszeichen beachten",
        markdown:
          'Text in Java steht immer in doppelten Anführungszeichen, z. B. `"Hallo Welt!"`.',
      },
      {
        tier: 2,
        titleDe: "Semikolon am Zeilenende",
        markdown:
          "Jede einzelne Anweisung wie `System.out.println(...);` endet in Java mit einem Semikolon `;`.",
      },
      {
        tier: 3,
        titleDe: "Variable mit Text verknüpfen",
        markdown:
          'Mit `String name = "Alex";` und `System.out.println("Hallo " + name + "!");` setzt Java zwei Texte zusammen.',
      },
    ],
    parsons: {
      titleDe: "2D-Parsons · Begrüßungs-Methode ordnen",
      blocks: JAVA_STARTER_PARSONS_BLOCKS,
      initialOrder: JAVA_STARTER_PARSONS_ORDER,
      maxIndent: 2,
      targetModuleKind: "java",
      solvedMessageDe:
        "[Parsons] Gelöst! Deklaration und Ausgabe der Java-Methode sind korrekt geordnet.",
      allowOpenInEditor: true,
    },
  };
}

function buildAutomataEntry(profile: UiProfileId): WorkshopPracticeEntry {
  const challengeLine =
    profile === "explorer"
      ? "3. Probiere im Wort-Tester die Eingaben `0`, `1` und `11` aus und beobachte den aktuellen Zustand."
      : profile === "workshop"
        ? "3. Teste `101`, `1011` und das leere Wort und prüfe, welche Eigenschaft alle akzeptierten Wörter teilen."
        : "3. Formuliere die akzeptierte Sprache $L(A)$ formal und prüfe, ob der DEA vollständig ist.";

  return {
    moduleKind: "automata",
    workshopLabelDe: WORKSHOP_LABELS_DE.automata,
    starterTitleDe: "Welche Wörter akzeptiert der DEA?",
    starterTaskMarkdown: `# Einstiegsaufgabe · Automaten (Gerade Anzahl Einsen)

Der geöffnete deterministische endliche Automat (DEA) besitzt zwei Zustände (\`q0\` Start- und Endzustand, \`q1\`) über dem Alphabet \`{0, 1}\`.

1. Bestimme vor dem Test im Kopf, in welchem Zustand der Automat nach dem Wort \`1011\` landet.
2. Starte den schrittweisen Lauf mit \`1011\` und \`1010\` und vergleiche deine Vorhersage.
${challengeLine}

> **Freie Werkstatt:** Änderungen bleiben in dieser Sitzung im Arbeitsspeicher erhalten.`,
    primmHeadingDe: "PRIMM-Einstieg · Gerade Anzahl Einsen (DEA)",
    predictQuestionDe:
      "Wird das Wort `1011` vom geöffneten DEA akzeptiert oder verworfen — und in welchem Zustand endet der Lauf?",
    predictPlaceholderDe: "Ich vermute: Es wird …, Ende in …, weil …",
    expectedResultDe:
      "`1011` wird verworfen: `q0 --1--> q1 --0--> q1 --1--> q0 --1--> q1`. Weil `q1` kein akzeptierender Zustand ist (drei Einsen = ungerade), lehnt der DEA das Wort ab.",
    hintsHeadingDe: "Gestufte Hilfen (Automaten · DEA)",
    hints: [
      {
        tier: 1,
        titleDe: "Bedeutung von 0-Übergängen",
        markdown:
          "Jede `0` führt als Schleife in denselben Zustand zurück — Nullen ändern also nicht, ob bisher gerade oder ungerade viele Einsen gelesen wurden.",
      },
      {
        tier: 2,
        titleDe: "Bedeutung von 1-Übergängen",
        markdown:
          "Jede `1` wechselt zwischen `q0` (gerade Anzahl Einsen) und `q1` (ungerade Anzahl Einsen).",
      },
      {
        tier: 3,
        titleDe: "Das leere Wort prüfen",
        markdown:
          "Da `q0` gleichzeitig Start- und akzeptierender Zustand ist, wird auch das leere Wort (0 Einsen = gerade) akzeptiert.",
      },
    ],
    alternativeTitleDe: "Wort-Prüfplan statt Code-Parsons",
    alternativeIntroDe:
      "In der Automaten-Werkstatt prüfst du Übergänge direkt am Graphen. Teste diese vier Wörter und klappe danach den Selbstcheck auf:",
    alternativeChecks: [
      {
        id: "auto-check-1",
        promptDe: "Leeres Wort (0 Zeichen): akzeptiert oder verworfen?",
        answerDe: "Akzeptiert — der Startzustand `q0` ist zugleich akzeptierender Zustand (0 Einsen ist gerade).",
      },
      {
        id: "auto-check-2",
        promptDe: "Wort `101`: in welchem Zustand endet der DEA?",
        answerDe: "In `q0` (akzeptiert), denn `101` enthält genau zwei Einsen.",
      },
      {
        id: "auto-check-3",
        promptDe: "Wort `1011`: warum wird es verworfen?",
        answerDe: "Es enthält drei Einsen (ungerade) und endet deshalb im nicht akzeptierenden Zustand `q1`.",
      },
      {
        id: "auto-check-4",
        promptDe: "Wort `1010`: was ändert die letzte `0` gegenüber `101`?",
        answerDe: "Nichts — eine `0` lässt den Zustand unverändert, der Lauf endet weiter in `q0` (akzeptiert).",
      },
    ],
  };
}

function buildStruktogrammEntry(profile: UiProfileId): WorkshopPracticeEntry {
  const challengeLine =
    profile === "explorer"
      ? "3. Füge eine Eingabe, eine einfache `Wenn … sonst …`-Verzweigung und zwei Ausgaben hinzu."
      : profile === "workshop"
        ? "3. Modelliere eine Ampel- oder Punkteprüfung (`>= 50` bestanden) und spiele das Diagramm mit den Grenzwerten im Kopf durch."
        : "3. Entwirf einen Algorithmus mit kopfgesteuerter Schleife und prüfe seine Schleifenbedingung mit einem Schreibtischtest (notiere die Variablenwerte nach jedem Durchlauf).";

  return {
    moduleKind: "struktogramm",
    workshopLabelDe: WORKSHOP_LABELS_DE.struktogramm,
    starterTitleDe: "Algorithmus Schritt für Schritt als Struktogramm planen",
    starterTaskMarkdown: `# Einstiegsaufgabe · Struktogramm

Mit einem Nassi-Shneiderman-Diagramm planst du Abläufe klar von oben nach unten — ganz ohne Sprachsyntax.

1. Überlege vor dem Bauen: Welcher Zweig einer Verzweigung (\`punktzahl >= 50\`) greift bei genau \`50\`?
2. Füge Bausteine über die Werkzeugleiste hinzu und spiele den Ablauf mit einem Beispielwert im Kopf durch.
${challengeLine}

> **Freie Werkstatt:** Änderungen bleiben in dieser Sitzung im Arbeitsspeicher erhalten.`,
    primmHeadingDe: "PRIMM-Einstieg · Verzweigung im Struktogramm",
    predictQuestionDe:
      "Welcher Zweig (Wahr oder Falsch) wird bei `punktzahl >= 50` ausgeführt, wenn `punktzahl = 50` ist — und wann greift der andere Zweig?",
    predictPlaceholderDe: "Ich vermute: …-Zweig, der andere bei …",
    expectedResultDe:
      "Weil die Bedingung `>=` (größer oder gleich) heißt, ist `50 >= 50` wahr — es läuft der Wahr-Zweig. Erst bei `49` oder kleiner wird der Falsch-Zweig (sonst) ausgeführt.",
    hintsHeadingDe: "Gestufte Hilfen (Struktogramm)",
    hints: [
      {
        tier: 1,
        titleDe: "Leserichtung im Struktogramm",
        markdown:
          "Ein Struktogramm wird immer von **oben nach unten** abgearbeitet. Anweisungsblöcke stehen direkt untereinander.",
      },
      {
        tier: 2,
        titleDe: "Verzweigung richtig prüfen",
        markdown:
          "Achte auf den genauen Vergleichsoperator: `>` schließt den Grenzwert aus, `>=` schließt ihn ein.",
      },
      {
        tier: 3,
        titleDe: "Schleifenbedingung absichern",
        markdown:
          "Verändere innerhalb einer Schleife immer die Variable, die in der Bedingung geprüft wird, damit der Ablauf sicher endet.",
      },
    ],
    alternativeTitleDe: "Struktogramm-Checkliste statt Code-Parsons",
    alternativeIntroDe:
      "Struktogramme werden visuell aus Kontrollstruktur-Blöcken aufgebaut. Prüfe deinen Entwurf anhand dieser drei Punkte:",
    alternativeChecks: [
      {
        id: "str-check-1",
        promptDe: "Wird der Eingabewert vor der ersten Verzweigung eingelesen oder gesetzt?",
        answerDe: "Ja — zuerst steht der Eingabe-/Zuweisungsblock, danach erst die Prüfung.",
      },
      {
        id: "str-check-2",
        promptDe: "Enthalten beide Zweige (Wahr und Falsch) einer Verzweigung die richtigen Bausteine?",
        answerDe: "Links (Wahr) steht, was bei erfüllter Bedingung passiert, rechts (Falsch) steht der Sonst-Fall.",
      },
      {
        id: "str-check-3",
        promptDe: "Hast du den Grenzfall (z. B. exakt 50) einmal im Kopf durchgespielt?",
        answerDe: "Grenzwerte decken typische Off-by-One-Fehler (`>` statt `>=`) sofort auf.",
      },
    ],
  };
}

/**
 * Resolves the workshop- and profile-specific practice entry (PRIMM, starter task,
 * tiered hints, and Parsons or an honest workshop-appropriate alternative).
 */
export function getWorkshopPracticeEntry(
  moduleKind: ModuleKind,
  profile: UiProfileId,
): WorkshopPracticeEntry {
  switch (moduleKind) {
    case "blocks":
      return buildBlocksEntry(profile);
    case "sql":
      return buildSqlEntry(profile);
    case "python":
      return buildPythonEntry(profile);
    case "web":
      return buildWebEntry(profile);
    case "java":
      return buildJavaEntry(profile);
    case "automata":
      return buildAutomataEntry(profile);
    case "struktogramm":
      return buildStruktogrammEntry(profile);
  }
}

/**
 * Resolves the markdown displayed in the "Aufgabe" inspector tab.
 * Active course assignment instructions ALWAYS take precedence over guest starter tasks.
 */
export function resolveWorkshopTaskMarkdown(
  activeWorkspace: {
    readonly title: string;
    readonly instructionsMarkdown?: string;
  } | null,
  moduleKind: ModuleKind,
  profile: UiProfileId,
): string {
  if (activeWorkspace !== null) {
    const trimmed = activeWorkspace.instructionsMarkdown?.trim() ?? "";
    if (trimmed.length === 0) {
      return `# ${activeWorkspace.title}\n\nFür diese Kursaufgabe wurde keine Aufgabenstellung hinterlegt.`;
    }
    if (/^#\s/.test(trimmed)) {
      return activeWorkspace.instructionsMarkdown!;
    }
    return `# ${activeWorkspace.title}\n\n${trimmed}`;
  }
  return getWorkshopPracticeEntry(moduleKind, profile).starterTaskMarkdown;
}

export type GlossaryCategory =
  | "grundlagen"
  | "oop-java"
  | "datenstrukturen"
  | "sql"
  | "automaten"
  | "web-python";

export type GlossaryLevel = "kl6" | "diffkurs" | "sek2";

export interface GlossaryEntry {
  readonly id: string;
  readonly term: string;
  readonly aliases?: readonly string[];
  readonly category: GlossaryCategory;
  readonly level: GlossaryLevel;
  readonly shortDe: string;
  readonly exampleDe?: string;
}

export const GLOSSARY_CATEGORIES: readonly GlossaryCategory[] = [
  "grundlagen",
  "oop-java",
  "datenstrukturen",
  "sql",
  "automaten",
  "web-python",
];

export const GLOSSARY_CATEGORY_LABELS_DE: Readonly<
  Record<GlossaryCategory, string>
> = {
  grundlagen: "Grundlagen",
  "oop-java": "OOP & Java",
  datenstrukturen: "Datenstrukturen",
  sql: "Datenbanken & SQL",
  automaten: "Automaten & Grammatiken",
  "web-python": "Web & Python",
};

export const GLOSSARY_LEVEL_LABELS_DE: Readonly<Record<GlossaryLevel, string>> =
  {
    kl6: "Kl. 6",
    diffkurs: "Diffkurs 9/10",
    sek2: "Sek II",
  };

/**
 * Curated offline German CS glossary (DaZ-friendly, plain language, zero network calls).
 */
export const INFORMATIK_GLOSSARY_DE: readonly GlossaryEntry[] = [
  // --- Grundlagen (11) ---
  {
    id: "algorithmus",
    term: "Algorithmus",
    aliases: ["Rechenvorschrift", "Ablaufplan"],
    category: "grundlagen",
    level: "kl6",
    shortDe:
      "Eine eindeutige Schritt-für-Schritt-Anleitung, die ein Problem in endlich vielen Schritten löst.",
    exampleDe:
      "Rezept oder Sortierverfahren: Für jede Eingabe ist klar, welcher Schritt als Nächstes folgt.",
  },
  {
    id: "variable",
    term: "Variable",
    aliases: ["Speicherplatz", "Bezeichner"],
    category: "grundlagen",
    level: "kl6",
    shortDe:
      "Ein benannter Speicherplatz für einen Wert, der sich während des Programmlaufs ändern kann.",
    exampleDe: "int punkte = 0; punkte = punkte + 1;",
  },
  {
    id: "datentyp",
    term: "Datentyp",
    aliases: ["Typ", "int", "String", "boolean", "double"],
    category: "grundlagen",
    level: "kl6",
    shortDe:
      "Legt fest, welche Art von Werten eine Variable speichern darf und welche Operationen erlaubt sind.",
    exampleDe:
      "int für ganze Zahlen (42), double für Kommazahlen (3.5), boolean für wahr/falsch, String für Text.",
  },
  {
    id: "schleife",
    term: "Schleife",
    aliases: ["while", "for", "Wiederholung", "Loop"],
    category: "grundlagen",
    level: "kl6",
    shortDe:
      "Wiederholt Anweisungen, solange eine Bedingung erfüllt ist oder für eine feste Anzahl von Durchläufen.",
    exampleDe: "while (!warteschlange.isEmpty()) { ... }",
  },
  {
    id: "bedingung",
    term: "Bedingung (Verzweigung)",
    aliases: ["if", "else", "Fallunterscheidung", "Auswahl"],
    category: "grundlagen",
    level: "kl6",
    shortDe:
      "Prüft eine Aussage (wahr oder falsch) und führt nur dann bestimmte Anweisungen aus.",
    exampleDe: "if (alter >= 18) { ... } else { ... }",
  },
  {
    id: "funktion-methode",
    term: "Funktion / Methode",
    aliases: ["Unterprogramm", "Prozedur", "Operation"],
    category: "grundlagen",
    level: "diffkurs",
    shortDe:
      "Ein benannter Code-Baustein für eine Teilaufgabe, der mehrfach aufgerufen werden kann. In Klassen heißt er Methode.",
    exampleDe: "public int summe(int a, int b) { return a + b; }",
  },
  {
    id: "parameter",
    term: "Parameter",
    aliases: ["Argument", "Übergabewert"],
    category: "grundlagen",
    level: "diffkurs",
    shortDe:
      "Ein Eingabewert, den eine Funktion oder Methode beim Aufruf erhält, um damit zu arbeiten.",
    exampleDe: "In zeichneKreis(int radius) ist radius der Parameter.",
  },
  {
    id: "rueckgabewert",
    term: "Rückgabewert",
    aliases: ["return", "Ergebniswert"],
    category: "grundlagen",
    level: "diffkurs",
    shortDe:
      "Das Ergebnis, das eine Methode mit return an die aufrufende Stelle zurückliefert. void bedeutet: kein Rückgabewert.",
    exampleDe: "return anzahl;",
  },
  {
    id: "rekursion",
    term: "Rekursion",
    aliases: ["Selbstaufruf", "rekursiv"],
    category: "grundlagen",
    level: "sek2",
    shortDe:
      "Eine Methode ruft sich selbst mit einem kleineren Teilproblem auf, bis ein einfacher Grundfall erreicht ist.",
    exampleDe: "fakultaet(n) = n * fakultaet(n - 1) mit Grundfall n <= 1.",
  },
  {
    id: "abbruchbedingung",
    term: "Abbruchbedingung",
    aliases: ["Basisfall", "Grundfall", "Terminierung"],
    category: "grundlagen",
    level: "sek2",
    shortDe:
      "Die Bedingung, bei der eine Rekursion oder Schleife sicher endet. Ohne sie entsteht eine Endlosschleife oder ein StackOverflowError.",
    exampleDe: "if (baum.isEmpty()) { return 0; }",
  },
  {
    id: "zeitkomplexitaet",
    term: "Zeitkomplexität",
    aliases: ["Laufzeit", "O-Notation", "Big-O", "Aufwand"],
    category: "grundlagen",
    level: "sek2",
    shortDe:
      "Beschreibt, wie stark die Anzahl der Rechenschritte wächst, wenn die Eingabegröße n größer wird.",
    exampleDe:
      "O(1) konstant, O(log n) binäre Suche, O(n) linearer Durchlauf, O(n²) einfache Sortierverfahren.",
  },

  // --- OOP & Java (11) ---
  {
    id: "klasse",
    term: "Klasse",
    aliases: ["Bauplan", "class"],
    category: "oop-java",
    level: "diffkurs",
    shortDe:
      "Ein Bauplan für Objekte. Eine Klasse legt fest, welche Attribute (Daten) und Methoden (Fähigkeiten) die Objekte haben.",
    exampleDe: "public class Bestellung { ... }",
  },
  {
    id: "objekt-instanz",
    term: "Objekt (Instanz)",
    aliases: ["Instanz", "new", "Exemplar"],
    category: "oop-java",
    level: "diffkurs",
    shortDe:
      "Ein konkretes Exemplar einer Klasse im Arbeitsspeicher, das mit new erzeugt wird und eigene Attributwerte besitzt.",
    exampleDe: 'Bestellung b = new Bestellung("Pizza", 2);',
  },
  {
    id: "attribut",
    term: "Attribut",
    aliases: ["Instanzvariable", "Feld", "Eigenschaft"],
    category: "oop-java",
    level: "diffkurs",
    shortDe:
      "Eine Variable innerhalb einer Klasse, die den Zustand eines Objekts dauerhaft speichert.",
    exampleDe: "private int anzahl;",
  },
  {
    id: "konstruktor",
    term: "Konstruktor",
    aliases: ["Erzeugungsmethode", "Initialisierung"],
    category: "oop-java",
    level: "diffkurs",
    shortDe:
      "Eine besondere Methode mit demselben Namen wie die Klasse, die beim Erzeugen mit new die Startwerte der Attribute setzt.",
    exampleDe: "public Bestellung(String name) { this.name = name; }",
  },
  {
    id: "referenz-zeiger",
    term: "Referenz (Zeiger)",
    aliases: ["Zeiger", "Verweis", "Pointer", "Objektreferenz"],
    category: "oop-java",
    level: "sek2",
    shortDe:
      "Eine Variable speichert nicht das Objekt selbst, sondern die Adresse (den Pfeil) auf das Objekt im Speicher.",
    exampleDe:
      "Zwei Variablen können auf dasselbe Objekt zeigen; Änderungen über eine Variable sind über die andere sichtbar.",
  },
  {
    id: "nullpointerexception",
    term: "NullPointerException",
    aliases: ["NPE", "null", "Leere Referenz"],
    category: "oop-java",
    level: "sek2",
    shortDe:
      "Laufzeitfehler in Java, wenn auf einer Referenz mit dem Wert null (kein Objekt vorhanden) eine Methode aufgerufen wird.",
    exampleDe:
      "Immer vorher prüfen: if (b != null) oder if (!queue.isEmpty()).",
  },
  {
    id: "kapselung",
    term: "Kapselung",
    aliases: ["Geheimnisprinzip", "private", "public", "Getter", "Setter"],
    category: "oop-java",
    level: "sek2",
    shortDe:
      "Attribute werden mit private vor direktem Zugriff von außen geschützt und nur kontrolliert über public-Methoden verändert.",
    exampleDe: "private int kontostand; public int getKontostand() { ... }",
  },
  {
    id: "vererbung",
    term: "Vererbung",
    aliases: ["extends", "Oberklasse", "Unterklasse", "Superklasse"],
    category: "oop-java",
    level: "sek2",
    shortDe:
      "Eine Unterklasse übernimmt Attribute und Methoden einer Oberklasse (extends) und kann sie erweitern oder überschreiben.",
    exampleDe: "public class Pkw extends Fahrzeug { ... }",
  },
  {
    id: "polymorphie",
    term: "Polymorphie",
    aliases: ["Vielgestaltigkeit", "Überschreiben", "Override", "dynamische Bindung"],
    category: "oop-java",
    level: "sek2",
    shortDe:
      "Derselbe Methodenaufruf führt je nach tatsächlichem Objekttyp zur Laufzeit unterschiedliches Verhalten aus.",
    exampleDe: "Fahrzeug f = new Fahrrad(); f.bewegen(); ruft Fahrrad.bewegen() auf.",
  },
  {
    id: "schnittstelle-interface",
    term: "Schnittstelle (Interface)",
    aliases: ["Interface", "implements", "Vertrag"],
    category: "oop-java",
    level: "sek2",
    shortDe:
      "Legt fest, welche Methoden eine Klasse anbieten muss, ohne deren genaue Umsetzung vorzugeben.",
    exampleDe: "public interface ComparableContent<T> { ... }",
  },
  {
    id: "generics",
    term: "Generics",
    aliases: ["Typparameter", "ContentType", "generisch"],
    category: "oop-java",
    level: "sek2",
    shortDe:
      "Erlaubt Datenstrukturen wie Queue<T> oder List<T>, typsicher für beliebige Elementtypen zu arbeiten.",
    exampleDe: "Queue<Bestellung> warteschlange = new Queue<Bestellung>();",
  },

  // --- Datenstrukturen (7) ---
  {
    id: "schlange-queue",
    term: "Schlange (Queue)",
    aliases: ["Queue", "FIFO", "Warteschlange", "enqueue", "dequeue", "front"],
    category: "datenstrukturen",
    level: "sek2",
    shortDe:
      "Lineare Datenstruktur nach dem FIFO-Prinzip (First In, First Out): Hinten anfügen (enqueue), vorne lesen (front) und entfernen (dequeue).",
    exampleDe:
      "Wie an der Supermarktkasse: Wer zuerst ansteht, kommt zuerst dran.",
  },
  {
    id: "stapel-stack",
    term: "Stapel (Stack)",
    aliases: ["Stack", "LIFO", "Keller", "push", "pop", "top"],
    category: "datenstrukturen",
    level: "sek2",
    shortDe:
      "Lineare Datenstruktur nach dem LIFO-Prinzip (Last In, First Out): Nur das oberste Element kann gelegt (push), gelesen (top) und entfernt (pop) werden.",
    exampleDe: "Wie ein Tellerstapel oder die Rückgängig-Funktion (Undo).",
  },
  {
    id: "liste-list",
    term: "Liste (List)",
    aliases: ["List", "Zeiger", "toFirst", "next", "hasAccess", "getContent"],
    category: "datenstrukturen",
    level: "sek2",
    shortDe:
      "Dynamische Folge von Elementen mit einem aktuellen Zeiger (NRW-List: toFirst, next, hasAccess, getContent, append, remove).",
    exampleDe: "for (liste.toFirst(); liste.hasAccess(); liste.next()) { ... }",
  },
  {
    id: "binaerbaum",
    term: "Binärbaum",
    aliases: ["BinaryTree", "Wurzel", "Blatt", "Teilbaum", "Traversierung"],
    category: "datenstrukturen",
    level: "sek2",
    shortDe:
      "Baumstruktur, bei der jeder Knoten höchstens zwei Kindknoten hat: einen linken und einen rechten Teilbaum.",
    exampleDe:
      "Durchlaufarten: Preorder (W-L-R), Inorder (L-W-R), Postorder (L-R-W).",
  },
  {
    id: "suchbaum",
    term: "Binärer Suchbaum",
    aliases: ["BinarySearchTree", "BST", "Sortierbaum"],
    category: "datenstrukturen",
    level: "sek2",
    shortDe:
      "Ein geordneter Binärbaum: Alle Elemente im linken Teilbaum sind kleiner, alle im rechten Teilbaum größer als die Wurzel.",
    exampleDe:
      "Ein Inorder-Durchlauf liefert alle Elemente in sortierter Reihenfolge.",
  },
  {
    id: "graph",
    term: "Graph",
    aliases: ["Netzwerk", "Adjazenzmatrix", "Adjazenzliste", "gerichtet", "gewichtet"],
    category: "datenstrukturen",
    level: "sek2",
    shortDe:
      "Datenstruktur aus Knoten (Vertices) und Kanten (Edges), um Beziehungen wie Straßennetze oder Freundschaften darzustellen.",
    exampleDe: "Kürzeste Wege lassen sich z. B. mit Breitensuche oder Dijkstra finden.",
  },
  {
    id: "knoten-kante",
    term: "Knoten & Kante",
    aliases: ["Vertex", "Edge", "Nachbar", "Gewicht"],
    category: "datenstrukturen",
    level: "sek2",
    shortDe:
      "Knoten repräsentieren Objekte (z. B. Städte), Kanten verbinden zwei Knoten und können eine Richtung oder ein Gewicht (z. B. Entfernung) haben.",
    exampleDe: "Kante (Köln, Bonn, 30 km) verbindet zwei Knoten.",
  },

  // --- SQL & Datenbanken (7) ---
  {
    id: "primaerschluessel",
    term: "Primärschlüssel",
    aliases: ["Primary Key", "PK", "ID", "Schlüsselattribut"],
    category: "sql",
    level: "diffkurs",
    shortDe:
      "Ein Attribut (oder eine Kombination), das jeden Datensatz einer Tabelle eindeutig identifiziert und niemals leer (NULL) sein darf.",
    exampleDe: "id INTEGER PRIMARY KEY",
  },
  {
    id: "fremdschluessel",
    term: "Fremdschlüssel",
    aliases: ["Foreign Key", "FK", "Referenzielle Integrität"],
    category: "sql",
    level: "sek2",
    shortDe:
      "Ein Attribut in einer Tabelle, das auf den Primärschlüssel einer anderen Tabelle verweist und so beide Tabellen verknüpft.",
    exampleDe: "posts.user_id verweist auf users.id.",
  },
  {
    id: "relation",
    term: "Relation (Tabelle)",
    aliases: ["Tabelle", "Datensatz", "Tupel", "Schema"],
    category: "sql",
    level: "sek2",
    shortDe:
      "In relationalen Datenbanken eine Tabelle aus Spalten (Attributen) und Zeilen (Datensätzen/Tupeln).",
    exampleDe: "users(id, username, grade_level)",
  },
  {
    id: "sql-join",
    term: "JOIN",
    aliases: ["INNER JOIN", "LEFT JOIN", "Verbund", "Verknüpfung"],
    category: "sql",
    level: "sek2",
    shortDe:
      "Verbindet Datensätze aus zwei Tabellen über eine gemeinsame Bedingung (meist Fremdschlüssel = Primärschlüssel).",
    exampleDe: "FROM users u JOIN posts p ON p.user_id = u.id",
  },
  {
    id: "sql-group-by",
    term: "GROUP BY & HAVING",
    aliases: ["GROUP BY", "HAVING", "Aggregatfunktion", "COUNT", "SUM", "AVG"],
    category: "sql",
    level: "sek2",
    shortDe:
      "GROUP BY fasst Zeilen mit gleichem Wert zu Gruppen zusammen (für COUNT, SUM, AVG). HAVING filtert Gruppen, WHERE filtert einzelne Zeilen vorher.",
    exampleDe: "GROUP BY u.username HAVING COUNT(p.id) >= 3",
  },
  {
    id: "normalform",
    term: "Normalform (1NF–3NF)",
    aliases: ["Normalisierung", "Redundanz", "Anomalie", "1NF", "2NF", "3NF"],
    category: "sql",
    level: "sek2",
    shortDe:
      "Regeln zum sauberen Aufteilen von Tabellen, damit Daten nicht doppelt gespeichert werden (Redundanz) und keine Änderungsfehler entstehen.",
    exampleDe:
      "1NF: atomare Werte · 2NF: voll funktional abhängig · 3NF: keine transitiven Abhängigkeiten.",
  },
  {
    id: "sql-injection",
    term: "SQL-Injection",
    aliases: ["Prepared Statement", "Sicherheit", "Parameterisierung"],
    category: "sql",
    level: "sek2",
    shortDe:
      "Sicherheitslücke, wenn Benutzereingaben direkt in einen SQL-Text geklebt werden und dadurch fremde SQL-Befehle ausgeführt werden.",
    exampleDe:
      "Schutz: Immer Prepared Statements mit Platzhaltern (? statt String-Verkettung) nutzen.",
  },

  // --- Automaten & Grammatiken (7) ---
  {
    id: "alphabet-wort",
    term: "Alphabet & Wort",
    aliases: ["Sigma", "Zeichen", "Leeres Wort", "Epsilon", "Formale Sprache"],
    category: "automaten",
    level: "sek2",
    shortDe:
      "Ein Alphabet Σ ist eine endliche Menge erlaubter Zeichen. Ein Wort ist eine endliche Folge daraus; ε bezeichnet das leere Wort.",
    exampleDe: "Über Σ = {0, 1} ist 0110 ein Wort der Länge 4.",
  },
  {
    id: "zustand",
    term: "Zustand",
    aliases: ["Startzustand", "Endzustand", "Akzeptierend", "Übergang"],
    category: "automaten",
    level: "sek2",
    shortDe:
      "Speichert die aktuelle Position eines Automaten beim Lesen eines Wortes. Ein Wort wird akzeptiert, wenn der Automat in einem Endzustand endet.",
    exampleDe: "q0 (Startzustand) → bei Eingabe 'a' → q1 (Endzustand, Doppelkreis).",
  },
  {
    id: "dea",
    term: "DEA (Deterministischer Endlicher Automat)",
    aliases: ["DFA", "deterministisch", "Endlicher Automat"],
    category: "automaten",
    level: "sek2",
    shortDe:
      "Ein endlicher Automat, bei dem es für jeden Zustand und jedes Eingabezeichen genau einen eindeutigen Folgezustand gibt.",
    exampleDe: "Kein Raten nötig: Zu jedem Wort gibt es genau einen Laufweg.",
  },
  {
    id: "nea",
    term: "NEA (Nichtdeterministischer Endlicher Automat)",
    aliases: ["NFA", "nichtdeterministisch"],
    category: "automaten",
    level: "sek2",
    shortDe:
      "Ein endlicher Automat, der von einem Zustand aus bei demselben Zeichen null, einen oder mehrere Folgezustände erreichen kann.",
    exampleDe:
      "Ein Wort wird akzeptiert, wenn mindestens ein möglicher Pfad in einem Endzustand endet.",
  },
  {
    id: "epsilon-uebergang",
    term: "ε-Übergang (Epsilon-Übergang)",
    aliases: ["Epsilon", "Spontanübergang", "ε-NEA"],
    category: "automaten",
    level: "sek2",
    shortDe:
      "Ein Zustandswechsel in einem NEA, der ohne das Lesen eines Eingabezeichens (spontan) stattfinden darf.",
    exampleDe: "q0 —ε→ q1 wechselt sofort von q0 nach q1.",
  },
  {
    id: "potenzmengenkonstruktion",
    term: "Potenzmengenkonstruktion",
    aliases: ["NEA zu DEA", "Teilmengenkonstruktion"],
    category: "automaten",
    level: "sek2",
    shortDe:
      "Verfahren, das jeden NEA in einen gleichwertigen DEA umwandelt, indem Mengen erreichbarer NEA-Zustände zu neuen DEA-Zuständen werden.",
    exampleDe: "Zustandsmenge {q0, q1} wird zu einem einzigen DEA-Zustand.",
  },
  {
    id: "regulaere-grammatik",
    term: "Reguläre Grammatik",
    aliases: ["Typ-3-Grammatik", "Produktionsregel", "Nichtterminal", "Terminal"],
    category: "automaten",
    level: "sek2",
    shortDe:
      "Erzeugt genau die Sprachen, die auch ein endlicher Automat erkennt. Jede Regel hat die Form A → aB, A → a oder A → ε: Ein Nichtterminal steht also immer ganz rechts.",
    exampleDe: "S → aA | ε, A → bS",
  },

  // --- Web & Python (5) ---
  {
    id: "dom",
    term: "DOM (Document Object Model)",
    aliases: ["Baumstruktur", "document", "querySelector", "HTML-Element"],
    category: "web-python",
    level: "diffkurs",
    shortDe:
      "Die Baum-Darstellung einer Webseite im Browser, über die JavaScript Texte, Stile und Elemente lesen und verändern kann.",
    exampleDe: 'document.querySelector("#titel").textContent = "Hallo!";',
  },
  {
    id: "html-css",
    term: "HTML & CSS",
    aliases: ["HTML", "CSS", "Tag", "Selektor", "Layout"],
    category: "web-python",
    level: "diffkurs",
    shortDe:
      "HTML beschreibt die Struktur einer Webseite (Überschriften, Absätze, Knöpfe), CSS gestaltet das Aussehen (Farben, Schrift, Abstände).",
    exampleDe: "<h1>Titel</h1> in HTML und h1 { color: navy; } in CSS.",
  },
  {
    id: "event-listener",
    term: "Event-Listener (Ereignis)",
    aliases: ["addEventListener", "click", "Ereignissteuerung", "Callback"],
    category: "web-python",
    level: "diffkurs",
    shortDe:
      "Reagiert auf Benutzeraktionen wie Mausklicks oder Tastendrücke, indem automatisch eine festgelegte Funktion gestartet wird.",
    exampleDe: 'button.addEventListener("click", () => { ... });',
  },
  {
    id: "python-liste-dict",
    term: "Python-Liste & Dictionary",
    aliases: ["list", "dict", "Schlüssel-Wert", "Index"],
    category: "web-python",
    level: "diffkurs",
    shortDe:
      "Eine Liste speichert geordnete Werte über Nummern (Index ab 0). Ein Dictionary ordnet eindeutigen Schlüsseln jeweils einen Wert zu.",
    exampleDe: 'farben = ["rot", "blau"] · punkte = {"Mia": 12, "Ali": 15}',
  },
  {
    id: "einrueckung-indentation",
    term: "Einrückung (Indentation)",
    aliases: ["Block", "Leerzeichen", "Python-Block"],
    category: "web-python",
    level: "kl6",
    shortDe:
      "In Python zeigen die Leerzeichen am Zeilenanfang an, welche Zeilen zu einer Schleife, Bedingung oder Funktion gehören.",
    exampleDe: "Nach einem Doppelpunkt (:) wird der zugehörige Block um 4 Leerzeichen eingerückt.",
  },
];

const MAX_SEARCH_QUERY_LEN = 200;

/**
 * Pure, linear-time umlaut/case normalizer (zero regex backtracking).
 */
function normalizeGermanSearchText(raw: string): string {
  const lower = raw.toLowerCase();
  let out = "";
  for (let i = 0; i < lower.length; i += 1) {
    const ch = lower[i]!;
    if (ch === "ä") {
      out += "ae";
    } else if (ch === "ö") {
      out += "oe";
    } else if (ch === "ü") {
      out += "ue";
    } else if (ch === "ß") {
      out += "ss";
    } else if (ch === "ε") {
      out += "epsilon";
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Pure, ReDoS-free case- and umlaut-insensitive substring search across `term`, `aliases`, and `shortDe`.
 */
export function searchGlossaryEntries(
  query: string,
  category?: GlossaryCategory | "all",
  entries: readonly GlossaryEntry[] = INFORMATIK_GLOSSARY_DE,
): readonly GlossaryEntry[] {
  const filteredByCategory =
    category !== undefined && category !== "all"
      ? entries.filter((entry) => entry.category === category)
      : entries;

  const trimmed = query.trim().slice(0, MAX_SEARCH_QUERY_LEN);
  if (trimmed.length === 0) {
    return filteredByCategory;
  }

  const rawNeedle = trimmed.toLowerCase();
  const normNeedle = normalizeGermanSearchText(trimmed);

  const matchesField = (value: string): boolean => {
    const rawVal = value.toLowerCase();
    if (rawVal.includes(rawNeedle)) {
      return true;
    }
    return normalizeGermanSearchText(value).includes(normNeedle);
  };

  return filteredByCategory.filter((entry) => {
    if (matchesField(entry.term) || matchesField(entry.shortDe)) {
      return true;
    }
    if (entry.aliases !== undefined) {
      for (const alias of entry.aliases) {
        if (matchesField(alias)) {
          return true;
        }
      }
    }
    return false;
  });
}

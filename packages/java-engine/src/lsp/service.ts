/**
 * Clean-Room Java 21 Language Service (`@oide/java-engine/lsp`).
 *
 * Provides:
 * 1. Speculative Virtual Patching for `.` Member Completion & Lexical Scope Completion
 * 2. Hover (variables, parameters, fields, methods, classes, NRW stdlib)
 * 3. Go-to-Definition (single-file & multi-file workspaces)
 * 4. Signature Help with active parameter tracking
 * 5. Deterministic Quick Fixes (`J005` String `==`, missing semicolon, Levenshtein typos)
 * 6. Inlay Hints (parameter names on multi-arg calls, inferred `var` types)
 *
 * Zero external dependencies, zero DOM types, zero `node:*` imports.
 */

import type {
  CompilationUnitMode,
  Diagnostic,
  FileUri,
  QuickFix,
  TextSpan,
} from "../contracts/index.js";
import {
  allTypesOf,
  analyzeProgram,
  describeType,
  displayThrowableName,
  functionInterfaceHeaders,
  lambdaParameters,
  isNumberClass,
  libraryConstantsOf,
  numberClassNamed,
  isClassItself,
  substituteTypeParams,
  typeToString,
  upperBound,
  withoutCaptures,
  withQualifiedNames,
  WRAPPER_TYPES,
  type ClassSymbol,
  type ClassType,
  type FieldSymbol,
  type JavaType,
  type LocalVarSymbol,
  type MethodSymbol,
  type ParameterSymbol,
  type ResolvedSymbol,
  type SemanticModel,
  type SourceFileInput,
} from "../semantics/index.js";
import {
  detectJavaCompilationMode,
  getStdlibSources,
} from "../stdlib/index.js";
import {
  isIdentifierPart,
  isIdentifierStart,
  lexJava,
  SyntaxKind,
  SyntaxNode,
  SyntaxToken,
  TokenKind,
  type TokenBuffer,
} from "../syntax/index.js";
import type {
  CompletionItem,
  CompletionKind,
  DefinitionKind,
  DefinitionLocation,
  HoverResult,
  InlayHint,
  LspDocumentOptions,
  SignatureHelpResult,
  SignatureInformation,
  SignatureParameter,
} from "./types.js";

const SPECULATIVE_PLACEHOLDER = "__oide_comp__";
/** Words that bring the parts of the library with them that a program otherwise only gets if it uses them. */
const ALL_LIBRARY_PARTS = "\n// forEach sort Comparator";

// ---------------------------------------------------------------------------
// Didactic German Documentation Catalog (NRW Stdlib, Turtle, Core Builtins)
// ---------------------------------------------------------------------------

const SYMBOL_DOCS_DE: Readonly<Record<string, string>> = {
  // NRW Classes
  "Queue": "NRW-Warteschlange (FIFO: First-In, First-Out). Elemente werden hinten angehängt (`enqueue`) und vorn entnommen (`dequeue`).",
  "Queue.isEmpty": "Prüft, ob die Warteschlange leer ist.",
  "Queue.enqueue": "Hängt ein neues Element am hinteren Ende (`tail`) der Warteschlange an.",
  "Queue.dequeue": "Entfernt das vorderste Element (`head`) der Warteschlange.",
  "Queue.front": "Liefert das vorderste Element der Warteschlange ohne es zu entfernen (oder `null`, falls leer).",

  "Stack": "NRW-Stapel (LIFO: Last-In, First-Out). Elemente werden oben aufgelegt (`push`) und oben entnommen (`pop`).",
  "Stack.isEmpty": "Prüft, ob der Stapel leer ist.",
  "Stack.push": "Legt ein neues Element oben auf den Stapel.",
  "Stack.pop": "Entfernt das oberste Element vom Stapel.",
  "Stack.top": "Liefert das oberste Element des Stapels ohne es zu entfernen (oder `null`, falls leer).",

  "List": "NRW-Liste mit aktuellem Zeiger (`current`). Vor dem Zugriff muss `toFirst()` oder `toLast()` aufgerufen werden.",
  "List.isEmpty": "Prüft, ob die Liste keine Elemente enthält.",
  "List.hasAccess": "Prüft, ob es ein aktuelles Element (`current != null`) gibt.",
  "List.next": "Bewegt den `current`-Zeiger zum nächsten Element (oder auf `null` hinter dem Ende).",
  "List.toFirst": "Setzt den `current`-Zeiger auf das erste Element der Liste.",
  "List.toLast": "Setzt den `current`-Zeiger auf das letzte Element der Liste.",
  "List.getContent": "Liefert den Inhalt des aktuellen Elements (oder `null`, wenn `hasAccess() == false`).",
  "List.setContent": "Ersetzt den Inhalt des aktuellen Elements (falls `hasAccess()` wahr ist).",
  "List.insert": "Fügt ein Element vor dem aktuellen Element ein (oder als erstes Element in eine leere Liste).",
  "List.append": "Hängt ein neues Element am Ende der Liste an.",
  "List.concat": "Hängt alle Elemente einer anderen Liste an diese Liste an und leert die andere Liste.",
  "List.remove": "Entfernt das aktuelle Element und setzt `current` auf das nachfolgende Element.",

  "BinaryTree": "NRW-Binärbaum mit Inhalt, linkem und rechtem Teilbaum.",
  "BinaryTree.isEmpty": "Prüft, ob der Binärbaum leer ist.",
  "BinaryTree.setContent": "Setzt den Inhalt der Wurzel.",
  "BinaryTree.getContent": "Liefert den Inhalt der Wurzel (oder `null`, falls leer).",
  "BinaryTree.setLeftTree": "Setzt den linken Teilbaum.",
  "BinaryTree.setRightTree": "Setzt den rechten Teilbaum.",
  "BinaryTree.getLeftTree": "Liefert den linken Teilbaum.",
  "BinaryTree.getRightTree": "Liefert den rechten Teilbaum.",

  "BinarySearchTree": "NRW-Binärer Suchbaum für Elemente, die `ComparableContent` implementieren.",
  "BinarySearchTree.isEmpty": "Prüft, ob der Suchbaum leer ist.",
  "BinarySearchTree.insert": "Fügt ein Element sortiert in den binären Suchbaum ein.",
  "BinarySearchTree.search": "Sucht ein passendes Element im binären Suchbaum (oder liefert `null`).",
  "BinarySearchTree.remove": "Entfernt das passende Element aus dem binären Suchbaum.",
  "BinarySearchTree.getContent": "Liefert den Inhalt der Wurzel.",
  "BinarySearchTree.getLeftTree": "Liefert den linken Teilsuchbaum.",
  "BinarySearchTree.getRightTree": "Liefert den rechten Teilsuchbaum.",

  "ComparableContent": "NRW-Schnittstelle für vergleichbare Inhalte im `BinarySearchTree` (`isGreater`, `isEqual`, `isLess`).",
  "Graph": "NRW-Graph bestehend aus Knoten (`Vertex`) und gewichteten Kanten (`Edge`).",
  "Vertex": "Knoten eines NRW-Graphen mit eindeutiger ID und Markierungsflag.",
  "Edge": "Ungerichtete gewichtete Kante zwischen zwei Knoten (`Vertex`) in einem NRW-Graphen.",

  // Q2 Collections & StringBuilder
  "ArrayList": "Dynamische Liste mit wahlfreiem Indexzugriff (`get`, `set`, `add`, `remove`, `size`).",
  "ArrayList.add": "Fügt ein Element am Ende oder an einem bestimmten Index hinzu.",
  "ArrayList.get": "Liefert das Element am angegebenen Index (0-basiert).",
  "ArrayList.set": "Ersetzt das Element am angegebenen Index und gibt das bisherige Element zurück.",
  "ArrayList.remove": "Entfernt ein Element per Index oder per Wertvergleich (`equals`).",
  "ArrayList.size": "Liefert die aktuelle Anzahl gespeicherter Elemente.",
  "ArrayList.isEmpty": "Prüft, ob die `ArrayList` leer ist.",
  "ArrayList.contains": "Prüft, ob ein gleiches Element in der Liste vorkommt.",
  "ArrayList.indexOf": "Liefert den ersten Index des gesuchten Elements (oder `-1`).",
  "ArrayList.clear": "Entfernt alle Elemente aus der Liste.",
  "ArrayList.toString": "Formatiert die Liste als `[a, b, c]`.",

  "ArrayList.forEach": "Führt die angegebene Funktion mit jedem Element aus, zum Beispiel `liste.forEach(x -> System.out.println(x));`.",
  "ArrayList.removeIf": "Entfernt alle Elemente, für die die Bedingung `true` ergibt. Liefert `true`, wenn etwas entfernt wurde.",
  "ArrayList.replaceAll": "Ersetzt jedes Element durch das Ergebnis der angegebenen Funktion.",
  "ArrayList.sort":
    "Sortiert die Liste. Der `Comparator` sagt, welches von zwei Elementen zuerst kommt, zum Beispiel `liste.sort(Comparator.naturalOrder());`.",
  "ArrayList.iterator": "Liefert einen `Iterator`, der die Elemente der Reihe nach durchgeht.",

  "HashMap": "Schlüssel-Wert-Zuordnung (`put`, `get`, `containsKey`, `remove`) mit durchschnittlich O(1)-Zugriff.",
  "HashMap.put": "Speichert ein Schlüssel-Wert-Paar und gibt den ggf. bisherigen Wert zurück.",
  "HashMap.get": "Liefert den Wert zum angegebenen Schlüssel (oder `null`).",
  "HashMap.getOrDefault": "Liefert den Wert zum Schlüssel oder `defaultValue`, falls der Schlüssel fehlt.",
  "HashMap.containsKey": "Prüft, ob der angegebene Schlüssel in der Map enthalten ist.",
  "HashMap.remove": "Entfernt den Eintrag zum Schlüssel und gibt dessen bisherigen Wert zurück.",
  "HashMap.size": "Liefert die Anzahl der gespeicherten Einträge.",
  "HashMap.isEmpty": "Prüft, ob die `HashMap` leer ist.",
  "HashMap.clear": "Entfernt alle Einträge aus der Map.",
  "HashMap.keys": "Liefert alle Schlüssel als `ArrayList<K>` zur Iteration.",
  "HashMap.keySet": "Zeigt alle Schlüssel, zum Beispiel für `for (String key : map.keySet())`.",
  "HashMap.values": "Zeigt alle Werte, zum Beispiel für `for (Integer value : map.values())`.",
  "HashMap.entrySet": "Zeigt alle Einträge. Jeder hat `getKey()` und `getValue()`.",
  "HashMap.forEach": "Führt die angegebene Funktion mit jedem Schlüssel und seinem Wert aus.",
  "HashMap.replaceAll": "Ersetzt jeden Wert durch das Ergebnis der angegebenen Funktion.",
  "HashMap.compute": "Berechnet den neuen Wert aus Schlüssel und bisherigem Wert (`null`, falls der Schlüssel fehlt).",
  "HashMap.computeIfAbsent": "Berechnet und speichert den Wert, falls der Schlüssel noch fehlt. Liefert den Wert zum Schlüssel.",
  "HashMap.computeIfPresent": "Berechnet den Wert neu, falls der Schlüssel vorhanden ist.",
  "HashMap.merge": "Speichert den Wert oder verbindet ihn mit dem vorhandenen, zum Beispiel `map.merge(wort, 1, Integer::sum);` zum Zählen.",
  "Entry.getKey": "Liefert den Schlüssel des Eintrags.",
  "Entry.getValue": "Liefert den Wert des Eintrags.",
  "Entry.setValue": "Ersetzt den Wert des Eintrags und gibt den bisherigen zurück.",

  "Iterable": "Klassen mit diesem Interface lassen sich mit `for (... : ...)` durchlaufen.",
  "Iterable.iterator": "Liefert einen neuen `Iterator`, der vorne beginnt.",
  "Iterable.forEach": "Führt die angegebene Funktion mit jedem Element aus.",
  "Collection.removeIf": "Entfernt alle Elemente, für die die Bedingung `true` ergibt.",
  "Iterator": "Geht Elemente der Reihe nach durch (`hasNext`, `next`).",
  "Iterator.hasNext": "Prüft, ob noch ein Element kommt.",
  "Iterator.next": "Liefert das nächste Element.",
  "Iterator.remove": "Entfernt das Element, das `next()` zuletzt geliefert hat.",
  "Comparable": "Objekte von Klassen mit diesem Interface haben eine Reihenfolge (`compareTo`).",
  "Comparable.compareTo":
    "Vergleicht zwei Werte: negativ, wenn dieser zuerst kommt, `0` bei Gleichheit, sonst positiv.",

  "Runnable": "Eine Funktion ohne Parameter und ohne Ergebnis: `() -> tuEtwas()`.",
  "Runnable.run": "Führt die Funktion aus.",
  "Supplier": "Eine Funktion ohne Parameter, die einen Wert liefert: `() -> 42`.",
  "Supplier.get": "Führt die Funktion aus und liefert ihr Ergebnis.",
  "Consumer": "Eine Funktion, die einen Wert verarbeitet und nichts liefert: `x -> System.out.println(x)`.",
  "Consumer.accept": "Führt die Funktion mit diesem Wert aus.",
  "Consumer.andThen": "Liefert eine Funktion, die erst diese und dann `after` ausführt.",
  "BiConsumer": "Eine Funktion, die zwei Werte verarbeitet und nichts liefert: `(a, b) -> tuEtwas(a, b)`.",
  "BiConsumer.accept": "Führt die Funktion mit diesen Werten aus.",
  "Predicate": "Eine Bedingung für einen Wert: `x -> x > 3`.",
  "Predicate.test": "Prüft, ob die Bedingung für diesen Wert gilt.",
  "Predicate.negate": "Liefert die umgekehrte Bedingung.",
  "Predicate.and": "Liefert die Bedingung, dass beide gelten.",
  "Predicate.or": "Liefert die Bedingung, dass mindestens eine von beiden gilt.",
  "BiPredicate": "Eine Bedingung für zwei Werte: `(a, b) -> a > b`.",
  "Function": "Eine Funktion mit einem Parameter vom Typ `T` und einem Ergebnis vom Typ `R`: `x -> x * 2`.",
  "Function.apply": "Führt die Funktion mit diesem Wert aus und liefert ihr Ergebnis.",
  "Function.andThen": "Liefert eine Funktion, die erst diese und mit deren Ergebnis dann `after` ausführt.",
  "Function.compose": "Liefert eine Funktion, die erst `before` und mit deren Ergebnis dann diese ausführt.",
  "Function.identity": "Liefert die Funktion `x -> x`.",
  "BiFunction": "Eine Funktion mit zwei Parametern und einem Ergebnis: `(a, b) -> a + b`.",
  "BiFunction.apply": "Führt die Funktion mit diesen Werten aus und liefert ihr Ergebnis.",
  "UnaryOperator": "Eine `Function`, deren Parameter und Ergebnis denselben Typ haben.",
  "BinaryOperator": "Eine `BiFunction`, deren Parameter und Ergebnis denselben Typ haben.",
  "Comparator": "Legt eine Reihenfolge fest: `(a, b) -> a - b` ergibt eine negative Zahl, wenn `a` zuerst kommt, und `0` bei Gleichheit.",
  "Comparator.compare": "Vergleicht zwei Werte: negativ, wenn `o1` zuerst kommt, `0` bei Gleichheit, sonst positiv.",
  "Comparator.comparing": "Vergleicht nach einer Eigenschaft, zum Beispiel `Comparator.comparing(Person::getName)`.",
  "Comparator.comparingInt": "Vergleicht nach einer ganzen Zahl, zum Beispiel `Comparator.comparingInt(Person::getAlter)`.",
  "Comparator.comparingLong": "Vergleicht nach einer langen ganzen Zahl.",
  "Comparator.comparingDouble": "Vergleicht nach einer Kommazahl.",
  "Comparator.thenComparing": "Vergleicht bei Gleichheit nach einer weiteren Eigenschaft.",
  "Comparator.reversed": "Liefert die umgekehrte Reihenfolge.",
  "Comparator.naturalOrder": "Die übliche Reihenfolge: Zahlen aufsteigend, Texte nach dem Alphabet (Großbuchstaben vor Kleinbuchstaben).",
  "Comparator.reverseOrder": "Die umgekehrte übliche Reihenfolge.",
  "Comparator.nullsFirst": "Wie `comparator`, aber `null` kommt zuerst.",
  "Comparator.nullsLast": "Wie `comparator`, aber `null` kommt zuletzt.",

  "Byte": "Eine ganze Zahl von -128 bis 127 als Objekt.",
  "Short": "Eine ganze Zahl von -32768 bis 32767 als Objekt.",
  "Integer": "Eine ganze Zahl als Objekt, zum Beispiel für `ArrayList<Integer>`.",
  "Long": "Eine lange ganze Zahl als Objekt, zum Beispiel für `ArrayList<Long>`.",
  "Double": "Eine Kommazahl als Objekt, zum Beispiel für `ArrayList<Double>`.",
  "Boolean": "Ein Wahrheitswert als Objekt, zum Beispiel für `ArrayList<Boolean>`.",
  "Number": "Gemeinsame Oberklasse der Zahlen als Objekte, zum Beispiel `Integer` und `Double`.",
  "Byte.parseByte": "Macht aus einem Text eine ganze Zahl von -128 bis 127.",
  "Short.parseShort": "Macht aus einem Text eine ganze Zahl von -32768 bis 32767.",
  "Integer.parseInt": "Macht aus einem Text wie `\"42\"` eine ganze Zahl.",
  "Long.parseLong": "Macht aus einem Text eine lange ganze Zahl.",
  "Double.parseDouble": "Macht aus einem Text wie `\"1.5\"` eine Kommazahl.",
  "Boolean.parseBoolean": "Liefert `true`, wenn der Text `true` lautet (Groß- und Kleinschreibung egal), sonst `false`.",
  "Wrapper.valueOf": "Liefert den Wert als Objekt.",
  "Wrapper.sum": "Addiert zwei Zahlen.",
  "Wrapper.compare": "Vergleicht zwei Werte: negativ, wenn der erste kleiner ist, `0` bei Gleichheit, sonst positiv.",
  "Number.intValue": "Liefert den Wert als `int`. Nachkommastellen fallen weg.",
  "Number.byteValue": "Liefert den Wert als `byte`. Von großen Zahlen bleiben nur die letzten 8 Bit.",
  "Number.shortValue": "Liefert den Wert als `short`. Von großen Zahlen bleiben nur die letzten 16 Bit.",
  "Number.longValue": "Liefert den Wert als `long`. Nachkommastellen fallen weg.",
  "Number.doubleValue": "Liefert den Wert als `double`.",

  "StringBuilder": "Veränderbarer Zeichenpuffer zum effizienten Zusammensetzen von Strings (`append`, `insert`, `delete`, `reverse`).",
  "StringBuilder.append": "Hängt einen Wert an den Puffer an und gibt `this` zurück.",
  "StringBuilder.length": "Liefert die aktuelle Zeichenanzahl im Puffer.",
  "StringBuilder.charAt": "Liefert das Zeichen am angegebenen Index.",
  "StringBuilder.reverse": "Kehrt die Reihenfolge aller Zeichen im Puffer um.",
  "StringBuilder.delete": "Löscht die Zeichen im Bereich `[start, end)`.",
  "StringBuilder.insert": "Fügt eine Zeichenkette an der Position `offset` ein.",
  "StringBuilder.toString": "Erzeugt einen unveränderlichen `String` aus dem Pufferinhalt.",

  // NRW Q2 Database
  "DatabaseConnector": "NRW-Datenbankverbindung zum Ausführen von SQL-Anweisungen (`executeStatement`, `getCurrentQueryResult`, `getErrorMessage`, `close`).",
  "DatabaseConnector.executeStatement": "Führt eine SQL-Anweisung auf der Datenbank aus.",
  "DatabaseConnector.getCurrentQueryResult": "Liefert das Ergebnis der letzten `SELECT`-Abfrage als `QueryResult` (oder `null`).",
  "DatabaseConnector.getErrorMessage": "Liefert die letzte Fehlermeldung der Datenbank (oder `null`).",
  "DatabaseConnector.close": "Schließt die Datenbankverbindung.",
  "QueryResult": "Ergebnistabelle einer SQL-Abfrage (`getData`, `getColumnNames`, `getColumnTypes`, `getRowCount`, `getColumnCount`).",
  "QueryResult.getData": "Liefert alle Ergebniszeilen als zweidimensionales `String[][]`-Array.",
  "QueryResult.getColumnNames": "Liefert die Spaltennamen der Ergebnistabelle.",
  "QueryResult.getColumnTypes": "Liefert die Spaltentypen der Ergebnistabelle.",
  "QueryResult.getRowCount": "Liefert die Anzahl der Ergebniszeilen.",
  "QueryResult.getColumnCount": "Liefert die Anzahl der Spalten.",

  // NRW Q2 Network
  "Server": "Abstrakte NRW-Serverklasse für Client-Server-Protokolle (`processNewConnection`, `processMessage`, `processClosingConnection`, `send`, `sendToAll`).",
  "Server.isOpen": "Prüft, ob der Server noch geöffnet ist.",
  "Server.send": "Sendet eine Nachricht gezielt an einen verbundenen Client (`pClientIP`, `pClientPort`).",
  "Server.sendToAll": "Sendet eine Nachricht an alle aktuell verbundenen Clients.",
  "Server.closeConnection": "Trennt die Verbindung zu einem bestimmten Client.",
  "Server.close": "Schließt den Server und trennt alle Clients.",
  "Client": "Abstrakte NRW-Clientklasse für Client-Server-Protokolle (`send`, `close`, `isConnected`, `processMessage`).",
  "Client.isConnected": "Prüft, ob der Client aktuell mit einem Server verbunden ist.",
  "Client.send": "Sendet eine Textnachricht an den verbundenen Server.",
  "Client.close": "Beendet die Verbindung zum Server.",

  // Turtle
  "Turtle": "Grafik-Schildkröte für die `@oide/stage`-Bühne.",
  "Turtle.forward": "Bewegt die Turtle um `dist` Pixel vorwärts.",
  "Turtle.backward": "Bewegt die Turtle um `dist` Pixel rückwärts.",
  "Turtle.left": "Dreht die Turtle um `deg` Grad nach links.",
  "Turtle.right": "Dreht die Turtle um `deg` Grad nach rechts.",
  "Turtle.penUp": "Hebt den Stift an (Bewegungen zeichnen keine Linie).",
  "Turtle.penDown": "Senkt den Stift ab (Bewegungen zeichnen wieder).",
  "Turtle.setColor": "Setzt die Stiftfarbe (z. B. `\"#0072B2\"`).",
  "Turtle.setWidth": "Setzt die Linienbreite in Pixeln.",
  "Turtle.circle": "Zeichnet einen Kreis mit dem angegebenen Radius.",
  "Turtle.dot": "Zeichnet einen ausgefüllten Punkt mit dem angegebenen Radius.",
  "Turtle.home": "Bewegt die Turtle zurück zum Ursprung `(0, 0)` mit Blickrichtung 0°.",

  // GridWorld & GridRobot
  "GridWorld": "Rasterwelt für die `@oide/stage`-Bühne (`robot()`, `setTile`, `setLabel`).",
  "GridWorld.robot": "Liefert den steuerbaren Roboter (`GridRobot`) der aktuellen Rasterwelt.",
  "GridWorld.setTile": "Setzt den Kacheltyp (`floor`, `wall`, `goal`, `water`, `visited`, `path`) an Position `(x, y)`.",
  "GridWorld.setLabel": "Setzt eine kurze Textbeschriftung auf der Kachel `(x, y)`.",
  "GridRobot": "Steuerbarer Roboter in der `GridWorld`-Rasterwelt.",
  "GridRobot.move": "Bewegt den Roboter ein Feld in Blickrichtung vorwärts.",
  "GridRobot.turnLeft": "Dreht den Roboter um 90° nach links.",
  "GridRobot.turnRight": "Dreht den Roboter um 90° nach rechts.",
  "GridRobot.pickUp": "Hebt einen Gegenstand auf dem aktuellen Feld auf.",
  "GridRobot.putDown": "Legt einen Gegenstand auf dem aktuellen Feld ab.",
  "GridRobot.setMarker": "Setzt eine Markierung auf dem aktuellen Feld.",
  "GridRobot.clearMarker": "Entfernt die Markierung auf dem aktuellen Feld.",
  "GridRobot.isFrontClear": "Prüft, ob das Feld direkt vor dem Roboter begehbar ist.",
  "GridRobot.isLeftClear": "Prüft, ob das Feld links neben dem Roboter begehbar ist.",
  "GridRobot.isRightClear": "Prüft, ob das Feld rechts neben dem Roboter begehbar ist.",
  "GridRobot.isOnItem": "Prüft, ob auf dem aktuellen Feld ein Gegenstand liegt.",
  "GridRobot.isOnGoal": "Prüft, ob der Roboter auf dem Zielfeld steht.",
  "GridRobot.getX": "Liefert die aktuelle x-Spalte des Roboters (0-basiert).",
  "GridRobot.getY": "Liefert die aktuelle y-Zeile des Roboters (0-basiert).",
  "GridRobot.getHeading": "Liefert die aktuelle Blickrichtung des Roboters (0=Nord, 1=Ost, 2=Süd, 3=West).",

  // PixelCanvas
  "PixelCanvas": "RGB-Pixel-Leinwand (`1..1024 × 1..1024`) für Bildverarbeitung auf `@oide/stage`.",
  "PixelCanvas.getWidth": "Liefert die Breite der Pixel-Leinwand in Pixeln.",
  "PixelCanvas.getHeight": "Liefert die Höhe der Pixel-Leinwand in Pixeln.",
  "PixelCanvas.getRed": "Liefert den Rot-Anteil (`0..255`) des Pixels `(x, y)`.",
  "PixelCanvas.getGreen": "Liefert den Grün-Anteil (`0..255`) des Pixels `(x, y)`.",
  "PixelCanvas.getBlue": "Liefert den Blau-Anteil (`0..255`) des Pixels `(x, y)`.",
  "PixelCanvas.setPixel": "Setzt die RGB-Farbe `(r, g, b)` des Pixels `(x, y)`.",
  "PixelCanvas.fill": "Füllt die gesamte Leinwand einfarbig mit `(r, g, b)`.",
  "PixelCanvas.fillRect": "Füllt ein Rechteck `(x, y, w, h)` mit der Farbe `(r, g, b)`.",
  "PixelCanvas.drawLine": "Zeichnet eine Linie von `(x0, y0)` nach `(x1, y1)` in der Farbe `(r, g, b)`.",
  "PixelCanvas.flush": "Überträgt alle geänderten Pixel auf die `@oide/stage`-Bühne.",

  // Plot
  "Plot": "Daten- und Funktionsplotter mit Okabe-Ito-Farben für `@oide/stage`.",
  "Plot.line": "Fügt dem Diagramm eine Linienreihe aus `xs`- und `ys`-Werten hinzu.",
  "Plot.scatter": "Fügt dem Diagramm ein Punktdiagramm (Scatter) hinzu.",
  "Plot.bar": "Fügt dem Diagramm ein Balkendiagramm hinzu.",
  "Plot.show": "Rendert das Diagramm mit allen Reihen auf der `@oide/stage`-Bühne.",

  // Builtins
  "String.length": "Liefert die Anzahl der Zeichen in der Zeichenkette.",
  "String.charAt": "Liefert das Zeichen am angegebenen Index (0-basiert).",
  "String.substring": "Liefert eine Teilzeichenkette ab `beginIndex` (optional bis `endIndex`).",
  "String.equals": "Vergleicht den Textinhalt zweier Strings zeichenweise (statt `==`!).",
  "String.indexOf": "Sucht das erste Vorkommen eines Zeichens oder Teilstrings (oder `-1`).",
  "String.toUpperCase": "Gibt den String in Großbuchstaben zurück.",
  "String.toLowerCase": "Gibt den String in Kleinbuchstaben zurück.",
  "String.trim": "Entfernt führende und abschließende Leerzeichen.",
  "String.contains": "Prüft, ob die angegebene Teilzeichenkette enthalten ist.",
  "String.startsWith": "Prüft, ob der String mit dem angegebenen Präfix beginnt.",
  "String.endsWith": "Prüft, ob der String mit dem angegebenen Suffix endet.",
  "String.isEmpty": "Prüft, ob der String die Länge 0 hat.",
  "String.compareTo": "Vergleicht zwei Strings lexikografisch (< 0, 0, > 0).",
  "String.replace": "Ersetzt alle Vorkommen einer Teilzeichenkette durch eine andere.",
  "String.concat": "Hängt einen weiteren String an.",
  "String.lastIndexOf": "Sucht das letzte Vorkommen eines Zeichens oder Teilstrings (oder `-1`).",
  "String.equalsIgnoreCase": "Vergleicht den Textinhalt und ignoriert dabei Groß- und Kleinschreibung.",
  "String.compareToIgnoreCase": "Vergleicht zwei Strings alphabetisch ohne Rücksicht auf Groß- und Kleinschreibung (< 0, 0, > 0).",
  "String.repeat": "Wiederholt den String `count`-mal hintereinander.",
  "String.isBlank": "Prüft, ob der String leer ist oder nur aus Leerraum besteht.",
  "String.toCharArray": "Liefert die einzelnen Zeichen als `char[]`.",
  "String.split": "Zerlegt den String an jeder Stelle, die zum Suchmuster `regex` passt. Zeichen wie `.`, `|`, `*` und `+` haben darin eine besondere Bedeutung; für das Zeichen selbst schreibst du z. B. `\"\\\\.\"`. `limit` begrenzt die Anzahl der Teile.",
  "String.join": "Verbindet mehrere Strings zu einem, mit `delimiter` dazwischen.",
  "String.valueOf": "Wandelt einen Wert in einen String um.",
  "String.format": "Setzt Werte in einen Text ein: `%d` ganze Zahl, `%.2f` Kommazahl mit 2 Nachkommastellen, `%s` Text, `%c` Zeichen, `%b` Wahrheitswert, `%n` neue Zeile, `%%` Prozentzeichen. `%8d` füllt auf 8 Zeichen auf, `%-8s` richtet links aus.",
  "System.out.printf": "Gibt einen Text mit eingesetzten Werten aus, z. B. `System.out.printf(\"%.2f Euro%n\", preis)`. Die Platzhalter sind dieselben wie bei `String.format`.",
  Character: "Ein Zeichen als Objekt, zum Beispiel für `ArrayList<Character>`, und Hilfsmethoden für einzelne Zeichen (`char`).",
  "Character.isDigit": "Prüft, ob das Zeichen eine Ziffer ist.",
  "Character.isLetter": "Prüft, ob das Zeichen ein Buchstabe ist.",
  "Character.isLetterOrDigit": "Prüft, ob das Zeichen ein Buchstabe oder eine Ziffer ist.",
  "Character.isUpperCase": "Prüft, ob das Zeichen ein Großbuchstabe ist.",
  "Character.isLowerCase": "Prüft, ob das Zeichen ein Kleinbuchstabe ist.",
  "Character.isWhitespace": "Prüft, ob das Zeichen Leerraum ist (Leerzeichen, Tabulator, Zeilenumbruch).",
  "Character.toUpperCase": "Liefert den passenden Großbuchstaben, andere Zeichen unverändert.",
  "Character.toLowerCase": "Liefert den passenden Kleinbuchstaben, andere Zeichen unverändert.",
  "Character.getNumericValue": "Liefert den Zahlenwert einer Ziffer (`'7'` wird 7), für a bis z die Werte 10 bis 35, sonst -1.",
  "Character.toString": "Wandelt das Zeichen in einen String um. Geht auch mit der Nummer eines Zeichens.",
  "System.out.println": "Gibt einen Wert auf der Konsole aus und beginnt eine neue Zeile.",
  "System.out.print": "Gibt einen Wert auf der Konsole ohne Zeilenumbruch aus.",
  "IO.println": "Kompakte Konsolenausgabe mit Zeilenumbruch (JEP 512 / EF-Starter).",
  "IO.print": "Kompakte Konsolenausgabe ohne Zeilenumbruch (JEP 512 / EF-Starter).",
  "Math.abs": "Liefert den Betrag einer Zahl.",
  "Math.min": "Liefert den kleineren von zwei Werten.",
  "Math.max": "Liefert den größeren von zwei Werten.",
  "Math.sqrt": "Berechnet die Quadratwurzel.",
  "Math.pow": "Berechnet die Potenz `base` hoch `exponent`.",
  "Math.round": "Rundet eine Gleitkommazahl auf die nächste ganze Zahl.",
  "Math.random": "Liefert eine Zufallszahl von 0.0 bis unter 1.0. Bei jedem Programmstart kommt dieselbe Folge von Zahlen, damit sich Läufe wiederholen lassen.",
};

interface BuiltinMemberSpec {
  readonly name: string;
  readonly kind: CompletionKind;
  readonly returnType: string;
  readonly params: readonly { readonly name: string; readonly type: string }[];
  readonly docKey?: string;
}

const STRING_MEMBERS: readonly BuiltinMemberSpec[] = [
  { name: "length", kind: "method", returnType: "int", params: [], docKey: "String.length" },
  { name: "charAt", kind: "method", returnType: "char", params: [{ name: "index", type: "int" }], docKey: "String.charAt" },
  { name: "substring", kind: "method", returnType: "String", params: [{ name: "beginIndex", type: "int" }], docKey: "String.substring" },
  { name: "substring", kind: "method", returnType: "String", params: [{ name: "beginIndex", type: "int" }, { name: "endIndex", type: "int" }], docKey: "String.substring" },
  { name: "equals", kind: "method", returnType: "boolean", params: [{ name: "other", type: "Object" }], docKey: "String.equals" },
  { name: "indexOf", kind: "method", returnType: "int", params: [{ name: "str", type: "String" }], docKey: "String.indexOf" },
  { name: "indexOf", kind: "method", returnType: "int", params: [{ name: "str", type: "String" }, { name: "fromIndex", type: "int" }], docKey: "String.indexOf" },
  { name: "indexOf", kind: "method", returnType: "int", params: [{ name: "ch", type: "char" }], docKey: "String.indexOf" },
  { name: "indexOf", kind: "method", returnType: "int", params: [{ name: "ch", type: "char" }, { name: "fromIndex", type: "int" }], docKey: "String.indexOf" },
  { name: "lastIndexOf", kind: "method", returnType: "int", params: [{ name: "str", type: "String" }], docKey: "String.lastIndexOf" },
  { name: "lastIndexOf", kind: "method", returnType: "int", params: [{ name: "str", type: "String" }, { name: "fromIndex", type: "int" }], docKey: "String.lastIndexOf" },
  { name: "lastIndexOf", kind: "method", returnType: "int", params: [{ name: "ch", type: "char" }], docKey: "String.lastIndexOf" },
  { name: "lastIndexOf", kind: "method", returnType: "int", params: [{ name: "ch", type: "char" }, { name: "fromIndex", type: "int" }], docKey: "String.lastIndexOf" },
  { name: "toUpperCase", kind: "method", returnType: "String", params: [], docKey: "String.toUpperCase" },
  { name: "toLowerCase", kind: "method", returnType: "String", params: [], docKey: "String.toLowerCase" },
  { name: "trim", kind: "method", returnType: "String", params: [], docKey: "String.trim" },
  { name: "contains", kind: "method", returnType: "boolean", params: [{ name: "str", type: "String" }], docKey: "String.contains" },
  { name: "startsWith", kind: "method", returnType: "boolean", params: [{ name: "prefix", type: "String" }], docKey: "String.startsWith" },
  { name: "endsWith", kind: "method", returnType: "boolean", params: [{ name: "suffix", type: "String" }], docKey: "String.endsWith" },
  { name: "isEmpty", kind: "method", returnType: "boolean", params: [], docKey: "String.isEmpty" },
  { name: "compareTo", kind: "method", returnType: "int", params: [{ name: "other", type: "String" }], docKey: "String.compareTo" },
  { name: "replace", kind: "method", returnType: "String", params: [{ name: "target", type: "String" }, { name: "replacement", type: "String" }], docKey: "String.replace" },
  { name: "replace", kind: "method", returnType: "String", params: [{ name: "oldChar", type: "char" }, { name: "newChar", type: "char" }], docKey: "String.replace" },
  { name: "concat", kind: "method", returnType: "String", params: [{ name: "str", type: "String" }], docKey: "String.concat" },
  { name: "equalsIgnoreCase", kind: "method", returnType: "boolean", params: [{ name: "other", type: "String" }], docKey: "String.equalsIgnoreCase" },
  { name: "compareToIgnoreCase", kind: "method", returnType: "int", params: [{ name: "other", type: "String" }], docKey: "String.compareToIgnoreCase" },
  { name: "split", kind: "method", returnType: "String[]", params: [{ name: "regex", type: "String" }], docKey: "String.split" },
  { name: "split", kind: "method", returnType: "String[]", params: [{ name: "regex", type: "String" }, { name: "limit", type: "int" }], docKey: "String.split" },
  { name: "toCharArray", kind: "method", returnType: "char[]", params: [], docKey: "String.toCharArray" },
  { name: "repeat", kind: "method", returnType: "String", params: [{ name: "count", type: "int" }], docKey: "String.repeat" },
  { name: "isBlank", kind: "method", returnType: "boolean", params: [], docKey: "String.isBlank" },
  { name: "toString", kind: "method", returnType: "String", params: [] },
  { name: "hashCode", kind: "method", returnType: "int", params: [] },
];

const STATIC_STRING_MEMBERS: readonly BuiltinMemberSpec[] = [
  { name: "valueOf", kind: "method", returnType: "String", params: [{ name: "obj", type: "Object" }], docKey: "String.valueOf" },
  { name: "format", kind: "method", returnType: "String", params: [{ name: "format", type: "String" }, { name: "args", type: "Object..." }], docKey: "String.format" },
  { name: "join", kind: "method", returnType: "String", params: [{ name: "delimiter", type: "String" }, { name: "elements", type: "String..." }], docKey: "String.join" },
  { name: "join", kind: "method", returnType: "String", params: [{ name: "delimiter", type: "String" }, { name: "elements", type: "ArrayList<String>" }], docKey: "String.join" },
];

const CHARACTER_MEMBERS: readonly BuiltinMemberSpec[] = (
  [
    ["isDigit", "boolean"],
    ["isLetter", "boolean"],
    ["isLetterOrDigit", "boolean"],
    ["isUpperCase", "boolean"],
    ["isLowerCase", "boolean"],
    ["isWhitespace", "boolean"],
    ["toUpperCase", "char"],
    ["toLowerCase", "char"],
    ["getNumericValue", "int"],
    ["toString", "String"],
  ] as const
).map(([name, returnType]) => ({
  name,
  kind: "method",
  returnType,
  params: [{ name: "ch", type: "char" }],
  docKey: `Character.${name}`,
}));

const SYSTEM_OUT_MEMBERS: readonly BuiltinMemberSpec[] = [
  { name: "println", kind: "method", returnType: "void", params: [{ name: "x", type: "Object" }], docKey: "System.out.println" },
  { name: "println", kind: "method", returnType: "void", params: [], docKey: "System.out.println" },
  { name: "print", kind: "method", returnType: "void", params: [{ name: "x", type: "Object" }], docKey: "System.out.print" },
  { name: "printf", kind: "method", returnType: "void", params: [{ name: "format", type: "String" }, { name: "args", type: "Object..." }], docKey: "System.out.printf" },
  { name: "format", kind: "method", returnType: "void", params: [{ name: "format", type: "String" }, { name: "args", type: "Object..." }], docKey: "System.out.printf" },
];

const SYSTEM_MEMBERS: readonly BuiltinMemberSpec[] = [
  { name: "out", kind: "field", returnType: "PrintStream", params: [] },
  { name: "in", kind: "field", returnType: "InputStream", params: [] },
];

const IO_MEMBERS: readonly BuiltinMemberSpec[] = [
  { name: "println", kind: "method", returnType: "void", params: [{ name: "x", type: "Object" }], docKey: "IO.println" },
  { name: "println", kind: "method", returnType: "void", params: [], docKey: "IO.println" },
  { name: "print", kind: "method", returnType: "void", params: [{ name: "x", type: "Object" }], docKey: "IO.print" },
];

const MATH_MEMBERS: readonly BuiltinMemberSpec[] = [
  { name: "abs", kind: "method", returnType: "double", params: [{ name: "a", type: "double" }], docKey: "Math.abs" },
  { name: "min", kind: "method", returnType: "double", params: [{ name: "a", type: "double" }, { name: "b", type: "double" }], docKey: "Math.min" },
  { name: "max", kind: "method", returnType: "double", params: [{ name: "a", type: "double" }, { name: "b", type: "double" }], docKey: "Math.max" },
  { name: "sqrt", kind: "method", returnType: "double", params: [{ name: "a", type: "double" }], docKey: "Math.sqrt" },
  { name: "pow", kind: "method", returnType: "double", params: [{ name: "base", type: "double" }, { name: "exponent", type: "double" }], docKey: "Math.pow" },
  { name: "floor", kind: "method", returnType: "double", params: [{ name: "a", type: "double" }] },
  { name: "ceil", kind: "method", returnType: "double", params: [{ name: "a", type: "double" }] },
  { name: "round", kind: "method", returnType: "long", params: [{ name: "a", type: "double" }], docKey: "Math.round" },
  { name: "sin", kind: "method", returnType: "double", params: [{ name: "a", type: "double" }] },
  { name: "cos", kind: "method", returnType: "double", params: [{ name: "a", type: "double" }] },
  { name: "random", kind: "method", returnType: "double", params: [], docKey: "Math.random" },
  ...constantMembers("Math"),
];

/** Constants like `Integer.MAX_VALUE`. */
function constantMembers(className: string): readonly BuiltinMemberSpec[] {
  return libraryConstantsOf(className).map(([name, { type }]) => ({
    name, kind: "field", returnType: describeType(type), params: [],
  }));
}

function method(name: string, returnType: string, params: BuiltinMemberSpec["params"], docKey?: string): BuiltinMemberSpec {
  return { name, kind: "method", returnType, params, ...(docKey !== undefined ? { docKey } : {}) };
}

/** `valueOf`, `compare` and the constants, which all wrapper classes have, and what turns a text into a value. */
function wrapperClassMembers(wrapper: string, simple: string, parse: string | null): readonly BuiltinMemberSpec[] {
  const value = { name: simple.charAt(0), type: simple };
  const text = { name: "s", type: "String" };
  return [
    ...(parse === null
      ? []
      : [method(parse, simple, [text], `${wrapper}.${parse}`), method("valueOf", wrapper, [text], "Wrapper.valueOf")]),
    method("valueOf", wrapper, [value], "Wrapper.valueOf"),
    method("compare", "int", [{ name: "x", type: simple }, { name: "y", type: simple }], "Wrapper.compare"),
    ...constantMembers(wrapper),
  ];
}

/** `Integer.min(a, b)` and the like. */
function numberClassMembers(simple: string): readonly BuiltinMemberSpec[] {
  const values = [{ name: "a", type: simple }, { name: "b", type: simple }];
  return [
    method("min", simple, values, "Math.min"),
    method("max", simple, values, "Math.max"),
    method("sum", simple, values, "Wrapper.sum"),
    toStringMember(simple),
  ];
}

function toStringMember(simple: string): BuiltinMemberSpec {
  return method("toString", "String", [{ name: simple.charAt(0), type: simple }]);
}

const DOUBLE_MEMBERS: readonly BuiltinMemberSpec[] = [
  ...wrapperClassMembers("Double", "double", "parseDouble"),
  ...numberClassMembers("double"),
  method("isNaN", "boolean", [{ name: "v", type: "double" }]),
  method("isInfinite", "boolean", [{ name: "v", type: "double" }]),
];

const BOOLEAN_MEMBERS: readonly BuiltinMemberSpec[] = [
  ...wrapperClassMembers("Boolean", "boolean", "parseBoolean"),
  toStringMember("boolean"),
];

const OBJECT_MEMBERS: readonly BuiltinMemberSpec[] = [
  { name: "equals", kind: "method", returnType: "boolean", params: [{ name: "other", type: "Object" }] },
  { name: "toString", kind: "method", returnType: "String", params: [] },
  { name: "hashCode", kind: "method", returnType: "int", params: [] },
];

const NUMBER_OBJECT_MEMBERS: readonly BuiltinMemberSpec[] = [
  method("intValue", "int", [], "Number.intValue"),
  method("longValue", "long", [], "Number.longValue"),
  method("doubleValue", "double", [], "Number.doubleValue"),
  method("byteValue", "byte", [], "Number.byteValue"),
  method("shortValue", "short", [], "Number.shortValue"),
];

const compareTo = (type: string): BuiltinMemberSpec =>
  method("compareTo", "int", [{ name: "other", type }], "Comparable.compareTo");

/** Members of objects like `Integer` or `Double`; every object has `equals` etc. as well. */
const WRAPPER_OBJECT_MEMBERS: ReadonlyMap<string, readonly BuiltinMemberSpec[]> = new Map([
  ["Number", NUMBER_OBJECT_MEMBERS],
  ["Byte", [...NUMBER_OBJECT_MEMBERS, compareTo("Byte")]],
  ["Short", [...NUMBER_OBJECT_MEMBERS, compareTo("Short")]],
  ["Integer", [...NUMBER_OBJECT_MEMBERS, compareTo("Integer")]],
  ["Long", [...NUMBER_OBJECT_MEMBERS, compareTo("Long")]],
  ["Double", [...NUMBER_OBJECT_MEMBERS, compareTo("Double"), method("isNaN", "boolean", []), method("isInfinite", "boolean", [])]],
  ["Character", [method("charValue", "char", []), compareTo("Character")]],
  ["Boolean", [method("booleanValue", "boolean", []), compareTo("Boolean")]],
]);

/** Members called on a built-in class itself, e.g. `Math.abs(x)`. */
const STATIC_MEMBERS_BY_CLASS: ReadonlyMap<string, readonly BuiltinMemberSpec[]> = new Map([
  ["System", SYSTEM_MEMBERS],
  ["IO", IO_MEMBERS],
  ["Math", MATH_MEMBERS],
  ["Byte", [...wrapperClassMembers("Byte", "byte", "parseByte"), toStringMember("byte")]],
  ["Short", [...wrapperClassMembers("Short", "short", "parseShort"), toStringMember("short")]],
  ["Integer", [...wrapperClassMembers("Integer", "int", "parseInt"), ...numberClassMembers("int")]],
  ["Long", [...wrapperClassMembers("Long", "long", "parseLong"), ...numberClassMembers("long")]],
  ["Double", DOUBLE_MEMBERS],
  ["Boolean", BOOLEAN_MEMBERS],
  ["String", STATIC_STRING_MEMBERS],
  ["Character", [...CHARACTER_MEMBERS, ...wrapperClassMembers("Character", "char", null)]],
]);

/** Members of a value whose class is not written in Java here; every object has `equals` etc. */
function objectMembers(type: ClassType): readonly BuiltinMemberSpec[] {
  if (type.name === "String") return STRING_MEMBERS;
  const ownMembers = isNumberClass(type) ? WRAPPER_OBJECT_MEMBERS.get(typeToString(type)) : undefined;
  return [...(ownMembers ?? []), ...OBJECT_MEMBERS];
}

const JAVA_KEYWORDS: readonly string[] = [
  "public",
  "private",
  "protected",
  "static",
  "final",
  "class",
  "interface",
  "extends",
  "implements",
  "void",
  ...Object.keys(WRAPPER_TYPES),
  "var",
  "if",
  "else",
  "for",
  "while",
  "do",
  "switch",
  "case",
  "default",
  "break",
  "continue",
  "return",
  "new",
  "this",
  "super",
  "true",
  "false",
  "null",
  "instanceof",
];

// ---------------------------------------------------------------------------
// Utility Functions (Type Formatting, Levenshtein, CST Traversal)
// ---------------------------------------------------------------------------

/** Format a `JavaType` including generic type arguments (e.g. `Queue<String>`). */
export function formatJavaType(t: JavaType): string {
  return withQualifiedNames(describeType(withoutCaptures(t)));
}

/** Standard Wagner-Fischer Levenshtein edit distance (O(m*n), pure TS). */
export function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev = new Int32Array(n + 1);
  let curr = new Int32Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const del = prev[j]! + 1;
      const ins = curr[j - 1]! + 1;
      const sub = prev[j - 1]! + cost;
      curr[j] = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n]!;
}

/** Number of letters both names have in common at the beginning and at the end. */
function countSharedEnds(a: string, b: string): number {
  const max = Math.min(a.length, b.length);
  let prefix = 0;
  while (prefix < max && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < max - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  return prefix + suffix;
}

function isIdentChar(ch: string): boolean {
  return ch.length > 0 && isIdentifierPart(ch.charCodeAt(0));
}

function scoreCandidate(candidate: string, prefix: string, baseBoost = 0): number {
  if (prefix.length === 0) return 100 + baseBoost;
  if (candidate === prefix) return 1000 + baseBoost;
  if (candidate.startsWith(prefix)) {
    return 800 - (candidate.length - prefix.length) + baseBoost;
  }
  const lowCand = candidate.toLowerCase();
  const lowPref = prefix.toLowerCase();
  if (lowCand.startsWith(lowPref)) {
    return 600 - (candidate.length - prefix.length) + baseBoost;
  }
  const subIdx = lowCand.indexOf(lowPref);
  if (subIdx >= 0) {
    return 350 - subIdx * 5 - (candidate.length - prefix.length) + baseBoost;
  }
  const dist = levenshteinDistance(lowCand, lowPref);
  const maxDist = Math.max(2, Math.floor(prefix.length / 2));
  if (dist <= maxDist) {
    return 150 - dist * 35 + baseBoost;
  }
  return -1;
}

/** What the type parameters of `cls` stand for in an object of type `receiver`, also if it only inherits them. */
function typeArgsFor(
  model: SemanticModel,
  receiver: ClassType | undefined,
  cls: ClassSymbol,
): ReadonlyMap<string, JavaType> | undefined {
  const typeArgs = receiver === undefined ? undefined : model.relations.asSuper(receiver, cls.name)?.typeArgs;
  if (typeArgs === undefined) return undefined;
  return new Map(cls.allTypeParams.flatMap((tp, i) => (typeArgs[i] === undefined ? [] : [[tp.key, typeArgs[i]] as const])));
}

function parameterOf(method: MethodSymbol, index: number, subst?: ReadonlyMap<string, JavaType>): SignatureParameter {
  const { name, type } = method.params[index]!;
  const known = subst ? substituteTypeParams(type, subst) : type;
  const isVarargs = method.isVarargs === true && index === method.params.length - 1 && known.kind === "array";
  const typeName = isVarargs ? `${formatJavaType(known.element)}...` : formatJavaType(known);
  return { label: `${typeName} ${name}`, name, typeName };
}

function returnTypeOf(method: MethodSymbol, subst?: ReadonlyMap<string, JavaType>): string {
  // An `ArrayList<? extends Animal>` gives an `Animal`.
  return formatJavaType(subst ? upperBound(substituteTypeParams(method.returnType, subst)) : method.returnType);
}

/** Key of the text about a class or its member. The library's texts do not describe own classes. */
function docKeyOf(model: SemanticModel, className: string, member?: string): string {
  const isOwn = model.classes.get(className)?.uri.startsWith("stdlib:") === false;
  const name = isOwn ? "" : displayThrowableName(className);
  return member === undefined ? name : `${name}.${member}`;
}

/** The class and the interfaces with the members of a value of this type. */
function classesOf(model: SemanticModel, type: JavaType): readonly { readonly cls: ClassSymbol; readonly type: ClassType }[] {
  return allTypesOf(type).flatMap((t) => {
    const cls = t.kind === "class" ? model.classes.get(t.name) : undefined;
    return t.kind === "class" && cls ? [{ cls, type: t }] : [];
  });
}

function formatClassHeader(cls: ClassSymbol): string {
  const tp =
    cls.typeParams.length > 0
      ? `<${cls.typeParams.map((t) => t.name).join(", ")}>`
      : "";
  if (cls.isRecord) {
    const comps = (cls.recordComponents ?? [])
      .map((c) => `${formatJavaType(c.type)} ${c.name}`)
      .join(", ");
    return `record ${cls.name}${tp}(${comps})`;
  }
  if (cls.isEnum) {
    return `enum ${cls.name}`;
  }
  return `${cls.isInterface ? "interface" : "class"} ${cls.name}${tp}`;
}

function formatMethodSignature(method: MethodSymbol, subst?: ReadonlyMap<string, JavaType>): string {
  const params = method.params.map((_, i) => parameterOf(method, i, subst).label).join(", ");
  return `${returnTypeOf(method, subst)} ${method.name}(${params})`;
}

function findDeepestTokenAtOffset(root: SyntaxNode, offset: number): SyntaxToken | null {
  let node: SyntaxNode = root;
  while (true) {
    let matchedChild: SyntaxNode | null = null;
    let boundaryToken: SyntaxToken | null = null;
    for (const el of node.allElements()) {
      if (el instanceof SyntaxToken) {
        if (offset >= el.span.from && offset < el.span.to) {
          return el;
        }
        if (offset === el.span.to && el.span.to > el.span.from) {
          boundaryToken = el;
        }
      } else {
        if (offset >= el.fullSpan.from && offset <= el.fullSpan.to) {
          if (offset >= el.span.from && offset < el.span.to) {
            matchedChild = el;
            break;
          }
          if (offset >= el.span.from && offset <= el.span.to && matchedChild === null) {
            matchedChild = el;
          } else if (matchedChild === null) {
            matchedChild = el;
          }
        }
      }
    }
    if (matchedChild === null) return boundaryToken;
    node = matchedChild;
  }
}

function walkCst(node: SyntaxNode, visitor: (n: SyntaxNode) => void, isSkipped?: (n: SyntaxNode) => boolean): void {
  if (isSkipped?.(node) === true) return;
  visitor(node);
  for (const child of node.children()) {
    walkCst(child, visitor, isSkipped);
  }
}

function findEnclosingNode(
  root: SyntaxNode,
  offset: number,
  predicate: (n: SyntaxNode) => boolean,
): SyntaxNode | null {
  let best: SyntaxNode | null = null;
  walkCst(root, (n) => {
    if (offset >= n.fullSpan.from && offset <= n.fullSpan.to && predicate(n)) {
      if (
        best === null ||
        n.fullSpan.to - n.fullSpan.from <= best.fullSpan.to - best.fullSpan.from
      ) {
        best = n;
      }
    }
  });
  return best;
}

function findEnclosingClass(model: SemanticModel, root: SyntaxNode, offset: number): ClassSymbol | undefined {
  const node = findEnclosingNode(
    root,
    offset,
    (n) =>
      n.kind === SyntaxKind.ClassDecl ||
      n.kind === SyntaxKind.InterfaceDecl ||
      n.kind === SyntaxKind.RecordDecl ||
      n.kind === SyntaxKind.EnumDecl,
  );
  // Code outside of all classes belongs to the class of the file.
  if (node === null) return [...model.classes.values()].find((c) => c.isCompactImplicit);
  const idents = node.tokens().filter((t) => t.kind === TokenKind.Identifier);
  const isRecordWord = node.kind === SyntaxKind.RecordDecl && idents.length >= 2 && idents[0]!.text === "record";
  const name = idents[isRecordWord ? 1 : 0]?.text;
  return name !== undefined ? model.classes.get(name) : undefined;
}

function findDirectToken(node: SyntaxNode, kind: TokenKind): SyntaxToken | null {
  for (const tok of node.tokens()) {
    if (tok.kind === kind) return tok;
  }
  return null;
}

/**
 * Returns `true` if `offset` lies inside a string literal, char literal,
 * text block, line comment, block comment, or Javadoc comment.
 */
function isOffsetInsideStringOrComment(
  source: string,
  buffer: TokenBuffer,
  offset: number,
): boolean {
  const { kinds, starts, ends, length } = buffer;
  for (let i = 0; i < length; i++) {
    const start = starts[i]!;
    if (start > offset) break;
    const end = ends[i]!;
    if (offset < start || offset > end) continue;
    const kind = kinds[i]!;

    if (kind === TokenKind.LineComment) {
      // Strictly after `//` up to end of line comment
      if (offset > start && offset <= end) return true;
    } else if (kind === TokenKind.BlockComment || kind === TokenKind.JavadocComment) {
      const closed = end - start >= 4 && source.slice(end - 2, end) === "*/";
      if (offset > start && (closed ? offset < end : offset <= end)) return true;
    } else if (kind === TokenKind.StringLiteral) {
      const closed = end - start >= 2 && source[end - 1] === '"';
      if (offset > start && (closed ? offset < end : offset <= end)) return true;
    } else if (kind === TokenKind.CharLiteral) {
      const closed = end - start >= 2 && source[end - 1] === "'";
      if (offset > start && (closed ? offset < end : offset <= end)) return true;
    } else if (kind === TokenKind.TextBlockLiteral) {
      const closed = end - start >= 6 && source.slice(end - 3, end) === '"""';
      if (offset > start && (closed ? offset < end : offset <= end)) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// JavaLanguageService
// ---------------------------------------------------------------------------

interface CachedAnalysis {
  readonly cacheKey: string;
  readonly model: SemanticModel;
  readonly root: SyntaxNode;
}

export class JavaLanguageService {
  private lastCache: CachedAnalysis | null = null;

  private buildWorkspaceFiles(
    uri: FileUri,
    source: string,
    options: LspDocumentOptions = {},
  ): readonly SourceFileInput[] {
    const userFiles: SourceFileInput[] = [{ uri, source }];
    if (options.extraFiles) {
      for (const extra of options.extraFiles) {
        if (extra.uri !== uri) {
          userFiles.push(extra);
        }
      }
    }

    const stdlibFiles = getStdlibSources(userFiles, options);
    return [...stdlibFiles, ...userFiles];
  }

  private resolveCompilationMode(
    source: string,
    options: LspDocumentOptions = {},
  ): CompilationUnitMode {
    return options.compilationMode ?? detectJavaCompilationMode(source);
  }

  private analyzeDocument(
    uri: FileUri,
    source: string,
    options: LspDocumentOptions = {},
    bypassCache = false,
  ): { readonly model: SemanticModel; readonly root: SyntaxNode } {
    const compilationMode = this.resolveCompilationMode(source, options);
    const extraKey = options.extraFiles
      ? options.extraFiles.map((f) => `${f.uri}:${f.source.length}:${f.source}`).join("|")
      : "";
    const cacheKey = `${uri}|${compilationMode}|${options.includeNrwStdlib !== false}|${options.includeQ2Stdlib !== false}|${options.includeDatabase !== false}|${options.includeNetwork !== false}|${options.includeTurtle !== false}|${options.includeGrid !== false}|${options.includePixel !== false}|${options.includePlot !== false}|${options.includeAssertions !== false}|${source}|${extraKey}`;

    if (!bypassCache && this.lastCache !== null && this.lastCache.cacheKey === cacheKey) {
      return { model: this.lastCache.model, root: this.lastCache.root };
    }

    const files = this.buildWorkspaceFiles(uri, source, { ...options, compilationMode });
    const model = analyzeProgram(files, { compilationMode });
    const unit = model.files.find((f) => f.uri === uri);
    const root = unit ? unit.parseResult.root : model.files[model.files.length - 1]!.parseResult.root;

    if (!bypassCache) {
      this.lastCache = { cacheKey, model, root };
    }
    return { model, root };
  }

  /** Analyze a document and return all user-relevant diagnostics (excluding stdlib files). */
  getDiagnostics(
    uri: FileUri,
    source: string,
    options: LspDocumentOptions = {},
  ): readonly Diagnostic[] {
    const { model } = this.analyzeDocument(uri, source, options);
    return model.diagnostics.filter((d) => d.uri === uri);
  }

  // -------------------------------------------------------------------------
  // 1. Speculative Virtual Patching & Lexical Scope Completion
  // -------------------------------------------------------------------------

  getCompletions(
    uri: FileUri,
    source: string,
    offset: number,
    options: LspDocumentOptions = {},
  ): readonly CompletionItem[] {
    const clampedOffset = Math.max(0, Math.min(offset, source.length));

    // Lexer-aware guard: never offer completions inside strings, chars, text blocks, or comments
    const lex = lexJava(source, { uri });
    if (isOffsetInsideStringOrComment(source, lex.buffer, clampedOffset)) {
      return [];
    }

    // Scan backwards over partial identifier prefix
    let prefixStart = clampedOffset;
    while (prefixStart > 0 && isIdentChar(source[prefixStart - 1]!)) {
      prefixStart--;
    }
    const prefix = source.slice(prefixStart, clampedOffset);

    // Check if preceded by a dot `.` (ignoring spaces/tabs)
    let dotSearch = prefixStart - 1;
    while (dotSearch >= 0 && (source[dotSearch] === " " || source[dotSearch] === "\t")) {
      dotSearch--;
    }

    const isReference = source.slice(Math.max(0, dotSearch - 1), dotSearch + 1) === "::";
    if (isReference || (dotSearch >= 0 && source[dotSearch] === ".")) {
      return this.getDotCompletions(uri, source, dotSearch, prefixStart, clampedOffset, prefix, options);
    }

    return this.getLexicalCompletions(uri, source, clampedOffset, prefix, options);
  }

  private getDotCompletions(
    uri: FileUri,
    source: string,
    dotOffset: number,
    prefixStart: number,
    cursorOffset: number,
    prefix: string,
    options: LspDocumentOptions,
  ): readonly CompletionItem[] {
    // Virtually patch `recv.<prefix>` -> `recv.__oide_comp__;` (without mutating user source)
    const afterCursor = source.slice(cursorOffset);
    const trimmedAfter = afterCursor.trimStart();
    const needsSemicolon =
      trimmedAfter.length === 0 ||
      trimmedAfter.startsWith("}") ||
      trimmedAfter.startsWith("//") ||
      trimmedAfter.startsWith("/*") ||
      isIdentifierStart(trimmedAfter.charCodeAt(0));
    const needsLineBreakCheck = afterCursor.indexOf("\n");
    const sameLineRest =
      needsLineBreakCheck >= 0 ? afterCursor.slice(0, needsLineBreakCheck).trim() : trimmedAfter;
    const appendSemi = sameLineRest.length === 0 && needsSemicolon;

    const patchedSource =
      source.slice(0, prefixStart) +
      SPECULATIVE_PLACEHOLDER +
      (appendSemi ? ";" : "") +
      afterCursor +
      ALL_LIBRARY_PARTS;

    const { model, root } = this.analyzeDocument(uri, patchedSource, options, true);

    // Find the MemberAccessExpr whose member token is SPECULATIVE_PLACEHOLDER
    let targetMemberExpr: SyntaxNode | null = null;
    walkCst(root, (n) => {
      if (n.kind === SyntaxKind.MemberAccessExpr) {
        const memberTok = findDirectToken(n, TokenKind.Identifier);
        if (memberTok !== null && memberTok.text === SPECULATIVE_PLACEHOLDER) {
          targetMemberExpr = n;
        }
      }
    });

    if (targetMemberExpr === null) {
      // Fallback: find MemberAccessExpr whose dot is closest to dotOffset
      walkCst(root, (n) => {
        if (n.kind === SyntaxKind.MemberAccessExpr) {
          const dotTok = findDirectToken(n, TokenKind.Dot);
          if (dotTok !== null && Math.abs(dotTok.span.from - dotOffset) <= 2) {
            targetMemberExpr = n;
          }
        }
      });
    }

    // `Name::` or `value::`
    const isReference = source[dotOffset] === ":";
    walkCst(root, (n) => {
      if (isReference && n.kind === SyntaxKind.MethodRefExpr && n.tokens().some((t) => t.text === SPECULATIVE_PLACEHOLDER)) {
        targetMemberExpr = n;
      }
    });

    if (targetMemberExpr === null) {
      return [];
    }

    const recvNode = (targetMemberExpr as SyntaxNode).children()[0];
    if (!recvNode) return [];

    const recvKey = model.nodeKey(uri, recvNode.id);
    const recvType = model.exprTypes.get(recvKey);
    const recvSym = model.resolvedSymbols.get(recvKey);

    const rawItems: CompletionItem[] = [];
    const seen = new Set<string>();

    const addItem = (
      label: string,
      kind: CompletionKind,
      detail: string,
      insertText: string,
      docKey?: string,
      boost = 0,
    ) => {
      const dedupeKey = `${kind}:${label}:${detail}`;
      if (seen.has(dedupeKey) || (isReference && kind === "field")) return;
      const score = scoreCandidate(label, prefix, boost);
      if (score < 0) return;
      seen.add(dedupeKey);
      const doc = docKey ? SYMBOL_DOCS_DE[docKey] : undefined;
      rawItems.push({
        label,
        kind,
        detail,
        insertText: isReference ? label : insertText,
        ...(doc !== undefined ? { documentationDe: doc } : {}),
        score,
      });
    };

    const addBuiltinSpecs = (specs: readonly BuiltinMemberSpec[]) => {
      for (const spec of specs) {
        const paramStr = spec.params.map((p) => `${p.type} ${p.name}`).join(", ");
        const detail =
          spec.kind === "method"
            ? `${spec.returnType} ${spec.name}(${paramStr})`
            : `${spec.returnType} ${spec.name}`;
        const insertText =
          spec.kind === "method"
            ? spec.params.length === 0
              ? `${spec.name}()`
              : `${spec.name}(`
            : spec.name;
        addItem(spec.name, spec.kind, detail, insertText, spec.docKey, 20);
      }
    };

    const enclosingClass = findEnclosingClass(model, root, dotOffset);

    // `Name::` also leads to the constructors and to the methods of the objects.
    const isClass = recvSym?.kind === "class_ref" || recvSym?.kind === "builtin_class";
    if (isReference && (isClass || recvNode.kind === SyntaxKind.ArrayType)) {
      const name = isClass ? recvSym.className : "";
      const cls = model.classes.get(name);
      if (cls !== undefined) {
        this.collectClassMembers(model, cls, enclosingClass, undefined, true, addItem);
        this.collectClassMembers(model, cls, enclosingClass, undefined, false, addItem);
      } else if (isClass) {
        addBuiltinSpecs(STATIC_MEMBERS_BY_CLASS.get(name) ?? []);
        addBuiltinSpecs(name === "Math" || name === "IO" || name === "System" ? [] : objectMembers(numberClassNamed(name) ?? { kind: "class", name }));
      }
      const isCreatable = cls === undefined ? !isClass || name === "String" : !cls.isInterface && cls.isEnum !== true && cls.isAbstract !== true;
      if (isCreatable) addItem("new", "keyword", `${recvNode.text().trim()}::new`, "new", undefined, 25);
      return sortCompletions(rawItems);
    }

    // Builtin static/special receivers
    if (recvSym?.kind === "system_out") {
      addBuiltinSpecs(SYSTEM_OUT_MEMBERS);
      return sortCompletions(rawItems);
    }
    if (recvSym?.kind === "builtin_class") {
      addBuiltinSpecs(STATIC_MEMBERS_BY_CLASS.get(recvSym.className) ?? []);
      return sortCompletions(rawItems);
    }

    // Static member access on a user/stdlib class (e.g. `Assertions.` or `MyClass.`)
    if (recvSym?.kind === "class_ref") {
      const cls = model.classes.get(recvSym.className);
      if (cls) {
        this.collectClassMembers(model, cls, enclosingClass, undefined, true, addItem);
      }
      return sortCompletions(rawItems);
    }

    // Array receiver -> `.length`
    if (recvType?.kind === "array") {
      addItem("length", "field", "int length", "length", undefined, 30);
      return sortCompletions(rawItems);
    }

    // Instance member access on a class type
    if (recvType?.kind === "class") {
      const seenMethodKeys = new Set<string>();
      const from = isClassItself(recvType) ? enclosingClass : undefined;
      for (const { cls, type } of classesOf(model, recvType)) {
        this.collectClassMembers(model, cls, from, type, false, addItem, seenMethodKeys);
      }
      addBuiltinSpecs(objectMembers(recvType));
    }

    return sortCompletions(rawItems);
  }

  private collectClassMembers(
    model: SemanticModel,
    cls: ClassSymbol,
    /** Class the completed code is part of. */
    from: ClassSymbol | undefined,
    receiver: ClassType | undefined,
    staticOnly: boolean,
    addItem: (
      label: string,
      kind: CompletionKind,
      detail: string,
      insertText: string,
      docKey?: string,
      boost?: number,
    ) => void,
    seenMethodKeys = new Set<string>(),
  ): void {
    const visited = new Set<string>();
    const queue: ClassSymbol[] = [cls];

    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (visited.has(cur.name)) continue;
      visited.add(cur.name);
      const subst = typeArgsFor(model, receiver, cur);

      const isDirect = cur.name === cls.name;
      const boost = isDirect ? 30 : 10;
      const isHidden = (member: { readonly isPrivate?: boolean }): boolean =>
        member.isPrivate === true && !(isDirect && from !== undefined && model.canAccessPrivate(from.name, cur.name));

      for (const field of cur.fields.values()) {
        if (staticOnly !== field.isStatic || isHidden(field)) continue;
        if (field.name.startsWith("$")) continue;
        if (cur.isRecord && !field.isStatic) continue;
        const ft = subst ? upperBound(substituteTypeParams(field.type, subst)) : field.type;
        addItem(
          field.name,
          "field",
          `${formatJavaType(ft)} ${field.name}`,
          field.name,
          docKeyOf(model, cur.name, field.name),
          boost,
        );
      }

      for (const method of cur.methods) {
        if (staticOnly !== method.isStatic || isHidden(method)) continue;
        // Only the interface itself has its `static` methods.
        if (method.isStatic && cur.isInterface && !isDirect) continue;
        if (method.name.startsWith("$")) continue;
        const sig = formatMethodSignature(method, subst);
        const key = `${method.name}(${method.params.map((p) => typeToString(p.type)).join(",")})`;
        if (seenMethodKeys.has(key)) continue;
        seenMethodKeys.add(key);

        const insertText = method.params.length === 0 ? `${method.name}()` : `${method.name}(`;
        addItem(
          method.name,
          "method",
          sig,
          insertText,
          docKeyOf(model, cur.name, method.name),
          boost + 5,
        );
      }

      if (cur.superClassName) {
        const sup = model.classes.get(cur.superClassName);
        if (sup) queue.push(sup);
      }
      for (const ifaceName of cur.interfaceNames) {
        const iface = model.classes.get(ifaceName);
        if (iface) queue.push(iface);
      }
    }
  }

  private getLexicalCompletions(
    uri: FileUri,
    source: string,
    offset: number,
    prefix: string,
    options: LspDocumentOptions,
  ): readonly CompletionItem[] {
    const { model, root } = this.analyzeDocument(uri, source, options);

    const rawItems: CompletionItem[] = [];
    const seen = new Set<string>();

    const addItem = (
      label: string,
      kind: CompletionKind,
      detail: string,
      insertText: string,
      docKey?: string,
      boost = 0,
    ) => {
      const dedupeKey = `${kind}:${label}`;
      if (seen.has(dedupeKey)) return;
      const score = scoreCandidate(label, prefix, boost);
      if (score < 0) return;
      seen.add(dedupeKey);
      const doc = docKey ? SYMBOL_DOCS_DE[docKey] : undefined;
      rawItems.push({
        label,
        kind,
        detail,
        insertText,
        ...(doc !== undefined ? { documentationDe: doc } : {}),
        score,
      });
    };

    // 1. Collect local variables & parameters in enclosing method/constructor/initializer before offset
    const enclosingMethod = findEnclosingNode(
      root,
      offset,
      (n) =>
        n.kind === SyntaxKind.MethodDecl ||
        n.kind === SyntaxKind.ConstructorDecl ||
        n.kind === SyntaxKind.InitializerBlock,
    );
    const addVariable = (name: string, nodeId: number, boost: number, unknownType: string): void => {
      const sym = model.resolvedSymbols.get(model.nodeKey(uri, nodeId));
      const typeName = sym?.kind === "local" ? formatJavaType(sym.symbol.type) : unknownType;
      addItem(name, "variable", `${typeName} ${name}`, name, undefined, boost);
    };
    // Variables of a lambda expression only exist inside of it.
    const isElsewhere = (n: SyntaxNode): boolean =>
      n.kind === SyntaxKind.LambdaExpr && !(offset > n.span.from && offset <= n.fullSpan.to);
    walkCst(root, (n) => {
      if (n.kind !== SyntaxKind.LambdaExpr || isElsewhere(n)) return;
      const sym = model.resolvedSymbols.get(model.nodeKey(uri, n.id));
      lambdaParameters(n).forEach(({ nameToken: { text }, node }, i) => {
        const type = sym?.kind === "function" ? sym.symbol.params[i]?.type : undefined;
        if (type === undefined) addVariable(text, node.id, 65, "var");
        else addItem(text, "variable", `${formatJavaType(type)} ${text}`, text, undefined, 65);
      });
    }, isElsewhere);
    const variablesRoot = enclosingMethod ?? findEnclosingNode(root, offset, (n) => n.kind === SyntaxKind.LambdaExpr);
    if (enclosingMethod !== null) {
      // Parameters
      for (const child of enclosingMethod.children()) {
        if (child.kind === SyntaxKind.ParameterList) {
          for (const param of child.children()) {
            if (param.kind !== SyntaxKind.Parameter) continue;
            const nameTok = findDirectToken(param, TokenKind.Identifier);
            if (nameTok) addVariable(nameTok.text, param.id, 60, "Object");
          }
        }
      }
    }

    if (variablesRoot !== null) {
      // Local variable declarations & instanceof pattern variables before offset
      walkCst(variablesRoot, (n) => {
        const isPattern = n.kind === SyntaxKind.TypePattern;
        if ((n.kind !== SyntaxKind.VariableDeclarator && !isPattern) || n.span.from > offset) return;
        const nameTok = findDirectToken(n, TokenKind.Identifier);
        if (nameTok) addVariable(nameTok.text, n.id, 55, isPattern ? "Object" : "var");
      }, isElsewhere);
    }

    // 2. Enclosing class / record / enum fields & methods
    const enclosingClass = findEnclosingClass(model, root, offset);
    if (enclosingClass) {
      this.collectClassMembers(model, enclosingClass, enclosingClass, undefined, false, addItem);
      this.collectClassMembers(model, enclosingClass, enclosingClass, undefined, true, addItem);
    }

    // 3. Visible classes (user + NRW stdlib + Turtle + builtins)
    for (const cls of model.classes.values()) {
      if (cls.isCompactImplicit || cls.name.startsWith("$")) continue;
      const typeParamSuffix =
        cls.typeParams.length > 0
          ? `<${cls.typeParams.map((tp) => tp.name).join(", ")}>`
          : "";
      addItem(
        cls.name,
        "class",
        formatClassHeader(cls),
        cls.name,
        docKeyOf(model, cls.name),
        25,
      );
    }

    for (const builtinClass of ["String", "System", "Math", "IO", ...WRAPPER_OBJECT_MEMBERS.keys(), "Object"]) {
      if (model.classes.has(builtinClass)) continue;
      addItem(builtinClass, "class", `class ${builtinClass}`, builtinClass, builtinClass, 20);
    }

    for (const [name, header] of functionInterfaceHeaders()) {
      if (!model.classes.has(name)) addItem(name, "class", header, name, name, 15);
    }

    // 4. Java keywords
    for (const kw of JAVA_KEYWORDS) {
      addItem(kw, "keyword", "Schlüsselwort", kw, undefined, 0);
    }

    return sortCompletions(rawItems);
  }

  // -------------------------------------------------------------------------
  // 2. Hover
  // -------------------------------------------------------------------------

  getHover(
    uri: FileUri,
    source: string,
    offset: number,
    options: LspDocumentOptions = {},
  ): HoverResult | null {
    const { model, root } = this.analyzeDocument(uri, source, options);
    const token = findDeepestTokenAtOffset(root, offset);
    if (token === null || token.kind !== TokenKind.Identifier) {
      return null;
    }

    const parent = token.parent;
    const grandParent = parent.parent;

    // 1. Check CallExpr if hovering over method name in `recv.foo(...)` or `foo(...)`
    const reference = this.findReferencedCall(model, uri, token);
    const callUri = reference?.uri ?? uri;
    const callNode = reference !== null
      ? reference.call
      : parent.kind === SyntaxKind.CallExpr
        ? parent
        : grandParent?.kind === SyntaxKind.CallExpr && parent.kind === SyntaxKind.MemberAccessExpr
          ? grandParent
          : grandParent?.kind === SyntaxKind.CallExpr && parent.kind === SyntaxKind.IdentifierExpr
            ? grandParent
            : null;

    if (callNode !== null) {
      const sym = model.resolvedSymbols.get(model.nodeKey(callUri, callNode.id));
      const callType = model.exprTypes.get(model.nodeKey(callUri, callNode.id));
      const callee = reference === null ? parent : callNode.children()[0]!;
      if (sym?.kind === "method") {
        // Compute generic substitution if called on a parameterized receiver
        let subst: ReadonlyMap<string, JavaType> | undefined;
        if (callee.kind === SyntaxKind.MemberAccessExpr) {
          const recv = callee.children()[0];
          if (recv) {
            const rt = model.exprTypes.get(model.nodeKey(callUri, recv.id));
            if (rt?.kind === "class") {
              const cls = model.classes.get(sym.symbol.className);
              if (cls) subst = typeArgsFor(model, rt, cls);
            }
          }
        }
        const sig = formatMethodSignature(sym.symbol, subst);
        const retType = callType ? formatJavaType(callType) : returnTypeOf(sym.symbol, subst);
        const doc = SYMBOL_DOCS_DE[docKeyOf(model, sym.symbol.className, sym.symbol.name)];
        return {
          span: token.span,
          signature: `${withQualifiedNames(sym.symbol.className)}.${sig}`,
          typeName: retType,
          ...(doc !== undefined ? { documentationDe: doc } : {}),
        };
      }
      if (sym?.kind === "builtin_call") {
        const retType = formatJavaType(sym.returnType);
        const argsStr = sym.argTypes.map(formatJavaType).join(", ");
        // `String.indexOf2`, `String.indexOfChar`: variants of the same Java method
        const builtin = sym.builtin
          .replace(/\d+$/, "")
          .replace(/^(String\.(?:indexOf|lastIndexOf|replace))Char$/, "$1");
        // All wrapper classes share these: the program says which class and which name is meant.
        const receiver = callee.kind === SyntaxKind.MemberAccessExpr ? callee.children()[0] : undefined;
        const receiverType = receiver && model.exprTypes.get(model.nodeKey(callUri, receiver.id));
        const isShared = builtin.startsWith("Wrapper.") && receiverType !== undefined;
        const methodName = findDirectToken(callee, TokenKind.Identifier)?.text ?? "";
        // `Integer.max` is the method of `Math` with another name.
        const receiverSym = receiver && model.resolvedSymbols.get(model.nodeKey(callUri, receiver.id));
        const isRenamed = builtin.startsWith("Math.") && receiverSym?.kind === "builtin_class";
        const name = isShared ? `${typeToString(receiverType)}.${methodName}` : isRenamed ? `${receiverSym.className}.${methodName}` : builtin;
        const docKeys = [name, builtin, `Wrapper.${methodName}`, ...(methodName === "compareTo" ? ["Comparable.compareTo"] : [])];
        const doc = docKeys.map((key) => SYMBOL_DOCS_DE[key]).find((text) => text !== undefined);
        return {
          span: token.span,
          signature: `${retType} ${name}(${argsStr})`,
          typeName: retType,
          ...(doc !== undefined ? { documentationDe: doc } : {}),
        };
      }
    }

    // 2. Check resolved symbol on parent node (IdentifierExpr, MemberAccessExpr, VariableDeclarator, etc.)
    const sym = this.symbolAt(model, uri, token);
    if (sym !== undefined) {
      const hover = this.hoverFromResolvedSymbol(model, sym, token.span, model.exprTypes.get(model.nodeKey(uri, parent.id)));
      if (hover !== null) {
        return hover;
      }
    }

    // 3. Check TypeReference (class name)
    if (parent.kind === SyntaxKind.TypeReference) {
      const cls = model.classes.get(token.text);
      if (cls) {
        const doc = SYMBOL_DOCS_DE[docKeyOf(model, cls.name)];
        return {
          span: token.span,
          signature: formatClassHeader(cls),
          typeName: cls.name,
          ...(doc !== undefined ? { documentationDe: doc } : {}),
        };
      }
      if (token.text === "String" || token.text === "Object" || numberClassNamed(token.text) !== null) {
        const doc = SYMBOL_DOCS_DE[token.text];
        return {
          span: token.span,
          signature: `class ${token.text}`,
          typeName: token.text,
          ...(doc !== undefined ? { documentationDe: doc } : {}),
        };
      }
    }

    // 4. Check Declaration sites (ClassDecl, InterfaceDecl, RecordDecl, EnumDecl, EnumConstant, RecordComponent, MethodDecl, FieldDecl, Parameter, VariableDeclarator)
    if (
      parent.kind === SyntaxKind.ClassDecl ||
      parent.kind === SyntaxKind.InterfaceDecl ||
      parent.kind === SyntaxKind.RecordDecl ||
      parent.kind === SyntaxKind.EnumDecl
    ) {
      const cls = model.classes.get(token.text);
      if (cls) {
        const doc = SYMBOL_DOCS_DE[docKeyOf(model, cls.name)];
        return {
          span: token.span,
          signature: formatClassHeader(cls),
          typeName: cls.name,
          ...(doc !== undefined ? { documentationDe: doc } : {}),
        };
      }
    }

    if (parent.kind === SyntaxKind.EnumConstant) {
      for (const cls of model.classes.values()) {
        if (!cls.isEnum || cls.uri !== uri) continue;
        const ec = cls.enumConstants?.find((c) => c.nodeId === parent.id);
        if (ec) {
          return {
            span: token.span,
            signature: `${cls.name}.${ec.name} (ordinal ${ec.ordinal})`,
            typeName: cls.name,
          };
        }
      }
    }

    if (parent.kind === SyntaxKind.RecordComponent) {
      for (const cls of model.classes.values()) {
        if (!cls.isRecord || cls.uri !== uri) continue;
        const comp = cls.recordComponents?.find(
          (c) => c.name === token.text && c.span.from <= token.span.from && token.span.to <= c.span.to,
        );
        if (comp) {
          const tn = formatJavaType(comp.type);
          return {
            span: token.span,
            signature: `(Komponente) ${tn} ${cls.name}.${comp.name}`,
            typeName: tn,
          };
        }
      }
    }

    if (parent.kind === SyntaxKind.MethodDecl) {
      for (const cls of model.classes.values()) {
        for (const m of cls.methods) {
          if (m.uri === uri && m.nodeId === parent.id) {
            return {
              span: token.span,
              signature: formatMethodSignature(m),
              typeName: formatJavaType(m.returnType),
            };
          }
        }
      }
    }

    if (parent.kind === SyntaxKind.Parameter) {
      for (const cls of model.classes.values()) {
        for (const m of cls.methods) {
          if (m.uri !== uri) continue;
          for (const p of m.params) {
            if (p.span.from <= token.span.from && token.span.to <= p.span.to && p.name === token.text) {
              const tn = formatJavaType(p.type);
              return {
                span: token.span,
                signature: `(Parameter) ${tn} ${p.name}`,
                typeName: tn,
              };
            }
          }
        }
        for (const c of cls.constructors) {
          if (c.uri !== uri) continue;
          for (const p of c.params) {
            if (p.span.from <= token.span.from && token.span.to <= p.span.to && p.name === token.text) {
              const tn = formatJavaType(p.type);
              return {
                span: token.span,
                signature: `(Parameter) ${tn} ${p.name}`,
                typeName: tn,
              };
            }
          }
        }
      }
    }

    if (parent.kind === SyntaxKind.VariableDeclarator) {
      // Could be a FieldDecl's declarator
      for (const cls of model.classes.values()) {
        for (const f of cls.fields.values()) {
          if (f.uri === uri && f.name === token.text && f.span.from <= token.span.from && token.span.to <= f.span.to) {
            const tn = formatJavaType(f.type);
            return {
              span: token.span,
              signature: `(Attribut) ${tn} ${f.className}.${f.name}`,
              typeName: tn,
            };
          }
        }
      }
    }

    // Fallback: expression type on parent
    const exprType = model.exprTypes.get(model.nodeKey(uri, parent.id));
    if (exprType !== undefined && exprType.kind !== "error") {
      const tn = formatJavaType(exprType);
      return {
        span: token.span,
        signature: `${tn} ${token.text}`,
        typeName: tn,
      };
    }

    return null;
  }

  /** The call a method reference stands for, if `token` is the name behind `::`. */
  private findReferencedCall(
    model: SemanticModel,
    uri: FileUri,
    token: SyntaxToken,
  ): { readonly uri: FileUri; readonly call: SyntaxNode } | null {
    if (token.parent.kind !== SyntaxKind.MethodRefExpr) return null;
    const sym = model.resolvedSymbols.get(model.nodeKey(uri, token.parent.id));
    return sym?.kind === "function" ? { uri: sym.symbol.uri, call: sym.symbol.body } : null;
  }

  private symbolAt(model: SemanticModel, uri: FileUri, token: SyntaxToken): ResolvedSymbol | undefined {
    const { parent } = token;
    const sym = model.resolvedSymbols.get(model.nodeKey(uri, parent.id));
    if (sym?.kind !== "function") return sym;
    // `x -> ...`: the parameter has no node of its own.
    const param = sym.symbol.isLambda ? sym.symbol.params.find((p) => p.span.from === token.span.from) : undefined;
    return param === undefined ? undefined : { kind: "local", symbol: param };
  }

  /** `type`: what a field is in this place, `String` for the `T value` of a `Box<String>`. */
  private hoverFromResolvedSymbol(
    model: SemanticModel,
    sym: ResolvedSymbol,
    span: TextSpan,
    type: JavaType | undefined,
  ): HoverResult | null {
    switch (sym.kind) {
      case "local": {
        const tn = formatJavaType(sym.symbol.type);
        const mod = sym.symbol.isFinal ? "final " : "";
        return {
          span,
          signature: `${mod}${tn} ${sym.symbol.name}`,
          typeName: tn,
        };
      }
      case "field": {
        const tn = formatJavaType(type === undefined || type.kind === "error" ? sym.symbol.type : type);
        const doc = SYMBOL_DOCS_DE[docKeyOf(model, sym.symbol.className, sym.symbol.name)];
        return {
          span,
          signature: `${sym.symbol.isStatic ? "static " : ""}${tn} ${withQualifiedNames(sym.symbol.className)}.${sym.symbol.name}`,
          typeName: tn,
          ...(doc !== undefined ? { documentationDe: doc } : {}),
        };
      }
      case "method": {
        const doc = SYMBOL_DOCS_DE[docKeyOf(model, sym.symbol.className, sym.symbol.name)];
        return {
          span,
          signature: `${withQualifiedNames(sym.symbol.className)}.${formatMethodSignature(sym.symbol)}`,
          typeName: formatJavaType(sym.symbol.returnType),
          ...(doc !== undefined ? { documentationDe: doc } : {}),
        };
      }
      case "class_ref": {
        const cls = model.classes.get(sym.className);
        const doc = SYMBOL_DOCS_DE[docKeyOf(model, sym.className)];
        return {
          span,
          signature: cls ? formatClassHeader(cls) : `class ${sym.className}`,
          typeName: sym.className,
          ...(doc !== undefined ? { documentationDe: doc } : {}),
        };
      }
      case "builtin_class": {
        const doc = SYMBOL_DOCS_DE[sym.className];
        return {
          span,
          signature: `class ${sym.className}`,
          typeName: sym.className,
          ...(doc !== undefined ? { documentationDe: doc } : {}),
        };
      }
      case "system_out":
        return {
          span,
          signature: "PrintStream System.out",
          typeName: "PrintStream",
          documentationDe: "Standard-Konsolenausgabe (`println`, `print`).",
        };
      case "system_in":
        return {
          span,
          signature: "InputStream System.in",
          typeName: "InputStream",
          documentationDe: "Standard-Konsoleneingabe (z. B. für `new Scanner(System.in)`).",
        };
      case "array_length":
        return {
          span,
          signature: "final int length",
          typeName: "int",
          documentationDe: "Länge (Anzahl der Elemente) des Arrays.",
        };
      case "static_const": {
        const tn = formatJavaType(sym.type);
        return {
          span,
          signature: `static final ${tn} ${sym.name} = ${tn === "Boolean" ? sym.value !== 0 : sym.value}`,
          typeName: tn,
        };
      }
      default:
        return null;
    }
  }

  // -------------------------------------------------------------------------
  // 3. Go-to-Definition
  // -------------------------------------------------------------------------

  getDefinition(
    uri: FileUri,
    source: string,
    offset: number,
    options: LspDocumentOptions = {},
  ): DefinitionLocation | null {
    const { model, root } = this.analyzeDocument(uri, source, options);
    const token = findDeepestTokenAtOffset(root, offset);
    if (token === null || token.kind !== TokenKind.Identifier) {
      return null;
    }

    const parent = token.parent;
    const grandParent = parent.parent;

    // 1. CallExpr -> MethodSymbol or Constructor
    const reference = this.findReferencedCall(model, uri, token);
    const callNode = reference !== null
      ? reference.call
      : parent.kind === SyntaxKind.CallExpr
        ? parent
        : grandParent?.kind === SyntaxKind.CallExpr &&
            (parent.kind === SyntaxKind.MemberAccessExpr || parent.kind === SyntaxKind.IdentifierExpr)
          ? grandParent
          : null;

    if (callNode !== null) {
      const sym = model.resolvedSymbols.get(model.nodeKey(reference?.uri ?? uri, callNode.id));
      if (sym?.kind === "method") {
        return {
          uri: sym.symbol.uri,
          span: sym.symbol.span,
          name: sym.symbol.name,
          kind: "method",
        };
      }
    }

    // 2. NewExpr -> ConstructorSymbol (or ClassSymbol if synthetic)
    const newNode =
      parent.kind === SyntaxKind.NewExpr
        ? parent
        : grandParent?.kind === SyntaxKind.NewExpr && parent.kind === SyntaxKind.TypeReference
          ? grandParent
          : null;
    if (newNode !== null) {
      const sym = model.resolvedSymbols.get(model.nodeKey(uri, newNode.id));
      if (sym?.kind === "constructor" && !sym.symbol.isSynthetic) {
        return {
          uri: sym.symbol.uri,
          span: sym.symbol.span,
          name: withQualifiedNames(sym.symbol.className),
          kind: "constructor",
        };
      }
    }

    // 3. Direct resolved symbol on parent
    const sym = this.symbolAt(model, uri, token);
    if (sym !== undefined) {
      switch (sym.kind) {
        case "local": {
          const isParameter = this.isParameterSpan(model, uri, sym.symbol) || this.isLambdaParameter(root, sym.symbol);
          const kind = isParameter ? "parameter" : "local";
          return {
            uri,
            span: sym.symbol.span,
            name: sym.symbol.name,
            kind,
          };
        }
        case "field":
          return {
            uri: sym.symbol.uri,
            span: sym.symbol.span,
            name: sym.symbol.name,
            kind: "field",
          };
        case "method":
          return {
            uri: sym.symbol.uri,
            span: sym.symbol.span,
            name: sym.symbol.name,
            kind: "method",
          };
        case "constructor":
          return {
            uri: sym.symbol.uri,
            span: sym.symbol.span,
            name: withQualifiedNames(sym.symbol.className),
            kind: "constructor",
          };
        case "class_ref": {
          const cls = model.classes.get(sym.className);
          if (cls) {
            return {
              uri: cls.uri,
              span: cls.span,
              name: cls.name,
              kind: "class",
            };
          }
          break;
        }
        default:
          break;
      }
    }

    // 4. TypeReference -> ClassSymbol
    if (parent.kind === SyntaxKind.TypeReference) {
      const cls = model.classes.get(token.text);
      if (cls) {
        return {
          uri: cls.uri,
          span: cls.span,
          name: cls.name,
          kind: "class",
        };
      }
    }

    return null;
  }

  private isLambdaParameter(root: SyntaxNode, { span }: LocalVarSymbol): boolean {
    const lambda = findEnclosingNode(root, span.from, (n) => n.kind === SyntaxKind.LambdaExpr);
    return lambda !== null && lambdaParameters(lambda).some((p) => p.nameToken.span.from === span.from);
  }

  private isParameterSpan(
    model: SemanticModel,
    uri: FileUri,
    localSym: LocalVarSymbol,
  ): boolean {
    for (const cls of model.classes.values()) {
      for (const m of cls.methods) {
        if (m.uri !== uri) continue;
        for (const p of m.params) {
          if (p.name === localSym.name && p.span.from === localSym.span.from) {
            return true;
          }
        }
      }
      for (const c of cls.constructors) {
        if (c.uri !== uri) continue;
        for (const p of c.params) {
          if (p.name === localSym.name && p.span.from === localSym.span.from) {
            return true;
          }
        }
      }
    }
    return false;
  }

  // -------------------------------------------------------------------------
  // 4. Signature Help
  // -------------------------------------------------------------------------

  getSignatureHelp(
    uri: FileUri,
    source: string,
    offset: number,
    options: LspDocumentOptions = {},
  ): SignatureHelpResult | null {
    const clampedOffset = Math.max(0, Math.min(offset, source.length));

    // Lexer-aware scan backwards from cursor to find enclosing `(` and count top-level commas.
    // Comments (`/* , */`, `// ,`) and string/char/textblock literals (`"a, b"`) are atomic
    // lexer tokens and are therefore never miscounted as delimiters or commas.
    const lex = lexJava(source, { uri });
    const { kinds, starts, ends, length } = lex.buffer;

    let parenDepth = 0;
    let bracketDepth = 0;
    let braceDepth = 0;
    let activeParameter = 0;
    let openParenOffset = -1;
    let openParenTokIdx = -1;

    for (let i = length - 1; i >= 0; i--) {
      const start = starts[i]!;
      const end = ends[i]!;
      if (start >= clampedOffset) continue;
      // If a token spans across `clampedOffset` (e.g. cursor inside `"a, |b"`), skip it cleanly
      if (end > clampedOffset) continue;

      const kind = kinds[i]!;
      if (kind === TokenKind.RParen) {
        parenDepth++;
      } else if (kind === TokenKind.RBracket) {
        bracketDepth++;
      } else if (kind === TokenKind.RBrace) {
        braceDepth++;
      } else if (kind === TokenKind.LParen) {
        if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
          openParenOffset = start;
          openParenTokIdx = i;
          break;
        }
        if (parenDepth > 0) parenDepth--;
      } else if (kind === TokenKind.LBracket) {
        if (bracketDepth > 0) bracketDepth--;
      } else if (kind === TokenKind.LBrace) {
        if (braceDepth > 0) braceDepth--;
        else break; // Left block scope without finding open paren
      } else if (kind === TokenKind.Comma && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        activeParameter++;
      } else if (kind === TokenKind.Semicolon && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        break;
      }
    }

    if (openParenOffset < 0 || openParenTokIdx < 0) return null;

    // Check if the enclosing `(` already has a matching `)` in the token stream;
    // only virtually close unclosed calls (never inject `);` inside an existing string/call!).
    let hasMatchingClose = false;
    let fwdDepth = 0;
    for (let i = openParenTokIdx + 1; i < length; i++) {
      const kind = kinds[i]!;
      if (kind === TokenKind.LParen) fwdDepth++;
      else if (kind === TokenKind.RParen) {
        if (fwdDepth === 0) {
          hasMatchingClose = true;
          break;
        }
        fwdDepth--;
      } else if (
        (kind === TokenKind.Semicolon || kind === TokenKind.RBrace) &&
        fwdDepth === 0
      ) {
        break;
      }
    }

    const patched = hasMatchingClose
      ? source
      : `${source.slice(0, clampedOffset)});${source.slice(clampedOffset)}`;

    const { model, root } = this.analyzeDocument(uri, patched, options, !hasMatchingClose);

    // Locate the CallExpr or NewExpr whose ArgumentList starts at openParenOffset
    let callOrNew: SyntaxNode | null = null;
    walkCst(root, (n) => {
      if (n.kind === SyntaxKind.CallExpr || n.kind === SyntaxKind.NewExpr) {
        for (const ch of n.children()) {
          if (ch.kind === SyntaxKind.ArgumentList && ch.span.from === openParenOffset) {
            callOrNew = n;
          }
        }
      }
    });

    if (callOrNew === null) return null;
    const node = callOrNew as SyntaxNode;

    const signatures: SignatureInformation[] = [];

    if (node.kind === SyntaxKind.NewExpr) {
      const typeRef = node.children().find((c) => c.kind === SyntaxKind.TypeReference);
      const className = typeRef ? findDirectToken(typeRef, TokenKind.Identifier)?.text : undefined;
      const cls = className ? model.classes.get(className) : undefined;
      if (cls) {
        for (const ctor of cls.constructors) {
          const params: SignatureParameter[] = ctor.params.map((p) => {
            const tn = formatJavaType(p.type);
            return { label: `${tn} ${p.name}`, name: p.name, typeName: tn };
          });
          signatures.push({
            label: `${withQualifiedNames(cls.name)}(${params.map((p) => p.label).join(", ")})`,
            parameters: params,
          });
        }
      }
    } else {
      // CallExpr
      const callee = node.children()[0];
      if (!callee) return null;

      if (callee.kind === SyntaxKind.MemberAccessExpr) {
        const recvNode = callee.children()[0];
        const methodTok = findDirectToken(callee, TokenKind.Identifier);
        if (recvNode && methodTok) {
          const methodName = methodTok.text;
          const recvKey = model.nodeKey(uri, recvNode.id);
          const recvType = model.exprTypes.get(recvKey);
          const recvSym = model.resolvedSymbols.get(recvKey);

          if (recvSym?.kind === "system_out") {
            this.pushBuiltinSignatures(SYSTEM_OUT_MEMBERS, methodName, signatures);
          } else if (recvSym?.kind === "builtin_class") {
            this.pushBuiltinSignatures(
              STATIC_MEMBERS_BY_CLASS.get(recvSym.className) ?? [],
              methodName,
              signatures,
            );
          } else if (recvSym?.kind === "class_ref") {
            const cls = model.classes.get(recvSym.className);
            if (cls) {
              this.pushClassMethodSignatures(model, cls, methodName, undefined, true, signatures);
            }
          } else if (recvType?.kind === "class") {
            const seenKeys = new Set<string>();
            for (const { cls, type } of classesOf(model, recvType)) {
              this.pushClassMethodSignatures(model, cls, methodName, type, false, signatures, seenKeys);
            }
            if (signatures.length === 0) {
              this.pushBuiltinSignatures(objectMembers(recvType), methodName, signatures);
            }
          }
        }
      } else if (callee.kind === SyntaxKind.IdentifierExpr) {
        const methodTok = findDirectToken(callee, TokenKind.Identifier);
        const enclosingClassNode = findEnclosingNode(
          root,
          openParenOffset,
          (n) => n.kind === SyntaxKind.ClassDecl,
        );
        const clsName = enclosingClassNode
          ? findDirectToken(enclosingClassNode, TokenKind.Identifier)?.text
          : undefined;
        const cls = clsName ? model.classes.get(clsName) : undefined;
        if (cls && methodTok) {
          this.pushClassMethodSignatures(model, cls, methodTok.text, undefined, null, signatures);
        } else if (methodTok) {
          // Check compact implicit class or static methods in Assertions
          for (const c of model.classes.values()) {
            if (c.isCompactImplicit && c.uri === uri) {
              this.pushClassMethodSignatures(model, c, methodTok.text, undefined, null, signatures);
            }
          }
        }
      }
    }

    if (signatures.length === 0) return null;

    // Pick best matching overload based on activeParameter count
    let activeSignature = 0;
    for (let i = 0; i < signatures.length; i++) {
      if (signatures[i]!.parameters.length > activeParameter) {
        activeSignature = i;
        break;
      }
    }

    // `Object... args` stays active for every further argument.
    const activeParams = signatures[activeSignature]!.parameters;
    const takesMore = activeParams[activeParams.length - 1]?.typeName.endsWith("...") ?? false;
    return {
      signatures,
      activeSignature,
      activeParameter: takesMore
        ? Math.min(activeParameter, activeParams.length - 1)
        : activeParameter,
    };
  }

  private pushBuiltinSignatures(
    specs: readonly BuiltinMemberSpec[],
    name: string,
    out: SignatureInformation[],
  ): void {
    for (const s of specs) {
      if (s.kind !== "method" || s.name !== name) continue;
      const params: SignatureParameter[] = s.params.map((p) => ({
        label: `${p.type} ${p.name}`,
        name: p.name,
        typeName: p.type,
      }));
      const doc = s.docKey ? SYMBOL_DOCS_DE[s.docKey] : undefined;
      out.push({
        label: `${s.returnType} ${s.name}(${params.map((p) => p.label).join(", ")})`,
        parameters: params,
        ...(doc !== undefined ? { documentationDe: doc } : {}),
      });
    }
  }

  private pushClassMethodSignatures(
    model: SemanticModel,
    cls: ClassSymbol,
    methodName: string,
    receiver: ClassType | undefined,
    staticFilter: boolean | null,
    out: SignatureInformation[],
    seenKeys = new Set<string>(),
  ): void {
    const visited = new Set<string>();
    const queue: ClassSymbol[] = [cls];

    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (visited.has(cur.name)) continue;
      visited.add(cur.name);
      const subst = typeArgsFor(model, receiver, cur);

      for (const m of cur.methods) {
        if (m.name !== methodName) continue;
        if (staticFilter !== null && m.isStatic !== staticFilter) continue;
        // Only the interface itself has its `static` methods.
        if (m.isStatic && cur.isInterface && cur !== cls) continue;
        const key = `${m.name}(${m.params.map((p) => typeToString(p.type)).join(",")})`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);

        const params = m.params.map((_, i) => parameterOf(m, i, subst));
        const doc = SYMBOL_DOCS_DE[docKeyOf(model, cur.name, m.name)];
        out.push({
          label: formatMethodSignature(m, subst),
          parameters: params,
          ...(doc !== undefined ? { documentationDe: doc } : {}),
        });
      }

      for (const name of [cur.superClassName, ...cur.interfaceNames]) {
        const sup = name === null ? undefined : model.classes.get(name);
        if (sup) queue.push(sup);
      }
    }
  }

  // -------------------------------------------------------------------------
  // 5. Deterministic Quick Fixes
  // -------------------------------------------------------------------------

  getQuickFixes(
    uri: FileUri,
    source: string,
    diagnostics: readonly Diagnostic[],
    options: LspDocumentOptions = {},
  ): readonly QuickFix[] {
    const fixes: QuickFix[] = [];
    const seenIds = new Set<string>();
    const pushFix = (fix: QuickFix) => {
      if (seenIds.has(fix.id)) return;
      seenIds.add(fix.id);
      fixes.push(fix);
    };

    let analyzed: { readonly model: SemanticModel; readonly root: SyntaxNode } | null = null;
    const ensureAnalyzed = () => {
      if (analyzed === null) {
        analyzed = this.analyzeDocument(uri, source, options);
      }
      return analyzed;
    };

    for (const diag of diagnostics) {
      if (diag.uri !== uri) continue;

      // Include any QuickFixes already attached by lexer/parser (e.g. J001, J002, J019)
      for (const existing of diag.quickFixes) {
        pushFix(existing);
      }

      // 1. `J005`: String `==` / `!=` -> `.equals(...)` / `!.equals(...)`
      if (diag.code === "J005") {
        const { root } = ensureAnalyzed();
        let binNode: SyntaxNode | null = null;
        walkCst(root, (n) => {
          if (
            n.kind === SyntaxKind.BinaryExpr &&
            n.span.from <= diag.span.from &&
            n.span.to >= diag.span.to
          ) {
            if (
              binNode === null ||
              n.span.to - n.span.from <= binNode.span.to - binNode.span.from
            ) {
              binNode = n;
            }
          }
        });

        if (binNode !== null) {
          const bNode = binNode as SyntaxNode;
          const children = bNode.children();
          const eqTok =
            findDirectToken(bNode, TokenKind.EqEq) ??
            findDirectToken(bNode, TokenKind.BangEq);
          if (children.length >= 2 && eqTok !== null) {
            const lhsText = source.slice(children[0]!.span.from, children[0]!.span.to).trim();
            const rhsText = source.slice(children[1]!.span.from, children[1]!.span.to).trim();
            const isNeq = eqTok.kind === TokenKind.BangEq;
            const needsParens =
              children[0]!.kind === SyntaxKind.BinaryExpr ||
              children[0]!.kind === SyntaxKind.TernaryExpr ||
              children[0]!.kind === SyntaxKind.CastExpr;
            const lhsSafe = needsParens ? `(${lhsText})` : lhsText;
            const replacement = isNeq
              ? `!${lhsSafe}.equals(${rhsText})`
              : `${lhsSafe}.equals(${rhsText})`;

            pushFix({
              id: `fix_j005_${bNode.span.from}_${bNode.span.to}`,
              title: `Durch '${replacement}' ersetzen`,
              kind: "quickfix",
              isPreferred: true,
              examAllowed: true,
              edits: [{ uri, span: bNode.span, newText: replacement }],
              cursorAfterOffset: bNode.span.from + replacement.length,
            });
          }
        }
      }

      // 2. Missing semicolon (`J001` or `J101` when semicolon missing)
      if (
        (diag.code === "J001" || diag.code === "J101") &&
        diag.quickFixes.length === 0 &&
        (diag.headline.includes("Semikolon") || diag.message.includes(";"))
      ) {
        const insertSpan: TextSpan = { from: diag.span.from, to: diag.span.from };
        pushFix({
          id: `fix_semi_${diag.span.from}`,
          title: "Fehlendes Semikolon ';' einfügen",
          kind: "quickfix",
          isPreferred: true,
          examAllowed: true,
          edits: [{ uri, span: insertSpan, newText: ";" }],
          cursorAfterOffset: diag.span.from + 1,
        });
      }

      // 3. `J202` (`UNRESOLVED_SYMBOL`): Levenshtein typo suggestion
      if (diag.code === "J202" || diag.category === "UNRESOLVED_SYMBOL") {
        const unknownName = source.slice(diag.span.from, diag.span.to).trim();
        if (unknownName.length > 0 && [...unknownName].every(isIdentChar)) {
          const candidates = this.getCompletions(uri, source, diag.span.to, options);
          let bestCandidate: string | null = null;
          let bestDist = Infinity;
          let bestSharedEnds = 0;
          const maxAllowedDist = unknownName.length <= 4 ? 1 : unknownName.length <= 8 ? 2 : 3;

          for (const item of candidates) {
            if (item.kind === "keyword" || item.label === unknownName) continue;
            const dist = levenshteinDistance(
              unknownName.toLowerCase(),
              item.label.toLowerCase(),
            );
            if (dist === 0 || dist > maxAllowedDist || dist > bestDist) continue;
            // Equally close names: "prinf" keeps more of its letters in "printf" than in "print".
            const sharedEnds = countSharedEnds(unknownName, item.label);
            if (dist < bestDist || sharedEnds > bestSharedEnds) {
              bestDist = dist;
              bestSharedEnds = sharedEnds;
              bestCandidate = item.label;
            }
          }

          if (bestCandidate !== null) {
            pushFix({
              id: `fix_typo_${diag.span.from}_${bestCandidate}`,
              title: `Meintest du '${bestCandidate}'?`,
              kind: "quickfix",
              isPreferred: true,
              examAllowed: true,
              edits: [{ uri, span: diag.span, newText: bestCandidate }],
              cursorAfterOffset: diag.span.from + bestCandidate.length,
            });
          }
        }
      }
    }

    return fixes;
  }

  // -------------------------------------------------------------------------
  // 6. Inlay Hints
  // -------------------------------------------------------------------------

  getInlayHints(
    uri: FileUri,
    source: string,
    options: LspDocumentOptions = {},
  ): readonly InlayHint[] {
    const { model, root } = this.analyzeDocument(uri, source, options);
    const hints: InlayHint[] = [];

    walkCst(root, (node) => {
      // A) Inferred type hints for `var x = ...`
      if (node.kind === SyntaxKind.LocalVarDeclStmt) {
        const typeNode = node
          .children()
          .find(
            (c) =>
              c.kind === SyntaxKind.TypeReference ||
              c.kind === SyntaxKind.PrimitiveType ||
              c.kind === SyntaxKind.ArrayType,
          );
        if (typeNode !== undefined && typeNode.text().trim() === "var") {
          for (const decl of node.children()) {
            if (decl.kind !== SyntaxKind.VariableDeclarator) continue;
            const nameTok = findDirectToken(decl, TokenKind.Identifier);
            if (!nameTok) continue;
            const sym = model.resolvedSymbols.get(model.nodeKey(uri, decl.id));
            let inferredType: JavaType | undefined =
              sym?.kind === "local" ? sym.symbol.type : undefined;
            if (!inferredType || inferredType.kind === "error") {
              const initNode = decl.children()[0];
              if (initNode) {
                inferredType = model.exprTypes.get(model.nodeKey(uri, initNode.id));
              }
            }
            if (inferredType && inferredType.kind !== "error") {
              hints.push({
                offset: nameTok.span.to,
                label: `: ${formatJavaType(inferredType)}`,
                kind: "type",
              });
            }
          }
        }
      }

      // B) Parameter-name hints on multi-argument calls (`>= 2` arguments)
      if (node.kind === SyntaxKind.CallExpr || node.kind === SyntaxKind.NewExpr) {
        const argList = node.children().find((c) => c.kind === SyntaxKind.ArgumentList);
        if (!argList) return;
        const args = argList.children();
        if (args.length < 2) return;

        const sym = model.resolvedSymbols.get(model.nodeKey(uri, node.id));
        let paramNames: readonly string[] | null = null;

        if (sym?.kind === "method") {
          paramNames = sym.symbol.params.map((p) => p.name);
        } else if (sym?.kind === "constructor") {
          paramNames = sym.symbol.params.map((p) => p.name);
        } else if (sym?.kind === "builtin_call") {
          paramNames = getBuiltinParamNames(sym.builtin, args.length);
        }

        if (paramNames === null) return;
        const count = Math.min(args.length, paramNames.length);
        for (let i = 0; i < count; i++) {
          const arg = args[i]!;
          const pName = paramNames[i]!;
          // Skip redundant hint when argument is already an identifier with the same name
          if (arg.kind === SyntaxKind.IdentifierExpr && arg.text().trim() === pName) {
            continue;
          }
          hints.push({
            offset: arg.span.from,
            label: `${pName}:`,
            kind: "parameter",
          });
        }
      }
    });

    hints.sort((a, b) => a.offset - b.offset);
    return hints;
  }
}

function getBuiltinParamNames(builtin: string, argc: number): readonly string[] | null {
  switch (builtin) {
    case "String.substring2":
      return ["beginIndex", "endIndex"];
    case "Wrapper.compare":
      return ["x", "y"];
    case "String.indexOf2":
    case "String.lastIndexOf":
      return ["str", "fromIndex"];
    case "String.indexOfChar":
    case "String.lastIndexOfChar":
      return ["ch", "fromIndex"];
    case "String.split":
      return ["regex", "limit"];
    case "String.replace":
      return ["target", "replacement"];
    case "String.replaceChar":
      return ["oldChar", "newChar"];
    case "Math.min":
    case "Math.max":
    case "Wrapper.sum":
      return ["a", "b"];
    case "Math.pow":
      return ["base", "exponent"];
    default:
      return argc >= 2 ? null : null;
  }
}

function sortCompletions(items: CompletionItem[]): readonly CompletionItem[] {
  return items.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.label.localeCompare(b.label);
  });
}

/** Apply a `QuickFix`'s edits for `uri` to `source` in reverse offset order. */
export function applyQuickFixToSource(
  source: string,
  uri: FileUri,
  fix: QuickFix,
): string {
  const edits = fix.edits
    .filter((e) => e.uri === uri)
    .slice()
    .sort((a, b) => b.span.from - a.span.from);
  let out = source;
  for (const edit of edits) {
    out = out.slice(0, edit.span.from) + edit.newText + out.slice(edit.span.to);
  }
  return out;
}

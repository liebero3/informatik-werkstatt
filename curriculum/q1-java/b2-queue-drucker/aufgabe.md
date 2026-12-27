# Drucker-Warteschlange

Ein Drucker im Computerraum arbeitet Aufträge in der Reihenfolge ab, in der sie ankommen. Die Klasse `DruckerWarteschlange` verwaltet die Dateinamen in einer `Queue<String>` und zählt die wartenden Aufträge im Attribut `anzahl`.

1. Implementiere `auftragHinzufuegen(String dateiname)`. Die Methode hängt den Auftrag hinten an und erhöht `anzahl`. Ist der Dateiname `null` oder leer, passiert nichts.
2. Implementiere `naechsterAuftrag()`. Die Methode entfernt den ältesten Auftrag, passt `anzahl` an und gibt den Dateinamen zurück. Ist die Warteschlange leer, gibt sie `null` zurück.
3. Prüfe deine Lösung mit den JUnit-Tests.

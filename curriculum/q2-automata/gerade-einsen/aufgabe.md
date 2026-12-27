# Gerade Anzahl Einsen

Gesucht ist ein deterministischer endlicher Automat (DEA) über dem Alphabet {0, 1}. Er akzeptiert genau die Wörter, in denen die Anzahl der Einsen gerade ist.

Beispiele: `11` und `0101` werden akzeptiert, `1` und `100` werden abgelehnt.

1. Überlege, was sich der Automat in den Zuständen `q0` und `q1` jeweils merken soll.
2. Ergänze die fehlenden Übergänge, sodass es in jedem Zustand für jedes Zeichen genau einen Übergang gibt.
3. Lege fest, welche Zustände Endzustände sind. Denke dabei auch an das leere Wort.
4. Teste deinen Automaten mit den Beispielen und mit eigenen Wörtern.

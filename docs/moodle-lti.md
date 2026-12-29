# Moodle mit der Werkstatt verbinden (LTI)

Mit dieser Verbindung öffnen Lernende die Werkstatt direkt aus einem Moodle-Kurs, ohne sich noch einmal anzumelden. Sie wird einmal eingerichtet, danach können Lehrkräfte in ihren Kursen Aktivitäten vom Typ „Externes Tool“ anlegen.

Nötig sind:

- Zugang zum Server, auf dem die Werkstatt läuft, mit einem Terminal
- Administrationsrechte in Moodle
- eine laufende Werkstatt mit öffentlicher https-Adresse (Vorlagen in [`deploy/`](../deploy/env.example))

In dieser Anleitung steht `https://ide.example.org` für die Werkstatt und `https://moodle.example.org` für Moodle. Die Feldnamen in Moodle sind auf Deutsch und in Klammern auf Englisch angegeben; je nach Moodle-Version heißen sie etwas anders.

## LTI 1.3 oder LTI 1.1?

LTI 1.3 ist die richtige Wahl für neue Installationen. LTI 1.1 ist nur für ältere Moodle-Versionen gedacht und ab Werk ausgeschaltet.

Beide Arten führen eigene Konten. Wer später von 1.1 auf 1.3 wechselt, sorgt dafür, dass alle neue Konten bekommen und ihre bisherigen Arbeiten dort nicht sehen.

## Der Befehl auf dem Server

Plattformen werden mit einem Befehl auf dem Server verwaltet. Im Browser gibt es dafür absichtlich keine Seite. Der Befehl darf laufen, während die Werkstatt benutzt wird, und Änderungen gelten sofort ab dem nächsten Start aus Moodle.

Mit Docker, im Ordner `deploy/`:

```bash
docker compose exec informatik-werkstatt node apps/backend/dist/lti-admin.js --help
```

Ohne Docker, im Hauptordner des Projekts und mit dem Benutzerkonto, unter dem der Server läuft:

```bash
node --env-file=deploy/.env apps/backend/dist/lti-admin.js --help
```

In den folgenden Schritten steht `lti-admin` als Abkürzung für diesen Aufruf. Mit Docker lässt sie sich so anlegen (gilt bis zum Schließen des Terminals):

```bash
alias lti-admin='docker compose exec informatik-werkstatt node apps/backend/dist/lti-admin.js'
```

## Einrichten mit LTI 1.3

Moodle und die Werkstatt brauchen Angaben voneinander. Deshalb kommt erst Moodle an die Reihe, dann der Server.

### 1. Adressen der Werkstatt anzeigen

```bash
lti-admin moodle-values
```

Der Befehl zeigt die Adressen mit dem Namen des eigenen Servers an, zum Beispiel:

| Feld in Moodle | Wert |
| :--- | :--- |
| Tool-URL (Tool URL) | `https://ide.example.org/dock/lti13/launch` |
| LTI-Version (LTI version) | LTI 1.3 |
| Art des Schlüssels (Public key type) | Keyset URL |
| Schlüsseladresse (Public keyset) | `https://ide.example.org/.well-known/jwks.json` |
| Login-Adresse (Initiate login URL) | `https://ide.example.org/dock/lti13/login` |
| Weiterleitungsadresse (Redirection URI(s)) | `https://ide.example.org/dock/lti13/launch` |

### 2. Tool in Moodle anlegen

1. In Moodle: Website-Administration → Plugins → Aktivitäten → Externes Tool → Tools verwalten (Manage tools) → Tool manuell konfigurieren (configure a tool manually).
2. Einen Namen vergeben, zum Beispiel „Informatik-Werkstatt“, und die Werte aus Schritt 1 eintragen.
3. Bei der Verwendung (Tool configuration usage) einstellen, dass das Tool in der Aktivitätenauswahl erscheint.
4. Als Startcontainer (Default launch container) „Neues Fenster“ wählen. Eingebettet geht es auch, siehe [Werkstatt in die Moodle-Seite einbetten](#werkstatt-in-die-moodle-seite-einbetten).
5. Unter Datenschutz (Privacy) festlegen, ob Moodle Namen und E-Mail-Adressen weitergibt. Ohne Namen erscheint in der Werkstatt nur eine Kennung. Sollen Prüfungspunkte ins Moodle-Bewertungsbuch zurückfließen, bei Diensten (Services) „IMS LTI Assignment and Grade Services“ auf „Diesen Dienst für Bewertungs- und Spaltensynchronisation verwenden“ stellen und „Bewertungen vom Tool akzeptieren“ erlauben. Unbenotete Aktivitäten senden nichts und zeigen keine Warnung.
6. Speichern.

### 3. Angaben aus Moodle ablesen

Auf der Kachel des neuen Tools öffnet das Lupen- oder Listensymbol die Konfigurationsdetails (View configuration details). Gebraucht werden:

- Plattform-ID (Platform ID), das ist die Adresse von Moodle
- Client-ID
- Deployment-ID

### 4. Plattform auf dem Server eintragen

```bash
lti-admin add --version 1.3 --name "Schulmoodle" \
  --url https://moodle.example.org \
  --client-id AbCdEf123456789 \
  --deployment-id 1
```

Bei `--url` steht die Plattform-ID aus Schritt 3. Die Adressen für Anmeldung, Schlüssel und Token (Authentication request URL, Public keyset URL, Access token URL) leitet der Befehl daraus ab. Weichen sie von den Angaben in Moodle ab, lassen sie sich mit `--auth-url`, `--jwks-url` und `--token-url` einzeln setzen.

Meldet der Befehl am Ende „Achtung“ oder „Hinweis“, fehlt noch eine Einstellung in der `.env`.

### 5. Ausprobieren

In einem Moodle-Kurs eine Aktivität „Externes Tool“ mit der Werkstatt anlegen und öffnen. Danach zeigt `lti-admin list` bei „Zuletzt benutzt“ einen Zeitpunkt (Weltzeit).

## Einrichten mit LTI 1.1

1. In der `.env` des Servers `OIDE_DOCK_LTI11=1` setzen und prüfen, dass `OIDE_AGENT_TOKEN_MASTER_KEY` einen eigenen Wert hat. Dann die Änderung übernehmen, mit Docker durch `docker compose up -d` (`restart` genügt nicht, es behält die alten Werte).
2. Plattform eintragen. Den Anwenderschlüssel darf man frei wählen, er ist nicht geheim:

   ```bash
   lti-admin add --version 1.1 --name "Schulmoodle" \
     --url https://moodle.example.org \
     --consumer-key werkstatt \
     --generate-secret
   ```

3. Der Befehl zeigt ein Geheimnis an, und zwar **nur dieses eine Mal**. Das Terminal also offen lassen, bis es in Moodle eingetragen ist, und es nicht per E-Mail verschicken.
4. In Moodle ein Tool anlegen wie oben in Schritt 2, aber mit diesen Werten:

   | Feld in Moodle | Wert |
   | :--- | :--- |
   | Tool-URL (Tool URL) | `https://ide.example.org/dock/lti11/launch` |
   | LTI-Version (LTI version) | LTI 1.0/1.1 |
   | Anwenderschlüssel (Consumer key) | der Wert von `--consumer-key` |
   | Geheimnis (Shared secret) | das angezeigte Geheimnis |

5. In einem Kurs ausprobieren.

Ist das Geheimnis verloren gegangen, erzeugt `lti-admin update <Nummer> --generate-secret` ein neues. Das alte gilt ab dann nicht mehr, das neue muss in Moodle eingetragen werden.

### Ein vorhandenes Geheimnis übernehmen

Der Befehl liest es aus einer Datei. Mit Docker geht das über eine Umleitung, dabei ist `-T` nötig:

```bash
docker compose exec -T informatik-werkstatt node apps/backend/dist/lti-admin.js \
  update 1 --secret-file - < geheimnis.txt
```

Ohne Docker genügt `--secret-file geheimnis.txt`. Die Datei danach löschen. Als normale Angabe in der Befehlszeile nimmt der Befehl kein Geheimnis an, weil es dort im Verlauf des Terminals und in der Prozessliste stehen würde.

### Wie das Geheimnis gespeichert wird

In der Datenbank liegt es verschlüsselt, der Schlüssel dazu wird aus `OIDE_AGENT_TOKEN_MASTER_KEY` gebildet. Daraus folgt:

- `lti-admin list` zeigt nur „gesetzt“, nie das Geheimnis selbst.
- Steht dort „noch unverschlüsselt“, stammt der Eintrag aus der Zeit davor. Das nächste `update` verschlüsselt ihn.
- Zu einer Sicherung der Datenbank gehört auch die `.env`, getrennt und sicher aufbewahrt.
- Ändert sich `OIDE_AGENT_TOKEN_MASTER_KEY`, muss das Geheimnis neu gesetzt werden. `list` meldet dann „nicht mehr lesbar“.

LTI 1.3 braucht kein gemeinsames Geheimnis.

## Ansehen, ändern, ausschalten

```bash
lti-admin list
lti-admin update 1 --name "Moodle der Schule"
lti-admin update 1 --client-id NeueId --deployment-id 2
lti-admin disable 1
lti-admin enable 1
```

`update` ändert nur, was angegeben ist. Wurde das Tool in Moodle gelöscht und neu angelegt, hat es eine neue Client-ID und Deployment-ID; beide gehören dann mit `update` eingetragen. Adressen, die mit `--auth-url` oder `--jwks-url` selbst gesetzt wurden, bleiben auch bei einer neuen `--url` erhalten.

Vorsicht bei `update` mit `--url`: Die Konten der Lernenden hängen an der Moodle-Adresse. Gibt es schon welche, ändert der Befehl zunächst nichts und nennt ihre Zahl. Erst mit `--confirm-new-accounts` gilt die neue Adresse, und alle bekommen ein neues Konto.

`disable` lehnt neue Starts ab. Wer schon angemeldet ist, bleibt es bis zum Ende der Sitzung. Löschen kann der Befehl nicht, weil daran die Zuordnung der Kurse und Aufgaben hängt.

## Lehrkräfte

Wer in Moodle Trainer/in eines Kurses ist, wird in der Werkstatt Lehrkraft in genau diesem Kurs. Das Cockpit für Lehrkräfte bleibt aber zu, denn die Rolle an der Schule vergibt nur die Schulanmeldung (Einstellungen `OIDE_OIDC_…` in der `.env`), niemals Moodle.

Es zählt nur die Rolle im Kurs. Wer an der Schule Lehrkraft ist, in einem Moodle-Kurs aber als Teilnehmer/in eingeschrieben, ist auch in der Werkstatt dort Lernende/r. Schickt Moodle gar keine Kursrolle mit, etwa bei der Website-Administration ohne Einschreibung, öffnet sich die Werkstatt trotzdem: beim ersten Mal ohne besondere Rechte, sonst mit der Rolle, die in diesem Kurs schon eingetragen ist.

Damit eine Lehrkraft aus Moodle heraus mit ihrem Konto der Schulanmeldung arbeitet, kann man die Konten über die E-Mail-Adresse verknüpfen:

```bash
lti-admin update 1 --link-accounts on
```

Verknüpft wird beim ersten Start aus Moodle, und nur, wenn genau ein Konto der Schulanmeldung diese Adresse hat und kein anderer Moodle-Zugang sie schon benutzt. Im Zweifel entsteht ein eigenes Konto. Lehrkräfte melden sich deshalb zuerst einmal direkt in der Werkstatt an. Moodle muss die E-Mail-Adresse weitergeben. Wer die Werkstatt schon einmal aus Moodle geöffnet hat, behält das dabei angelegte getrennte Konto; am besten also vor dem ersten Einsatz einschalten.

**Nur einschalten, wenn weder in Moodle noch in der Schulanmeldung jemand die eigene E-Mail-Adresse ändern kann.** Sonst könnte sich jemand mit der Adresse einer Lehrkraft deren Konto verschaffen.

Ausschalten verhindert nur neue Verknüpfungen, bestehende bleiben. Lösen lassen sie sich danach mit `unlink`:

```bash
lti-admin update 1 --link-accounts off
lti-admin unlink 1
```

`unlink` trennt alle Konten dieser Plattform von der Schulanmeldung und beendet ihre aus Moodle gestarteten Sitzungen, also besser nicht während des Unterrichts. Arbeiten gehen nicht verloren: Sie bleiben im Konto der Schulanmeldung und sind nach einer Anmeldung direkt in der Werkstatt wieder da. Beim nächsten Start aus Moodle entsteht ein eigenes, leeres Konto. Gesperrte Konten bleiben verknüpft, damit niemand eine Sperre umgeht. Gibt es für dieselbe Moodle-Adresse weitere Plattformen mit eingeschaltetem Verknüpfen, nennt der Befehl sie; dort muss es zuerst ebenfalls aus sein.

Agent-Schlüssel, die mit einem der Konten angelegt wurden, gelten nach `unlink` weiter. Der Befehl zählt die aktiven auf. Bitte mit den Lehrkräften prüfen, ob alle bekannt sind, und unbekannte widerrufen.

## Werkstatt in die Moodle-Seite einbetten

Der Browser zeigt die Werkstatt nur dann innerhalb einer Moodle-Seite, wenn die Werkstatt das für diese Adresse erlaubt. In der `.env`:

```bash
OIDE_LMS_ORIGINS=https://moodle.example.org
```

Gemeint ist die Adresse ohne Unterordner. Danach die Änderung übernehmen, mit Docker durch `docker compose up -d`, sonst durch einen Neustart des Servers. In einem neuen Fenster funktioniert der Start ohne diese Einstellung.

## Prüfungen aus Moodle starten und Punkte zurückgeben

Eine Moodle-Aktivität „Externes Tool“ kann direkt auf eine Prüfung zeigen. Dafür entweder bei den benutzerdefinierten Parametern (Custom parameters) die Kennung der Prüfung eintragen:

```text
exam_slug=q1/klausur-1
```

oder eine verknüpfte Kursaufgabe über `assignment_slug=…` (bzw. denselben Titel) angeben.

- **Lernende** landen direkt auf der Startcode-Ansicht und müssen nur noch den vierstelligen Startcode eingeben.
- **Lehrkräfte** landen direkt in der Prüfungssteuerung mit Startcode, Lebenszyklus, Abgaben und Punkte-Freigabe.
- **Bewertungsbuch (LTI 1.1 Outcomes & LTI 1.3 AGS):** Punkte werden niemals ungefragt gesendet. Erst wenn die Lehrkraft Ergebnisse freigibt, legt die Werkstatt Einträge in `lms_grade_outbox` an, überträgt sie an Moodle und wiederholt vorübergehende Fehler automatisch. Fehlgeschlagene Übertragungen bleiben mit Ursache sichtbar und lassen sich einzeln oder gesammelt erneut senden.
- **Unbenotete Aktivitäten:** Wenn in Moodle keine Bewertung eingerichtet ist, sendet die Werkstatt nichts und zeigt keine Warnung.

## Geräte, die mehrere Personen benutzen

Öffnen Lernende die Werkstatt auf Klassen-iPads oder in einem Computerraum aus Moodle, soll dort nichts zurückbleiben. Dafür in Moodle bei den benutzerdefinierten Parametern (Custom parameters) diese Zeile eintragen:

```text
shared_device=true
```

In den Einstellungen des Tools gilt sie für alle Starts, in einer einzelnen Aktivität nur dort. Die Werkstatt speichert dann nichts im Browser und zeigt „iPad leeren“ an. Ungespeicherter Text ist auf diesen Geräten nach dem Schließen der Seite verloren, zum Beispiel wenn das WLAN ausgefallen war. Ohne die Zeile bewahrt der Browser solchen Text bis zum nächsten Öffnen auf.

Von Moodle selbst meldet die Werkstatt niemanden ab. Das müssen die Lernenden dort tun. Auch wer sich vorher im selben Browser über „Schul-Login“ ohne das Häkchen „Gemeinsames Gerät“ angemeldet hat, bleibt in der Werkstatt angemeldet, bis jemand dort auf „Abmelden“ klickt.

## Wenn der Start nicht klappt

Statt der Werkstatt erscheint dann eine kurze technische Meldung mit einem `code`:

| `code` | Ursache und Abhilfe |
| :--- | :--- |
| `unknown_lti_platform` | Plattform fehlt oder ist ausgeschaltet, oder `--url` oder `--client-id` stimmen nicht genau mit Moodle überein. Mit `list` vergleichen. |
| `invalid_deployment_id` | Die Deployment-ID ist eine andere als in Moodle. Mit `update` berichtigen. |
| `invalid_id_token` | Die Werkstatt kann die Schlüsseladresse von Moodle nicht abrufen oder die Uhr eines Servers geht falsch. |
| `invalid_or_replayed_state` | Die Seite wurde neu geladen oder der Start hat länger als zwei Minuten gedauert. Aus Moodle neu öffnen. |
| `account_locked` | Das Konto in der Werkstatt ist gesperrt. Nach dem Entsperren klappt der Start wieder mit demselben Konto. |
| `unknown_lti11_consumer` | Der Anwenderschlüssel ist unbekannt oder die Plattform ausgeschaltet. |
| `invalid_oauth_signature` | Das Geheimnis in Moodle ist ein anderes, die Tool-URL beginnt nicht mit `https://` oder die Uhr eines Servers geht mehr als fünf Minuten falsch. |
| `replayed_oauth_nonce` | Derselbe Start wurde zweimal gesendet, zum Beispiel durch Neuladen der Seite. Aus Moodle neu öffnen. |
| `misconfigured_lti_platform` | Eine Angabe fehlt oder ist nicht mehr lesbar. `list` zeigt, welche. |
| `not_found` | Diese LTI-Version ist auf dem Server ausgeschaltet (`OIDE_DOCKS`, `OIDE_DOCK_LTI11`), oder Moodle ruft eine andere Adresse auf als in `OIDE_IDE_HOST` steht. |

# Aktivste Accounts

InstaHub möchte wissen, wie viele Beiträge jeder Account veröffentlicht hat. Die Tabelle `users` enthält die Accounts, die Tabelle `posts` die Beiträge. `posts.user_id` verweist auf `users.id`.

Schreibe eine Abfrage mit diesen Eigenschaften:

- Sie gibt die Spalten `username` und `post_count` (Anzahl der Beiträge) aus.
- Auch Accounts ohne Beiträge erscheinen, und zwar mit der Anzahl 0.
- Der Account mit den meisten Beiträgen steht oben.
- Accounts mit gleich vielen Beiträgen sind alphabetisch nach `username` sortiert.

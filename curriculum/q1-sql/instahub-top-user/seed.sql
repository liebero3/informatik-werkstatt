CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL
);

CREATE TABLE posts (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  caption TEXT NOT NULL,
  likes INTEGER NOT NULL DEFAULT 0
);

-- Two accounts share the same number of posts, and neither the ids nor the usernames follow the
-- expected order. Sorting by the wrong column or in the wrong direction gives a different result.
INSERT INTO users (id, username, display_name) VALUES
  (1, 'linus_dev', 'Linus D.'),
  (2, 'ada_code', 'Ada L.'),
  (3, 'alan_t', 'Alan T.'),
  (4, 'grace_h', 'Grace H.');

INSERT INTO posts (id, user_id, caption, likes) VALUES
  (101, 4, 'Erster Compiler läuft fehlerfrei', 64),
  (102, 4, 'Motte im Relais gefunden', 77),
  (103, 4, 'Debug-Notizen aus dem Unterricht', 19),
  (104, 2, 'Analytische Maschine im Labor', 42),
  (105, 2, 'Erster Algorithmus dokumentiert', 58),
  (106, 1, 'Neuer Kernel kompiliert', 31),
  (107, 1, 'Patch aus der Informatik-AG', 23);

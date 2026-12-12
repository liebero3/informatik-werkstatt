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

INSERT INTO users (id, username, display_name) VALUES
  (1, 'ada_code', 'Ada L.'),
  (2, 'alan_t', 'Alan T.'),
  (3, 'grace_h', 'Grace H.'),
  (4, 'linus_dev', 'Linus D.');

INSERT INTO posts (id, user_id, caption, likes) VALUES
  (101, 1, 'Analytische Maschine im Labor', 42),
  (102, 1, 'Erster Algorithmus dokumentiert', 58),
  (103, 1, 'Debug-Notizen aus dem Unterricht', 19),
  (104, 2, 'Enigma-Analyse abgeschlossen', 77),
  (105, 2, 'Turing-Test Diskussion in Q2', 31),
  (106, 3, 'Erster Compiler läuft fehlerfrei', 64);

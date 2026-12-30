/**
 * Built-in school SQL sample datasets shared across the server SQLite lockdown
 * worker and the client-side SQLite-WASM adapter (`OIDE_STATIC_MODE=1`).
 *
 * Pure strings with zero Node/DOM dependencies.
 */

export type BuiltInSqlDatasetId = "instahub";

export interface BuiltInSqlDataset {
  readonly id: BuiltInSqlDatasetId;
  readonly labelDe: string;
  readonly descriptionDe: string;
  readonly seedSql: string;
}

/**
 * Built-in Q1 school sample database ("instahub") with normalized relational tables
 * (`users`, `posts`, `likes`, `follows`) and foreign keys for ER diagram & QueryStepper exploration.
 * Two gaps are deliberate, because tasks compare LEFT JOIN with JOIN on them: post 106 has no likes
 * (starter task) and `konrad_z` has no posts (curriculum task `q1-sql/instahub-top-user`).
 */
export const INSTAHUB_SEED_SQL = `
CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  grade_level TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE posts (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL,
  caption TEXT NOT NULL,
  topic TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE TABLE likes (
  user_id INTEGER NOT NULL,
  post_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, post_id),
  FOREIGN KEY (user_id) REFERENCES users(id),
  FOREIGN KEY (post_id) REFERENCES posts(id)
);

CREATE TABLE follows (
  follower_id INTEGER NOT NULL,
  followee_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (follower_id, followee_id),
  FOREIGN KEY (follower_id) REFERENCES users(id),
  FOREIGN KEY (followee_id) REFERENCES users(id)
);

INSERT INTO users (id, username, display_name, grade_level, created_at) VALUES
  (1, 'ada_l', 'Ada Lovelace', 'Q1', '2026-09-01'),
  (2, 'alan_t', 'Alan Turing', 'Q1', '2026-09-02'),
  (3, 'grace_h', 'Grace Hopper', 'Q2', '2026-09-03'),
  (4, 'konrad_z', 'Konrad Zuse', 'EF', '2026-09-04'),
  (5, 'margaret_h', 'Margaret Hamilton', 'Q1', '2026-09-05'),
  (6, 'katherine_j', 'Katherine Johnson', 'Q1', '2026-09-06'),
  (7, 'hedy_l', 'Hedy Lamarr', 'EF', '2026-09-07');

INSERT INTO posts (id, user_id, caption, topic, created_at) VALUES
  (101, 1, 'Erste SQL-Abfrage mit JOIN läuft!', 'SQL', '2026-09-10'),
  (102, 2, 'Endliche Automaten und Turingmaschinen', 'Automaten', '2026-09-11'),
  (103, 1, 'Normalisierung bis zur 3. Normalform erklärt', 'SQL', '2026-09-12'),
  (104, 3, 'Compilerbau ohne Bugs', 'Java', '2026-09-13'),
  (105, 5, 'Apollo-Software und Fehlertoleranz', 'Softwaretechnik', '2026-09-14'),
  (106, 6, 'Flugbahnen von Hand nachgerechnet', 'Algorithmen', '2026-09-15'),
  (107, 7, 'Frequenzsprung: Funk ohne Störung', 'Technik', '2026-09-16');

INSERT INTO likes (user_id, post_id, created_at) VALUES
  (2, 101, '2026-09-10'),
  (3, 101, '2026-09-10'),
  (5, 101, '2026-09-11'),
  (1, 102, '2026-09-11'),
  (4, 102, '2026-09-12'),
  (2, 103, '2026-09-12'),
  (1, 104, '2026-09-13'),
  (2, 104, '2026-09-13'),
  (3, 105, '2026-09-14'),
  (1, 107, '2026-09-16'),
  (5, 107, '2026-09-17');

INSERT INTO follows (follower_id, followee_id, created_at) VALUES
  (1, 2, '2026-09-05'),
  (1, 3, '2026-09-05'),
  (2, 1, '2026-09-06'),
  (3, 1, '2026-09-06'),
  (4, 1, '2026-09-07'),
  (5, 1, '2026-09-08'),
  (5, 3, '2026-09-08');
`.trim();

export const BUILT_IN_SQL_DATASETS: Readonly<Record<BuiltInSqlDatasetId, BuiltInSqlDataset>> = {
  instahub: {
    id: "instahub",
    labelDe: "Instahub (Q1 Schuldatenbank)",
    descriptionDe: "Normalisiertes soziales Netzwerk mit users, posts, likes und follows.",
    seedSql: INSTAHUB_SEED_SQL,
  },
};

export function resolveBuiltInDatasetSeedSql(dataset?: BuiltInSqlDatasetId): string {
  return BUILT_IN_SQL_DATASETS[dataset ?? "instahub"].seedSql;
}

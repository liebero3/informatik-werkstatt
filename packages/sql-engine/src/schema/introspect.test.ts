import { describe, expect, it } from "vitest";
import { createSealedQueryExecutor, openSealedMemoryDb } from "../lockdown/sealed-memory-db.js";
import { introspectErSchema } from "./introspect.js";

const INSTAHUB_SCHEMA_SQL = `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    bio TEXT DEFAULT ''
  );

  CREATE TABLE posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    caption TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE ON UPDATE NO ACTION
  );

  CREATE TABLE likes (
    user_id INTEGER NOT NULL,
    post_id INTEGER NOT NULL,
    PRIMARY KEY (user_id, post_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE
  );

  CREATE TABLE follows (
    follower_id INTEGER NOT NULL,
    followee_id INTEGER NOT NULL,
    PRIMARY KEY (follower_id, followee_id),
    FOREIGN KEY (follower_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (followee_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE INDEX idx_posts_user_id ON posts(user_id);
`;

describe("introspectErSchema", () => {
  it("accurately introspects the Q1 instahub database over a sealed memory DB", () => {
    const db = openSealedMemoryDb({ allowReadOnlyPragmas: true });
    try {
      db.exec(INSTAHUB_SCHEMA_SQL);
      const schema = introspectErSchema(createSealedQueryExecutor(db));

      const tableNames = schema.tables.map((t) => t.name);
      expect(tableNames).toEqual(["follows", "likes", "posts", "users"]);
      expect(tableNames.some((n) => n.startsWith("sqlite_"))).toBe(false);

      const users = schema.tables.find((t) => t.name === "users")!;
      expect(users.columns).toEqual([
        { name: "id", type: "INTEGER", notNull: false, primaryKey: true, primaryKeyIndex: 1, defaultValue: null },
        { name: "username", type: "TEXT", notNull: true, primaryKey: false, primaryKeyIndex: 0, defaultValue: null },
        { name: "bio", type: "TEXT", notNull: false, primaryKey: false, primaryKeyIndex: 0, defaultValue: "''" },
      ]);
      expect(users.foreignKeys).toEqual([]);

      const posts = schema.tables.find((t) => t.name === "posts")!;
      expect(posts.foreignKeys).toHaveLength(1);
      expect(posts.foreignKeys[0]).toMatchObject({
        fromColumn: "user_id",
        toTable: "users",
        toColumn: "id",
        onDelete: "CASCADE",
        onUpdate: "NO ACTION",
      });
      expect(posts.indexes.some((idx) => idx.name === "idx_posts_user_id")).toBe(true);

      const likes = schema.tables.find((t) => t.name === "likes")!;
      expect(likes.columns.filter((c) => c.primaryKey).map((c) => c.name)).toEqual([
        "user_id",
        "post_id",
      ]);
      expect(likes.foreignKeys).toHaveLength(2);
      expect(likes.foreignKeys.map((fk) => fk.toTable).sort()).toEqual(["posts", "users"]);

      const follows = schema.tables.find((t) => t.name === "follows")!;
      expect(follows.foreignKeys).toHaveLength(2);
      expect(follows.foreignKeys.every((fk) => fk.toTable === "users" && fk.toColumn === "id")).toBe(true);
    } finally {
      db.close();
    }
  });
});

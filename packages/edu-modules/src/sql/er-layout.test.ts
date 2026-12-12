import { describe, expect, it } from "vitest";
import type { ErSchemaModel } from "@oide/sql-engine/schema";
import { computeErDiagramLayout } from "./er-layout.js";

const INSTAHUB_SCHEMA: ErSchemaModel = {
  tables: [
    {
      name: "follows",
      columns: [
        { name: "follower_id", type: "INTEGER", notNull: true, primaryKey: true, primaryKeyIndex: 1, defaultValue: null },
        { name: "followee_id", type: "INTEGER", notNull: true, primaryKey: true, primaryKeyIndex: 2, defaultValue: null },
        { name: "created_at", type: "TEXT", notNull: true, primaryKey: false, primaryKeyIndex: 0, defaultValue: null },
      ],
      foreignKeys: [
        { id: 0, seq: 0, fromColumn: "follower_id", toTable: "users", toColumn: "id", onDelete: "NO ACTION", onUpdate: "NO ACTION" },
        { id: 1, seq: 0, fromColumn: "followee_id", toTable: "users", toColumn: "id", onDelete: "NO ACTION", onUpdate: "NO ACTION" },
      ],
      indexes: [],
    },
    {
      name: "likes",
      columns: [
        { name: "user_id", type: "INTEGER", notNull: true, primaryKey: true, primaryKeyIndex: 1, defaultValue: null },
        { name: "post_id", type: "INTEGER", notNull: true, primaryKey: true, primaryKeyIndex: 2, defaultValue: null },
      ],
      foreignKeys: [
        { id: 0, seq: 0, fromColumn: "user_id", toTable: "users", toColumn: "id", onDelete: "NO ACTION", onUpdate: "NO ACTION" },
        { id: 1, seq: 0, fromColumn: "post_id", toTable: "posts", toColumn: "id", onDelete: "NO ACTION", onUpdate: "NO ACTION" },
      ],
      indexes: [],
    },
    {
      name: "posts",
      columns: [
        { name: "id", type: "INTEGER", notNull: false, primaryKey: true, primaryKeyIndex: 1, defaultValue: null },
        { name: "user_id", type: "INTEGER", notNull: true, primaryKey: false, primaryKeyIndex: 0, defaultValue: null },
        { name: "caption", type: "TEXT", notNull: true, primaryKey: false, primaryKeyIndex: 0, defaultValue: null },
      ],
      foreignKeys: [
        { id: 0, seq: 0, fromColumn: "user_id", toTable: "users", toColumn: "id", onDelete: "NO ACTION", onUpdate: "NO ACTION" },
      ],
      indexes: [],
    },
    {
      name: "users",
      columns: [
        { name: "id", type: "INTEGER", notNull: false, primaryKey: true, primaryKeyIndex: 1, defaultValue: null },
        { name: "username", type: "TEXT", notNull: true, primaryKey: false, primaryKeyIndex: 0, defaultValue: null },
      ],
      foreignKeys: [],
      indexes: [],
    },
  ],
};

describe("computeErDiagramLayout", () => {
  it("returns a safe empty layout when schema has no tables", () => {
    const layout = computeErDiagramLayout({ tables: [] });
    expect(layout.nodes).toHaveLength(0);
    expect(layout.edges).toHaveLength(0);
    expect(layout.width).toBeGreaterThan(0);
    expect(layout.height).toBeGreaterThan(0);
  });

  it("lays out 4 instahub tables in a non-overlapping 2x2 grid with all 5 FK edges", () => {
    const layout = computeErDiagramLayout(INSTAHUB_SCHEMA);
    expect(layout.nodes).toHaveLength(4);
    expect(layout.edges).toHaveLength(5);

    // Verify no two table cards overlap
    for (let i = 0; i < layout.nodes.length; i += 1) {
      for (let j = i + 1; j < layout.nodes.length; j += 1) {
        const a = layout.nodes[i]!;
        const b = layout.nodes[j]!;
        const overlapsX = a.x < b.x + b.width && a.x + a.width > b.x;
        const overlapsY = a.y < b.y + b.height && a.y + a.height > b.y;
        expect(overlapsX && overlapsY).toBe(false);
      }
    }

    // Verify FK columns are flagged on the table nodes
    const postsNode = layout.nodes.find((n) => n.table.name === "posts");
    expect(postsNode?.columns.find((c) => c.column.name === "user_id")?.isForeignKey).toBe(true);
    expect(postsNode?.columns.find((c) => c.column.name === "caption")?.isForeignKey).toBe(false);

    // Verify parallel edges from follows -> users have distinct SVG paths
    const followEdges = layout.edges.filter((e) => e.fromTable === "follows" && e.toTable === "users");
    expect(followEdges).toHaveLength(2);
    expect(followEdges[0]!.pathD).not.toBe(followEdges[1]!.pathD);
    expect(followEdges[0]!.pathD.startsWith("M ")).toBe(true);
  });

  it("handles self-referencing foreign keys cleanly", () => {
    const selfSchema: ErSchemaModel = {
      tables: [
        {
          name: "employees",
          columns: [
            { name: "id", type: "INTEGER", notNull: true, primaryKey: true, primaryKeyIndex: 1, defaultValue: null },
            { name: "manager_id", type: "INTEGER", notNull: false, primaryKey: false, primaryKeyIndex: 0, defaultValue: null },
          ],
          foreignKeys: [
            { id: 0, seq: 0, fromColumn: "manager_id", toTable: "employees", toColumn: "id", onDelete: "NO ACTION", onUpdate: "NO ACTION" },
          ],
          indexes: [],
        },
      ],
    };

    const layout = computeErDiagramLayout(selfSchema);
    expect(layout.nodes).toHaveLength(1);
    expect(layout.edges).toHaveLength(1);
    expect(layout.edges[0]!.isSelfReference).toBe(true);
    expect(layout.edges[0]!.pathD).toContain(" C ");
  });
});

import type { SqlRow } from "../schema/introspect.js";
import type { SealedColumnMetadata } from "./sealed-memory-db.js";

function countOccurrences(names: readonly string[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const name of names) {
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return counts;
}

/**
 * Derives unique column labels for a result set. SQLite may report the same name several times
 * (`SELECT u.id, p.id`): such columns get their table name (`users.id`, `posts.id`), and a
 * number if the table name does not tell them apart either, as in a self join.
 */
export function labelResultColumns(
  meta: readonly Pick<SealedColumnMetadata, "name" | "column" | "table">[],
): string[] {
  const nameCounts = countOccurrences(meta.map((col) => col.name));
  const labels = meta.map((col) =>
    nameCounts.get(col.name)! > 1 && col.table !== null && col.column === col.name
      ? `${col.table}.${col.name}`
      : col.name,
  );

  const labelCounts = countOccurrences(labels);
  const used = new Set(labels.filter((label) => labelCounts.get(label) === 1));
  return labels.map((label) => {
    if (labelCounts.get(label) === 1) {
      return label;
    }
    let n = 1;
    while (used.has(`${label} (${n})`)) {
      n += 1;
    }
    const numbered = `${label} (${n})`;
    used.add(numbered);
    return numbered;
  });
}

/** Turns positional cells into a record keyed by the unique labels of `labelResultColumns`. */
export function toSqlRow(columns: readonly string[], cells: readonly unknown[]): SqlRow {
  return Object.fromEntries(columns.map((column, idx) => [column, cells[idx]]));
}

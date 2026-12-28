/**
 * Lets the checker look at code only to see what comes out of it: whatever it notes meanwhile is
 * taken back afterwards.
 *
 * Clean-room MIT implementation. Zero external dependencies, zero DOM types,
 * zero `node:*` imports.
 */

/** What came out of an attempt. */
export interface Attempt<T> {
  readonly result: T;
  /** Runs `look` with everything in place that the attempt noted, and takes it back again. */
  again<R>(look: () => R): R;
}

/** The value of an entry in a map, `null` if there is no such entry. */
type Entry<V> = { readonly value: V } | null;

interface Change {
  undo(): void;
  repeat(): void;
}

/** A map that tells `attempts` about its changes. */
class NoteMap<K, V> extends Map<K, V> {
  private readonly attempts: Attempts;

  constructor(attempts: Attempts) {
    super();
    this.attempts = attempts;
  }

  override set(key: K, value: V): this {
    if (!this.attempts.isRunning) return super.set(key, value);
    this.change(key, { value });
    return this;
  }

  override delete(key: K): boolean {
    const isKnown = this.has(key);
    this.change(key, null);
    return isKnown;
  }

  override clear(): void {
    for (const key of [...this.keys()]) this.delete(key);
  }

  private change(key: K, entry: Entry<V>): void {
    if (this.attempts.isRunning) {
      const before: Entry<V> = this.has(key) ? { value: this.get(key) as V } : null;
      this.attempts.remember({ undo: () => this.put(key, before), repeat: () => this.change(key, entry) });
    }
    this.put(key, entry);
  }

  private put(key: K, entry: Entry<V>): void {
    if (entry === null) super.delete(key);
    else super.set(key, entry.value);
  }
}

export class Attempts {
  /** Changes since the start of the running attempt, `null` if there is none. */
  private changes: Change[] | null = null;

  get isRunning(): boolean {
    return this.changes !== null;
  }

  /** A map whose changes are taken back after an attempt. */
  notes<K, V>(): Map<K, V> {
    return new NoteMap<K, V>(this);
  }

  remember(change: Change): void {
    this.changes?.push(change);
  }

  /**
   * Runs `check` and takes back what it changes in `owner`: the maps made by `notes`, what it adds
   * to lists, and the values of all other fields, except those named in `kept`.
   */
  run<T>(owner: object, kept: readonly string[], check: () => T): Attempt<T> {
    const fields = Object.entries(owner).filter(([name]) => !kept.includes(name));
    const lists = fields.flatMap(([, value]) => (Array.isArray(value) ? [{ list: value as unknown[], length: value.length }] : []));
    const outside = this.changes;
    const changes: Change[] = [];
    this.changes = changes;
    try {
      const result = check();
      const repeat = (): void => changes.forEach((change) => change.repeat());
      return { result, again: (look) => this.run(owner, kept, () => (repeat(), look())).result };
    } finally {
      this.changes = outside;
      for (const change of changes.toReversed()) change.undo();
      for (const { list, length } of lists) list.length = length;
      Object.assign(owner, Object.fromEntries(fields));
    }
  }
}

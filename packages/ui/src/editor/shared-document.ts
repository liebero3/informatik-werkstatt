import { collab, getSyncedVersion, receiveUpdates, sendableUpdates } from "@codemirror/collab";
import {
  Annotation,
  ChangeSet,
  EditorState,
  Transaction,
  type Text,
  type TransactionSpec,
} from "@codemirror/state";
import {
  MAX_TEXT_CHANGES,
  diffTextChanges,
  type CollabChangeSetJson,
  type CollabSerializedUpdate,
} from "@oide/contracts";

/** Well below the 1 MB the server accepts per request. */
const MAX_PUSH_JSON_LENGTH = 400_000;

/** Marks changes in the editor that come from the shared document, so they are not sent back. */
export const sharedDocumentAnnotation = Annotation.define<boolean>();

export interface SharedDocumentOptions {
  /** Unique for every document: updates with this id count as our own. */
  readonly clientId: string;
  readonly version: number;
  /** The text of the server at `version`. */
  readonly content: string;
  /**
   * Text on the screen that the server may not have yet, and the text it was based on. With
   * `awaitsEditor` it stands in an editor that is connected later.
   */
  readonly local?: { readonly base: string; readonly text: string; readonly awaitsEditor: boolean };
  /** Something was typed or replaced here that has to be sent. */
  readonly onLocalEdit?: () => void;
  /** The text changed while no editor was connected, or an editor was disconnected. */
  readonly onTextChange?: (text: string) => void;
}

/** The part of an `EditorView` the document needs. */
export interface SharedDocumentView {
  readonly state: EditorState;
  dispatch(spec: TransactionSpec): void;
}

export type ReceiveResult = "applied" | "already_known" | "gap";

/**
 * `base` with everything that `local` and `server` both changed in it. The server may have received
 * a part of `local` before the page was closed, and then it must not be inserted a second time.
 */
function withSharedChanges(base: string, local: string, server: string): string {
  const { doc } = EditorState.create({ doc: base });
  const listChanges = (text: string) => {
    const changes: { from: number; to: number; insert: string }[] = [];
    const next = EditorState.create({ doc: text }).doc.toString();
    ChangeSet.fromJSON(diffTextChanges(doc.toString(), next)).iterChanges(
      (from, to, _fromB, _toB, inserted) =>
        changes.push({ from, to, insert: inserted.toString() }),
      true,
    );
    return changes;
  };
  const received = listChanges(server);
  const shared = listChanges(local).flatMap(({ from, to, insert }) => {
    const other = received.find((change) => change.from === from && change.to === to)?.insert;
    if (other === undefined || !(insert.startsWith(other) || other.startsWith(insert))) {
      return [];
    }
    return [{ from, to, insert: insert.length < other.length ? insert : other }];
  });
  return ChangeSet.of(shared, doc.length).apply(doc).toString();
}

/**
 * One file of a pair session: the text of the server plus everything typed here that the server
 * has not confirmed yet. It exists with or without an editor, so switching files or losing the
 * connection never drops unsent text. The protocol is described in `collab-authority.ts`.
 */
export class SharedDocument {
  /** Changes when unsent updates are combined, because the old ones must not count any more. */
  private clientId: string;
  private readonly firstClientId: string;
  private combinedCount = 0;

  private state: EditorState;
  /** The text of the server at `version`. */
  private confirmed: Text;
  /** `@codemirror/collab` counts updates and cannot skip versions; this is the difference. */
  private versionOffset = 0;
  private view: SharedDocumentView | null = null;
  /**
   * The editor still shows this text until it is connected, and may already be typed into.
   * `changes` lead from there to the current text.
   */
  private shown: { text: string; changes: ChangeSet } | null = null;
  private readonly onLocalEdit: (() => void) | undefined;
  private readonly onTextChange: ((text: string) => void) | undefined;

  constructor(options: SharedDocumentOptions) {
    this.clientId = options.clientId;
    this.firstClientId = options.clientId;
    this.state = this.createState(
      options.local === undefined
        ? options.content
        : withSharedChanges(options.local.base, options.local.text, options.content),
      options.version,
    );
    this.confirmed = this.state.doc;
    if (options.local !== undefined) {
      const shownText = this.state.toText(options.local.text).toString();
      this.applyLocally(this.changesTo(shownText));
      if (options.local.awaitsEditor) {
        this.shown = { text: shownText, changes: ChangeSet.empty(shownText.length) };
      }
      this.receiveText(options.version, options.content);
    }
    this.onLocalEdit = options.onLocalEdit;
    this.onTextChange = options.onTextChange;
  }

  get text(): string {
    return this.state.doc.toString();
  }

  get confirmedText(): string {
    return this.confirmed.toString();
  }

  /** The version the server has confirmed; unsent text builds on it. */
  get version(): number {
    return getSyncedVersion(this.state) + this.versionOffset;
  }

  get hasUnsentText(): boolean {
    return sendableUpdates(this.state).length > 0;
  }

  /** The oldest unsent updates, as many as fit into one request but at most `maxCount`. */
  nextUpdates(maxCount: number): readonly CollabSerializedUpdate[] {
    const updates: CollabSerializedUpdate[] = [];
    let length = 0;
    for (const update of sendableUpdates(this.state).slice(0, maxCount)) {
      const changes = update.changes.toJSON() as CollabChangeSetJson;
      length += JSON.stringify(changes).length;
      if (updates.length > 0 && length > MAX_PUSH_JSON_LENGTH) {
        break;
      }
      updates.push({ clientId: this.clientId, changes });
    }
    return updates;
  }

  /**
   * Replaces all unsent updates by one that leads directly to the current text. Text that was
   * deleted again is no longer in it. Returns `false` if there is nothing to combine. The updates
   * of the server must have been received before, and no request may be running.
   */
  combineUnsentUpdates(): boolean {
    if (sendableUpdates(this.state).length < 2) {
      return false;
    }
    const { text, version } = this;
    this.combinedCount += 1;
    this.clientId = `${this.firstClientId}.${this.combinedCount}`;
    this.state = this.createState(this.confirmed, version);
    this.versionOffset = 0;
    this.applyLocally(this.changesTo(text));
    return true;
  }

  private createState(doc: string | Text, version: number): EditorState {
    return EditorState.create({
      doc,
      extensions: [collab({ startVersion: version, clientID: this.clientId })],
    });
  }

  /** Takes over what was typed in the connected editor. */
  recordEdit(changes: ChangeSet): void {
    this.applyLocally(changes);
    this.onLocalEdit?.();
  }

  /** Takes over text that was changed outside the connected editor, e.g. by a replacement. */
  setText(text: string): void {
    const normalized = this.state.toText(text).toString();
    if (this.shown === null) {
      if (normalized === this.text) {
        return;
      }
      const changes = this.changesTo(normalized);
      this.applyLocally(changes);
      this.dispatchToView(changes);
    } else {
      // The editor does not show the text of the others yet; leaving it out is not an edit.
      if (normalized === this.shown.text) {
        return;
      }
      const typed = ChangeSet.fromJSON(diffTextChanges(this.shown.text, normalized));
      const { changes } = this.shown;
      this.applyLocally(typed.map(changes));
      this.shown = { text: normalized, changes: changes.map(typed, true) };
    }
    this.onLocalEdit?.();
    this.reportText();
  }

  /** Applies updates of the server, the last of which led to `endVersion`. */
  receive(endVersion: number, updates: readonly CollabSerializedUpdate[]): ReceiveResult {
    const missing = endVersion - this.version;
    if (missing <= 0) {
      return "already_known";
    }
    if (missing > updates.length) {
      return "gap";
    }
    this.applyRemotely(updates.slice(updates.length - missing));
    return "applied";
  }

  /**
   * Continues with the text of the server when single updates are not known. Unsent text is kept:
   * it moves behind the difference like behind any other update.
   */
  receiveText(version: number, content: string): void {
    const next = this.state.toText(content).toString();
    const accepted = this.countAcceptedUpdates(next);
    if (accepted > 0) {
      this.applyRemotely(
        sendableUpdates(this.state)
          .slice(0, accepted)
          .map(({ changes }) => ({
            clientId: this.clientId,
            changes: changes.toJSON() as CollabChangeSetJson,
          })),
      );
    } else if (next !== this.confirmedText) {
      this.applyRemotely([
        { clientId: "server", changes: diffTextChanges(this.confirmedText, next) },
      ]);
    }
    this.versionOffset = version - getSyncedVersion(this.state);
  }

  /** How many unsent updates lead to exactly this text: the server has them, its answer was lost. */
  private countAcceptedUpdates(text: string): number {
    let doc = this.confirmed;
    if (doc.toString() === text) {
      return 0;
    }
    const unsent = sendableUpdates(this.state);
    for (const [index, update] of unsent.entries()) {
      doc = update.changes.apply(doc);
      if (doc.length === text.length && doc.toString() === text) {
        return index + 1;
      }
    }
    return 0;
  }

  /**
   * Returns the changes that make an editor with this text show the shared text, or `null` if the
   * editor shows another file. Text typed before must have been reported with `setText()`.
   */
  prepareView(viewText: string): ChangeSet | null {
    if (viewText === this.shown?.text) {
      return this.shown.changes;
    }
    return viewText === this.text ? ChangeSet.empty(viewText.length) : null;
  }

  /** The editor that should have been connected shows another file. */
  stopAwaitingEditor(): void {
    this.shown = null;
  }

  /** From now on the editor shows every change. It must already show the shared text. */
  connectView(view: SharedDocumentView): void {
    this.view = view;
    this.shown = null;
  }

  disconnectView(view: SharedDocumentView): void {
    if (this.view === view) {
      this.view = null;
      this.reportText();
    }
  }

  private changesTo(text: string): ChangeSet {
    return ChangeSet.fromJSON(diffTextChanges(this.text, text));
  }

  private applyLocally(changes: ChangeSet): void {
    if (changes.empty) {
      return;
    }
    // The server limits the number of separate changes; one large change has the same result.
    let count = 0;
    changes.iterChanges(() => (count += 1), true);
    const applied =
      count > MAX_TEXT_CHANGES ? this.asOneChange(changes) : changes;
    this.state = this.state.update({ changes: applied }).state;
  }

  private asOneChange(changes: ChangeSet): ChangeSet {
    let [from, to, toNew] = [Infinity, 0, 0];
    changes.iterChangedRanges((fromA, toA, _fromB, toB) => {
      from = Math.min(from, fromA);
      to = Math.max(to, toA);
      toNew = Math.max(toNew, toB);
    });
    const insert = changes.apply(this.state.doc).slice(from, toNew);
    return ChangeSet.of({ from, to, insert }, this.state.doc.length);
  }

  private applyRemotely(updates: readonly CollabSerializedUpdate[]): void {
    const received = updates.map(({ clientId, changes }) => ({
      clientID: clientId,
      changes: ChangeSet.fromJSON(changes),
    }));
    // Applied first, because it throws if the updates do not fit; then nothing has changed.
    const confirmed = received.reduce((doc, { changes }) => changes.apply(doc), this.confirmed);
    const transaction = receiveUpdates(this.state, received);
    this.state = transaction.state;
    this.confirmed = confirmed;
    if (!transaction.docChanged) {
      return;
    }
    if (this.shown !== null) {
      this.shown = {
        ...this.shown,
        changes: this.shown.changes.compose(transaction.changes),
      };
    }
    this.dispatchToView(transaction.changes);
    this.reportText();
  }

  /** A connected editor reports its changes itself. */
  private reportText(): void {
    if (this.view === null) {
      this.onTextChange?.(this.text);
    }
  }

  private dispatchToView(changes: ChangeSet): void {
    this.view?.dispatch({
      changes,
      // No filter of the editor may change or refuse this, or both texts would differ from now on.
      filter: false,
      annotations: [
        sharedDocumentAnnotation.of(true),
        Transaction.remote.of(true),
        Transaction.addToHistory.of(false),
      ],
    });
  }
}

import { isolateHistory } from "@codemirror/commands";
import {
  Annotation,
  ChangeSet,
  Text,
  Transaction,
  type EditorState,
  type TransactionSpec,
} from "@codemirror/state";
import {
  MAX_TEXT_CHANGES,
  diffTextChanges,
  type CollabChangeSetJson,
  type CollabFileStateResponse,
  type CollabSerializedUpdate,
  type TextOrigin,
} from "@oide/contracts";

/** Marks changes in the editor that come from the shared document, so they are not sent back. */
export const sharedDocumentAnnotation = Annotation.define<boolean>();

export interface SharedDocumentOptions {
  /** This page, and the number of the last edit so far. */
  readonly origin: TextOrigin;
  /** Earlier pages from which unsaved text was taken over. */
  readonly formerOrigins?: readonly TextOrigin[];
  /** The last known text of the server and its version. */
  readonly version: number;
  readonly content: string;
  /** The text on the screen, if the server may not have all of it. */
  readonly unsavedText?: string;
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

function toText(text: string): Text {
  return Text.of(text.split(/\r\n?|\n/));
}

function diff(before: Text, after: Text): ChangeSet {
  return before.eq(after)
    ? ChangeSet.empty(before.length)
    : ChangeSet.fromJSON(diffTextChanges(before.toString(), after.toString()));
}

/**
 * `base` with everything that `local` and `server` both changed in it. Only needed if the server
 * cannot tell any more which updates it has received: a part of `local` may be among them, and must
 * not be inserted a second time.
 */
function withSharedChanges(base: Text, local: Text, server: Text): Text {
  if (local.eq(server)) {
    return server;
  }
  const listChanges = (text: Text) => {
    const changes: { from: number; to: number; insert: string }[] = [];
    diff(base, text).iterChanges(
      (from, to, _fromB, _toB, inserted) => changes.push({ from, to, insert: inserted.toString() }),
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
    return [{ from, to, insert: toText(insert.length < other.length ? insert : other) }];
  });
  return ChangeSet.of(shared, base.length).apply(base);
}

/** The server limits the number of separate changes; one large change has the same result. */
function limitChanges(changes: ChangeSet, before: Text): ChangeSet {
  let count = 0;
  let [from, to, toNew] = [Infinity, 0, 0];
  changes.iterChangedRanges((fromA, toA, _fromB, toB) => {
    count += 1;
    from = Math.min(from, fromA);
    to = Math.max(to, toA);
    toNew = Math.max(toNew, toB);
  }, true);
  return count <= MAX_TEXT_CHANGES
    ? changes
    : ChangeSet.of(
        { from, to, insert: changes.apply(before).slice(from, toNew) },
        before.length,
      );
}

/**
 * One file of a pair session: the text of the server plus everything typed here that the server
 * has not confirmed yet. It exists with or without an editor, so switching files or losing the
 * connection never drops unsent text. The protocol is described in `collab-authority.ts`.
 *
 * Every update names its page and the number of the edit it ends with. So the document recognizes
 * whatever this page has sent before, also as a normal save, however late the news arrives: then
 * the text here already contains it, and only the rest is still unsent.
 */
export class SharedDocument {
  private readonly clientSessionId: string;
  private readonly formerOrigins: readonly TextOrigin[];
  private seq: number;

  private confirmed: Text;
  private confirmedVersion: number;
  private current: Text;
  /** The server may have this, although it has not answered. */
  private sent: { readonly clientId: string; readonly changes: ChangeSet } | null = null;
  /** Leads from there to the current text. */
  private unsent: ChangeSet;
  private view: SharedDocumentView | null = null;
  private readonly onLocalEdit: (() => void) | undefined;
  private readonly onTextChange: ((text: string) => void) | undefined;

  constructor(options: SharedDocumentOptions) {
    this.clientSessionId = options.origin.clientSessionId;
    this.seq = options.origin.clientSeq;
    this.formerOrigins = options.formerOrigins ?? [];
    this.confirmed = toText(options.content);
    this.confirmedVersion = options.version;
    this.current = this.confirmed;
    if (options.unsavedText !== undefined) {
      this.current = toText(options.unsavedText);
      this.sent = { clientId: this.clientId, changes: diff(this.confirmed, this.current) };
    }
    this.unsent = ChangeSet.empty(this.current.length);
    this.onLocalEdit = options.onLocalEdit;
    this.onTextChange = options.onTextChange;
  }

  get text(): string {
    return this.current.toString();
  }

  get confirmedText(): string {
    return this.confirmed.toString();
  }

  /** The version the server has confirmed; unsent text builds on it. */
  get version(): number {
    return this.confirmedVersion;
  }

  /** Also if everything was taken back, as long as the server may have some of it. */
  get hasUnsentText(): boolean {
    return this.sent !== null || !this.unsent.empty;
  }

  /** The number of the last edit made here. */
  get clientSeq(): number {
    return this.seq;
  }

  private get clientId(): string {
    return `${this.clientSessionId}-${this.seq}`;
  }

  /** Leads from the confirmed to the current text. */
  private get pending(): ChangeSet {
    return this.sent === null ? this.unsent : this.sent.changes.compose(this.unsent);
  }

  /** Everything the server has not confirmed, as one update to be sent now. */
  nextUpdate(): CollabSerializedUpdate {
    const changes = limitChanges(this.pending, this.confirmed);
    this.sent = { clientId: this.clientId, changes };
    this.unsent = ChangeSet.empty(this.current.length);
    return { clientId: this.clientId, changes: changes.toJSON() as CollabChangeSetJson };
  }

  /** Takes over what was typed in the connected editor. */
  recordEdit(changes: ChangeSet): void {
    this.current = changes.apply(this.current);
    this.unsent = this.unsent.compose(changes);
    this.seq += 1;
    this.onLocalEdit?.();
  }

  /** Takes over text that was changed outside the connected editor, e.g. by a replacement. */
  setText(text: string): void {
    const changes = diff(this.current, toText(text));
    if (changes.empty) {
      return;
    }
    this.recordEdit(changes);
    this.dispatchToView(changes, true);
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
    const received = updates.slice(updates.length - missing).map(({ clientId, changes }) => ({
      clientId,
      changes: ChangeSet.fromJSON(changes),
    }));
    // Tried first, because it throws if the updates do not fit; then nothing has changed.
    received.reduce((doc, { changes }) => changes.apply(doc), this.confirmed);
    for (const { clientId, changes } of received) {
      if (this.isFromHere(clientId)) {
        this.confirmOwn(
          changes.apply(this.confirmed),
          this.version + 1,
          this.sent?.clientId === clientId ? this.unsent : undefined,
        );
      } else {
        this.applyRemotely(changes, this.version + 1);
      }
    }
    return "applied";
  }

  /**
   * Continues from the oldest state the server still knows, if this page has saved it: then
   * everything in it is also part of the text here.
   */
  recognize({ clientId, version, content }: NonNullable<CollabFileStateResponse["start"]>): void {
    if (version > this.version && this.isFromHere(clientId)) {
      this.confirmOwn(toText(content), version);
    }
  }

  /**
   * Continues with the text of the server when single updates are not known. Unsent text is kept:
   * it moves behind the difference like behind any other update.
   */
  receiveText(version: number, content: string): void {
    const next = toText(content);
    if (this.sent !== null) {
      const sentText = this.sent.changes.apply(this.confirmed);
      const received = withSharedChanges(this.confirmed, sentText, next);
      if (!received.eq(this.confirmed)) {
        this.confirmOwn(received, version);
      }
    }
    this.applyRemotely(diff(this.confirmed, next), version);
  }

  /** The text here already contains `confirmed`; what differs from it is unsent. */
  private confirmOwn(
    confirmed: Text,
    version: number,
    unsent = diff(confirmed, this.current),
  ): void {
    this.confirmed = confirmed;
    this.confirmedVersion = version;
    this.sent = null;
    this.unsent = unsent;
  }

  /** Whatever was sent and not received before this change has been refused by the server. */
  private applyRemotely(changes: ChangeSet, version: number): void {
    const { pending } = this;
    const shown = changes.map(pending, true);
    this.confirmed = changes.apply(this.confirmed);
    this.confirmedVersion = version;
    this.sent = null;
    this.unsent = pending.map(changes);
    if (!shown.empty) {
      this.current = shown.apply(this.current);
      this.dispatchToView(shown, false);
      this.reportText();
    }
  }

  private isFromHere(clientId: string): boolean {
    const end = clientId.lastIndexOf("-");
    const clientSessionId = clientId.slice(0, end);
    return (
      clientSessionId === this.clientSessionId ||
      // An earlier page may still be open in another tab; its later edits are not known here.
      this.formerOrigins.some(
        (origin) =>
          origin.clientSessionId === clientSessionId &&
          Number(clientId.slice(end + 1)) <= origin.clientSeq,
      )
    );
  }

  /** The changes that make an editor of this file show the shared text. */
  changesFrom(viewText: Text): ChangeSet {
    return diff(viewText, this.current);
  }

  /** From now on the editor shows every change. It must already show the shared text. */
  connectView(view: SharedDocumentView): void {
    this.view = view;
  }

  disconnectView(view: SharedDocumentView): void {
    if (this.view === view) {
      this.view = null;
      this.reportText();
    }
  }

  /** A connected editor reports its changes itself. */
  private reportText(): void {
    if (this.view === null) {
      this.onTextChange?.(this.text);
    }
  }

  private dispatchToView(changes: ChangeSet, isOwn: boolean): void {
    if (this.view === null) {
      return;
    }
    let isInsertion = true;
    changes.iterChangedRanges((from, to) => (isInsertion &&= from === to));
    this.view.dispatch({
      changes,
      // No filter of the editor may change or refuse this, or both texts would differ from now on.
      filter: false,
      annotations: [
        sharedDocumentAnnotation.of(true),
        ...(isOwn
          ? [isolateHistory.of("full")]
          : [Transaction.remote.of(true), Transaction.addToHistory.of(false)]),
      ],
      // Own text inserted at the cursor belongs in front of it, like a semicolon of a quick fix.
      ...(isOwn && isInsertion
        ? { selection: this.view.state.selection.map(changes, 1) }
        : {}),
    });
  }
}

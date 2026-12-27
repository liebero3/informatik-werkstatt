import {
  collab,
  getSyncedVersion,
  receiveUpdates,
  sendableUpdates,
  type Update,
} from "@codemirror/collab";
import {
  Annotation,
  ChangeSet,
  EditorState,
  RangeSetBuilder,
  StateEffect,
  StateField,
  type Extension,
  type Transaction,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import type {
  CollabChangeSetJson,
  CollabRole,
  CollabSerializedUpdate,
} from "@oide/contracts";

/**
 * Okabe-Ito colorblind-safe 8-slot collaborator palette.
 */
export const COLLAB_OKABE_ITO_PALETTE: readonly {
  readonly stroke: string;
  readonly fill: string;
  readonly text: string;
}[] = [
  { stroke: "#0072B2", fill: "rgba(0, 114, 178, 0.22)", text: "#FFFFFF" },
  { stroke: "#D55E00", fill: "rgba(213, 94, 0, 0.22)", text: "#FFFFFF" },
  { stroke: "#009E73", fill: "rgba(0, 158, 115, 0.22)", text: "#FFFFFF" },
  { stroke: "#CC79A7", fill: "rgba(204, 121, 167, 0.24)", text: "#111111" },
  { stroke: "#E69F00", fill: "rgba(230, 159, 0, 0.24)", text: "#111111" },
  { stroke: "#56B4E9", fill: "rgba(86, 180, 233, 0.26)", text: "#111111" },
  { stroke: "#F0E442", fill: "rgba(240, 228, 66, 0.28)", text: "#111111" },
  { stroke: "#332288", fill: "rgba(51, 34, 136, 0.22)", text: "#FFFFFF" },
] as const;

export interface RemoteCollaboratorCursor {
  readonly userId: string;
  readonly displayName: string;
  readonly role: CollabRole;
  readonly colorSlot: number;
  readonly anchor: number;
  readonly head: number;
}

export interface CollabEditorReceiver {
  /** Applies serialized remote updates received from the server authority. */
  readonly applyRemoteUpdates: (
    updates: readonly CollabSerializedUpdate[],
  ) => boolean;
  /** Updates remote collaborator cursor/selection decorations. */
  readonly setRemoteCursors: (
    cursors: readonly RemoteCollaboratorCursor[],
  ) => void;
  /** Returns the current `@codemirror/collab` synced version. */
  readonly getSyncedVersion: () => number;
}

export interface EditorCollabConfig {
  readonly enabled?: boolean;
  /** Stable session/file key (e.g. `${workspaceId}:${fileId}`) used to key the CM6 compartment. */
  readonly sessionKey?: string;
  readonly startVersion: number;
  readonly clientId: string;
  readonly role: CollabRole;
  /** Optional live role getter so role switches do not recreate the `@codemirror/collab` compartment. */
  readonly getRole?: () => CollabRole;
  readonly remoteCursors?: readonly RemoteCollaboratorCursor[];
  readonly presenceThrottleMs?: number;
  readonly onPushUpdates?: (payload: {
    readonly version: number;
    readonly updates: readonly CollabSerializedUpdate[];
  }) => Promise<void> | void;
  readonly onPresenceChange?: (selection: {
    readonly anchor: number;
    readonly head: number;
  }) => void;
  readonly onRegisterReceiver?: (receiver: CollabEditorReceiver | null) => void;
}

/**
 * Annotation attached to remote collaborative update transactions so
 * `lockedRegionsGuard` permits server-authoritative remote edits.
 */
export const remoteCollabAnnotation = Annotation.define<boolean>();

export const setRemoteCollaboratorCursors = StateEffect.define<
  readonly RemoteCollaboratorCursor[]
>();

export function getCollabSlotColors(colorSlot: number): {
  readonly stroke: string;
  readonly fill: string;
  readonly text: string;
} {
  const safeIdx =
    ((Math.floor(colorSlot) % COLLAB_OKABE_ITO_PALETTE.length) +
      COLLAB_OKABE_ITO_PALETTE.length) %
    COLLAB_OKABE_ITO_PALETTE.length;
  return COLLAB_OKABE_ITO_PALETTE[safeIdx]!;
}

/**
 * Pure-DOM remote collaborator caret + name tag widget (ZERO `innerHTML`!).
 */
export class RemoteCursorWidget extends WidgetType {
  readonly userId: string;
  readonly displayName: string;
  readonly role: CollabRole;
  readonly colorSlot: number;

  constructor(cursor: RemoteCollaboratorCursor) {
    super();
    this.userId = cursor.userId;
    this.displayName = cursor.displayName;
    this.role = cursor.role;
    this.colorSlot = cursor.colorSlot;
  }

  override eq(other: RemoteCursorWidget): boolean {
    return (
      this.userId === other.userId &&
      this.displayName === other.displayName &&
      this.role === other.role &&
      this.colorSlot === other.colorSlot
    );
  }

  override toDOM(): HTMLElement {
    const colors = getCollabSlotColors(this.colorSlot);
    const caret = document.createElement("span");
    caret.className = "oide-collab-cursor";
    caret.setAttribute("aria-hidden", "true");
    caret.dataset["userId"] = this.userId;
    caret.dataset["role"] = this.role;
    caret.style.borderLeftColor = colors.stroke;

    const label = document.createElement("span");
    label.className = "oide-collab-cursor-label";
    label.style.backgroundColor = colors.stroke;
    label.style.color = colors.text;
    label.textContent =
      this.role === "teacher_guest"
        ? `Lehrkraft · ${this.displayName}`
        : this.displayName;

    caret.appendChild(label);
    return caret;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

function clampOffset(offset: number, docLength: number): number {
  if (!Number.isFinite(offset) || offset < 0) {
    return 0;
  }
  return Math.min(Math.floor(offset), docLength);
}

/**
 * Builds sorted CM6 decorations (selection marks + caret widgets) for all remote cursors.
 */
export function buildRemoteCursorDecorations(
  docLength: number,
  cursors: readonly RemoteCollaboratorCursor[],
): DecorationSet {
  interface DecorationEntry {
    readonly from: number;
    readonly to: number;
    readonly isWidget: boolean;
    readonly decoration: Decoration;
  }

  const entries: DecorationEntry[] = [];
  for (const cursor of cursors) {
    const anchor = clampOffset(cursor.anchor, docLength);
    const head = clampOffset(cursor.head, docLength);
    const colors = getCollabSlotColors(cursor.colorSlot);

    if (anchor !== head) {
      const from = Math.min(anchor, head);
      const to = Math.max(anchor, head);
      entries.push({
        from,
        to,
        isWidget: false,
        decoration: Decoration.mark({
          class: "oide-collab-selection",
          attributes: {
            style: `background-color: ${colors.fill};`,
            "data-collab-user": cursor.userId,
          },
        }),
      });
    }

    entries.push({
      from: head,
      to: head,
      isWidget: true,
      decoration: Decoration.widget({
        widget: new RemoteCursorWidget(cursor),
        side: 1,
      }),
    });
  }

  entries.sort((a, b) => {
    if (a.from !== b.from) {
      return a.from - b.from;
    }
    if (a.decoration.startSide !== b.decoration.startSide) {
      return a.decoration.startSide - b.decoration.startSide;
    }
    return a.to - b.to;
  });

  const builder = new RangeSetBuilder<Decoration>();
  for (const entry of entries) {
    builder.add(entry.from, entry.to, entry.decoration);
  }
  return builder.finish();
}

export const remoteCursorsField = StateField.define<
  readonly RemoteCollaboratorCursor[]
>({
  create() {
    return [];
  },
  update(cursors, tr: Transaction) {
    let next = cursors;
    for (const effect of tr.effects) {
      if (effect.is(setRemoteCollaboratorCursors)) {
        next = effect.value;
      }
    }
    if (tr.docChanged && next.length > 0) {
      next = next.map((c) => ({
        ...c,
        anchor: tr.changes.mapPos(clampOffset(c.anchor, tr.startState.doc.length), 1),
        head: tr.changes.mapPos(clampOffset(c.head, tr.startState.doc.length), 1),
      }));
    }
    return next;
  },
});

const remoteCursorDecorationsField = StateField.define<DecorationSet>({
  create(state) {
    return buildRemoteCursorDecorations(
      state.doc.length,
      state.field(remoteCursorsField),
    );
  },
  update(decorations, tr) {
    const cursorsChanged = tr.effects.some((e) =>
      e.is(setRemoteCollaboratorCursors),
    );
    if (!tr.docChanged && !cursorsChanged) {
      return decorations;
    }
    return buildRemoteCursorDecorations(
      tr.state.doc.length,
      tr.state.field(remoteCursorsField),
    );
  },
  provide: (field) => EditorView.decorations.from(field),
});

export const collabEditorTheme: Extension = EditorView.theme({
  ".oide-collab-cursor": {
    position: "relative",
    display: "inline-block",
    borderLeftWidth: "2px",
    borderLeftStyle: "solid",
    height: "1.15em",
    marginLeft: "-1px",
    marginRight: "-1px",
    verticalAlign: "text-bottom",
    pointerEvents: "none",
  },
  ".oide-collab-cursor-label": {
    position: "absolute",
    top: "-1.35em",
    left: "-1px",
    fontSize: "10px",
    lineHeight: "1.2",
    fontWeight: "600",
    fontFamily: "var(--oide-font-sans, system-ui, sans-serif)",
    padding: "1px 5px",
    borderRadius: "3px 3px 3px 0",
    whiteSpace: "nowrap",
    pointerEvents: "none",
    zIndex: "4",
    boxShadow: "0 1px 2px rgba(0, 0, 0, 0.2)",
  },
  ".oide-collab-selection": {
    borderRadius: "2px",
  },
});

/**
 * Applies serialized remote updates to an `EditorView` via `@codemirror/collab`
 * `receiveUpdates()`. `@codemirror/collab` marks the resulting transaction with
 * `Transaction.remote`, which `lockedRegionsGuard` permits.
 *
 * Returns `false` (instead of throwing uncaught) if the payload is malformed or
 * out-of-sync so the caller can trigger a deterministic full-document resync.
 */
export function applySerializedRemoteUpdates(
  view: EditorView,
  updates: readonly CollabSerializedUpdate[],
): boolean {
  if (updates.length === 0) {
    return false;
  }
  try {
    const cmUpdates: Update[] = updates.map((u) => ({
      clientID: u.clientId,
      changes: ChangeSet.fromJSON(u.changes),
    }));
    const tr = receiveUpdates(view.state, cmUpdates);
    view.dispatch(tr);
    return true;
  } catch {
    return false;
  }
}

/**
 * Creates a CodeMirror 6 collaborative editing extension backed by
 * `@codemirror/collab` with remote cursor/selection decorations, throttled
 * presence reporting, trailing-keystroke follow-up flushing, and `navigator`
 * read-only enforcement.
 */
export function createCollabExtension(config: EditorCollabConfig): Extension {
  if (config.enabled === false) {
    return [];
  }

  const presenceThrottleMs = config.presenceThrottleMs ?? 250;

  const collabPlugin = ViewPlugin.fromClass(
    class {
      private pushing = false;
      private pendingFollowUp = false;
      private destroyed = false;
      private lastPresenceSentMs = 0;
      private readonly view: EditorView;

      constructor(view: EditorView) {
        this.view = view;

        // CodeMirror rejects dispatches while it is still mounting this plugin
        // and then drops the plugin for good, so nothing typed would be sent
        // anymore. Owners may set cached cursors as soon as they get the
        // receiver, so hand it over only after the mounting update is done.
        queueMicrotask(() => {
          if (this.destroyed) {
            return;
          }
          if (config.remoteCursors !== undefined && config.remoteCursors.length > 0) {
            this.view.dispatch({
              effects: setRemoteCollaboratorCursors.of(config.remoteCursors),
            });
          }
          config.onRegisterReceiver?.({
            applyRemoteUpdates: (updates) =>
              applySerializedRemoteUpdates(this.view, updates),
            setRemoteCursors: (cursors) => {
              if (this.destroyed) {
                return;
              }
              this.view.dispatch({
                effects: setRemoteCollaboratorCursors.of(cursors),
              });
            },
            getSyncedVersion: () => getSyncedVersion(this.view.state),
          });
        });
      }

      update(update: ViewUpdate): void {
        const activeRole = config.getRole?.() ?? config.role;
        if (update.docChanged && activeRole !== "navigator") {
          void this.flushPendingUpdates();
        }
        if (update.selectionSet && config.onPresenceChange !== undefined) {
          const now = Date.now();
          if (now - this.lastPresenceSentMs >= presenceThrottleMs) {
            this.lastPresenceSentMs = now;
            const main = update.state.selection.main;
            config.onPresenceChange({ anchor: main.anchor, head: main.head });
          }
        }
      }

      private async flushPendingUpdates(): Promise<void> {
        if (this.destroyed || config.onPushUpdates === undefined) {
          return;
        }
        if (this.pushing) {
          this.pendingFollowUp = true;
          return;
        }
        const pending = sendableUpdates(this.view.state);
        if (pending.length === 0) {
          return;
        }
        this.pushing = true;
        this.pendingFollowUp = false;
        try {
          const version = getSyncedVersion(this.view.state);
          const serialized: CollabSerializedUpdate[] = pending.map((u) => ({
            clientId: u.clientID,
            changes: u.changes.toJSON() as CollabChangeSetJson,
          }));
          await config.onPushUpdates({ version, updates: serialized });
        } finally {
          this.pushing = false;
          if (this.pendingFollowUp && !this.destroyed) {
            this.pendingFollowUp = false;
            void this.flushPendingUpdates();
          }
        }
      }

      destroy(): void {
        this.destroyed = true;
        this.pendingFollowUp = false;
        config.onRegisterReceiver?.(null);
      }
    },
  );

  const extensions: Extension[] = [
    collab({
      startVersion: config.startVersion,
      clientID: config.clientId,
    }),
    remoteCursorsField,
    remoteCursorDecorationsField,
    collabPlugin,
  ];

  // When mounted standalone (without a live getRole compartment), enforce readOnly here.
  if (config.getRole === undefined && config.role === "navigator") {
    extensions.push(EditorState.readOnly.of(true));
  }

  return extensions;
}

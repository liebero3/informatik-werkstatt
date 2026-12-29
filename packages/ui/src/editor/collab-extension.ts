import {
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
import type { CollabRole } from "@oide/contracts";
import { sharedDocumentAnnotation, type SharedDocument } from "./shared-document.js";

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
  /** Updates remote collaborator cursor/selection decorations. */
  readonly setRemoteCursors: (
    cursors: readonly RemoteCollaboratorCursor[],
  ) => void;
}

export interface EditorCollabConfig {
  readonly enabled?: boolean;
  /** The text of the pair session. While it is set, the editor shows it instead of `value`. */
  readonly document: SharedDocument;
  readonly role: CollabRole;
  /** Optional live role getter so role switches do not recreate the collab compartment. */
  readonly getRole?: () => CollabRole;
  readonly remoteCursors?: readonly RemoteCollaboratorCursor[];
  /** Called for every move of the cursor and once at the start. */
  readonly onPresenceChange?: (selection: {
    readonly anchor: number;
    readonly head: number;
  }) => void;
  readonly onRegisterReceiver?: (receiver: CollabEditorReceiver | null) => void;
}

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
 * Connects an editor with a `SharedDocument` and shows the cursors of the others. Without a live
 * role getter, `navigator` makes the editor read-only.
 */
export function createCollabExtension(config: EditorCollabConfig): Extension {
  if (config.enabled === false) {
    return [];
  }

  const collabPlugin = ViewPlugin.fromClass(
    class {
      private destroyed = false;
      private readonly view: EditorView;

      constructor(view: EditorView) {
        this.view = view;
        config.document.connectView(view);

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
            setRemoteCursors: (cursors) => {
              if (this.destroyed) {
                return;
              }
              this.view.dispatch({
                effects: setRemoteCollaboratorCursors.of(cursors),
              });
            },
          });
          this.reportPresence();
        });
      }

      update(update: ViewUpdate): void {
        for (const transaction of update.transactions) {
          if (
            transaction.docChanged &&
            transaction.annotation(sharedDocumentAnnotation) !== true
          ) {
            config.document.recordEdit(transaction.changes);
          }
        }
        if (update.selectionSet) {
          this.reportPresence();
        }
      }

      private reportPresence(): void {
        const { anchor, head } = this.view.state.selection.main;
        config.onPresenceChange?.({ anchor, head });
      }

      destroy(): void {
        this.destroyed = true;
        config.document.disconnectView(this.view);
        config.onRegisterReceiver?.(null);
      }
    },
  );

  const extensions: Extension[] = [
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

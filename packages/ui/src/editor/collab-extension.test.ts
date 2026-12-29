import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { history, undo } from "@codemirror/commands";
import { ChangeSet, EditorState, type Transaction } from "@codemirror/state";
import { ViewPlugin, type EditorView } from "@codemirror/view";
import {
  buildCollabExtension,
  collabCompartment,
  lockedRegionsField,
  lockedRegionsGuard,
  syncAndReconfigureCollab,
  type CollabSyncViewLike,
} from "./CodeEditorCm6.js";
import { historyCompartment } from "./file-history.js";
import {
  buildRemoteCursorDecorations,
  COLLAB_OKABE_ITO_PALETTE,
  createCollabExtension,
  getCollabSlotColors,
  RemoteCursorWidget,
  remoteCursorsField,
  type CollabEditorReceiver,
  type RemoteCollaboratorCursor,
} from "./collab-extension.js";
import { SharedDocument } from "./shared-document.js";

// Minimal zero-dep DOM stub that traps any innerHTML/outerHTML writes.
class FakeElement {
  readonly nodeType = 1;
  readonly tagName: string;
  className = "";
  readonly style: Record<string, string> = {};
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly children: FakeElement[] = [];
  private _textContent = "";

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  appendChild(child: FakeElement): FakeElement {
    this.children.push(child);
    return child;
  }

  get textContent(): string {
    if (this.children.length === 0) {
      return this._textContent;
    }
    return this.children.map((c) => c.textContent).join("");
  }

  set textContent(value: string) {
    this.children.length = 0;
    this._textContent = value;
  }

  set innerHTML(_value: string) {
    throw new Error("Security violation: innerHTML is forbidden in collab cursors");
  }

  set outerHTML(_value: string) {
    throw new Error("Security violation: outerHTML is forbidden in collab cursors");
  }
}

function createDocument(content: string, version = 1): SharedDocument {
  return new SharedDocument({ clientId: "clientA", version, content });
}

/** An editor without a DOM; the plugin of the pair session has to be driven by hand. */
function createFakeView(initial: EditorState): CollabSyncViewLike & { state: EditorState } {
  const view = {
    state: initial,
    dispatch(spec: Parameters<EditorState["update"]>[0]) {
      view.state = view.state.update(spec).state;
    },
  };
  return view as unknown as CollabSyncViewLike & { state: EditorState };
}

function createFakeDocument(): Document {
  return {
    createElement(tag: string) {
      return new FakeElement(tag);
    },
  } as unknown as Document;
}

describe("CM6 Collab Extension & Remote Cursors", () => {
  const originalDocument = globalThis.document;

  beforeEach(() => {
    globalThis.document = createFakeDocument();
  });

  afterEach(() => {
    globalThis.document = originalDocument;
  });

  it("constructs remote cursor DOM with pure DOM APIs, XSS-safe textContent, and Okabe-Ito colors", () => {
    const xssName = '<img src=x onerror="alert(1)">';
    const studentWidget = new RemoteCursorWidget({
      userId: "42",
      displayName: xssName,
      role: "driver",
      colorSlot: 1,
      anchor: 2,
      head: 5,
    });

    const dom = studentWidget.toDOM() as unknown as FakeElement;
    expect(dom.tagName).toBe("SPAN");
    expect(dom.className).toBe("oide-collab-cursor");
    expect(dom.getAttribute("aria-hidden")).toBe("true");
    expect(dom.dataset["userId"]).toBe("42");
    expect(dom.dataset["role"]).toBe("driver");
    expect(dom.style["borderLeftColor"]).toBe(COLLAB_OKABE_ITO_PALETTE[1]!.stroke);

    expect(dom.children).toHaveLength(1);
    const label = dom.children[0]!;
    expect(label.className).toBe("oide-collab-cursor-label");
    expect(label.textContent).toBe(xssName);
    expect(label.style["backgroundColor"]).toBe(COLLAB_OKABE_ITO_PALETTE[1]!.stroke);

    const teacherWidget = new RemoteCursorWidget({
      userId: "99",
      displayName: "Frau Meyer",
      role: "teacher_guest",
      colorSlot: 9, // wraps safely into 0..7
      anchor: 0,
      head: 0,
    });
    const teacherDom = teacherWidget.toDOM() as unknown as FakeElement;
    expect(teacherDom.children[0]!.textContent).toBe("Lehrkraft · Frau Meyer");
    expect(teacherDom.style["borderLeftColor"]).toBe(getCollabSlotColors(9).stroke);
  });

  it("builds sorted remote cursor and selection decorations and clamps offsets safely", () => {
    const cursors: RemoteCollaboratorCursor[] = [
      {
        userId: "u2",
        displayName: "Bob",
        role: "navigator",
        colorSlot: 2,
        anchor: 999,
        head: 999,
      },
      {
        userId: "u1",
        displayName: "Alice",
        role: "driver",
        colorSlot: 0,
        anchor: 8,
        head: 2,
      },
    ];

    const decos = buildRemoteCursorDecorations(10, cursors);
    const items: Array<{ from: number; to: number }> = [];
    const iter = decos.iter();
    while (iter.value !== null) {
      items.push({ from: iter.from, to: iter.to });
      iter.next();
    }
    // u1 caret at 2, u1 selection [2, 8], u2 caret clamped to 10
    expect(items).toHaveLength(3);
    expect(items[0]).toEqual({ from: 2, to: 2 });
    expect(items[1]).toEqual({ from: 2, to: 8 });
    expect(items[2]).toEqual({ from: 10, to: 10 });
  });

  it("enforces readOnly for navigator role and returns [] when disabled", () => {
    expect(buildCollabExtension(undefined)).toEqual([]);
    expect(
      buildCollabExtension({
        enabled: false,
        document: createDocument("hello"),
        role: "driver",
      }),
    ).toEqual([]);

    const navState = EditorState.create({
      doc: "hello",
      extensions: [
        createCollabExtension({
          document: createDocument("hello"),
          role: "navigator",
        }),
      ],
    });
    expect(navState.readOnly).toBe(true);

    const driverState = EditorState.create({
      doc: "hello",
      extensions: [
        createCollabExtension({
          document: createDocument("hello"),
          role: "driver",
        }),
      ],
    });
    expect(driverState.readOnly).toBe(false);
  });

  it("allows remote collab updates through lockedRegionsGuard while still blocking local edits", () => {
    const doc = [
      "// @oide:locked-start",
      "public class Locked {}",
      "// @oide:locked-end",
      "int x = 1;",
    ].join("\n");

    const state = EditorState.create({
      doc,
      extensions: [lockedRegionsField, lockedRegionsGuard],
    });

    // Local user edit inside locked region is blocked
    const localBlocked = state.update({
      changes: { from: 25, to: 31, insert: "Hacked" },
      userEvent: "input",
    });
    expect(localBlocked.state.doc.toString()).toBe(doc);

    // An update of the session passes through lockedRegionsGuard
    const view = createFakeView(state);
    const document = createDocument(doc);
    document.connectView(view);
    document.receive(2, [{ clientId: "clientB", changes: [25, [6, "Remote"], doc.length - 31] }]);
    expect(view.state.doc.toString()).toContain("Remote");
    expect(view.state.doc.toString()).toBe(document.text);
  });

  it("keeps sending edits when known partner cursors are set as soon as the receiver is registered", async () => {
    const partner: RemoteCollaboratorCursor = {
      userId: "u2",
      displayName: "Bob",
      role: "teacher_guest",
      colorSlot: 1,
      anchor: 1,
      head: 1,
    };
    const document = createDocument("abc");
    const onPresenceChange = vi.fn();
    const registered: Array<CollabEditorReceiver | null> = [];
    const ext = createCollabExtension({
      document,
      role: "driver",
      onPresenceChange,
      onRegisterReceiver: (receiver) => {
        registered.push(receiver);
        receiver?.setRemoteCursors([partner]);
      },
    });
    const plugin = (ext as readonly unknown[]).find(
      (item) => item instanceof ViewPlugin,
    ) as unknown as {
      create: (v: EditorView) => { update: (u: unknown) => void; destroy: () => void };
    };

    let state = EditorState.create({ doc: "abc", extensions: [ext] });
    // Same rule as the real EditorView: no dispatch while plugins are being created.
    let updating = false;
    const fakeView = {
      get state() {
        return state;
      },
      dispatch(spec: Parameters<EditorState["update"]>[0]) {
        if (updating) {
          throw new Error(
            "Calls to EditorView.update are not allowed while an update is in progress",
          );
        }
        state = state.update(spec).state;
      },
    } as unknown as EditorView;
    const mount = () => {
      updating = true;
      try {
        return plugin.create(fakeView);
      } finally {
        updating = false;
      }
    };

    const instance = mount();
    await Promise.resolve();
    expect(registered).toHaveLength(1);
    expect(state.field(remoteCursorsField)).toEqual([partner]);

    // The partner sees the cursor at once, also if nobody moves it after opening the file.
    expect(onPresenceChange.mock.calls).toEqual([[{ anchor: 0, head: 0 }]]);

    const typed = state.update({ changes: { from: 3, insert: "d" }, selection: { anchor: 4 } });
    state = typed.state;
    instance.update({ transactions: [typed], selectionSet: true });
    expect(document.text).toBe("abcd");
    expect(document.nextUpdates(9)).toEqual([{ clientId: "clientA", changes: [3, [0, "d"]] }]);
    expect(onPresenceChange).toHaveBeenLastCalledWith({ anchor: 4, head: 4 });
    instance.destroy();
    expect(registered.at(-1)).toBeNull();

    // A plugin removed right after mounting must not register its dead receiver.
    registered.length = 0;
    mount().destroy();
    await Promise.resolve();
    expect(registered).toEqual([null]);
  });

  it("shows the text of the session without counting it as typed here", () => {
    const view = createFakeView(
      EditorState.create({ doc: "stale local draft", extensions: [collabCompartment.of([])] }),
    );
    const pendingEmits = ["stale local draft"];
    for (const text of ["authoritative v7", "another file"]) {
      const document = createDocument(text, 7);
      syncAndReconfigureCollab(view, "stale value", pendingEmits, { document, role: "driver" });
      expect(view.state.doc.toString()).toBe(text);
      expect(document.text).toBe(text);
      expect(document.hasUnsentText).toBe(false);
      expect(pendingEmits).toEqual([]);
    }
  });

  it.each([
    ["above", "a = 1\nb = 2X\nc = 3", "# neu\na = 1\nb = 2\nc = 3"],
    ["below", "a = 1\nb = 2X\nc = 3", "a = 1\nb = 2\nc = 34"],
    ["above and below", "a = 1\nb = 2X\nc = 3", "a = 10\nb = 2\nc = 34"],
  ])("keeps caret and unsent text when joining brings a partner edit %s", (_where, own, server) => {
    // "X" is the own keystroke the server does not have yet; the caret stands behind it.
    for (const content of [server, server.replaceAll("\n", "\r\n")]) {
      const view = createFakeView(
        EditorState.create({
          doc: own,
          selection: { anchor: own.indexOf("X") + 1 },
          extensions: [collabCompartment.of([])],
        }),
      );
      const document = new SharedDocument({
        clientId: "clientA",
        version: 5,
        content,
        local: { base: own.replace("X", ""), text: own, awaitsEditor: true },
      });
      // Typed after the session began, but before the editor was connected.
      view.dispatch({ changes: { from: own.indexOf("X") + 1, insert: "Y" }, selection: { anchor: own.indexOf("X") + 2 } });
      document.setText(view.state.doc.toString()); // The IDE does this for every `onChange`.
      syncAndReconfigureCollab(view, own, [], { document, role: "driver" });
      const merged = server.replace("b = 2", "b = 2XY");
      expect(view.state.doc.toString()).toBe(merged);
      expect(document.text).toBe(merged);
      expect(document.confirmedText).toBe(server);
      expect(view.state.selection.main.head).toBe(merged.indexOf("XY") + 2);
    }
  });

  it("never takes the text of another file for typed text", () => {
    const own = "class Main {}";
    const document = new SharedDocument({
      clientId: "clientA",
      version: 5,
      content: `// Tipp\n${own}`,
      local: { base: own, text: own, awaitsEditor: true },
    });
    // The other file was opened before the editor was connected.
    const view = createFakeView(
      EditorState.create({ doc: "class Helfer {}", extensions: [collabCompartment.of([])] }),
    );
    syncAndReconfigureCollab(view, own, [], { document, role: "driver" });
    expect(document.text).toBe(`// Tipp\n${own}`);
    expect(document.hasUnsentText).toBe(false);
    expect(view.state.doc.toString()).toBe(document.text);
  });

  it("keeps the undo steps if a resync only brings other line endings", () => {
    let state = EditorState.create({
      doc: "a = 1\nb = 2",
      extensions: [historyCompartment.of(history()), collabCompartment.of([])],
    });
    const fakeView: CollabSyncViewLike = {
      get state() {
        return state;
      },
      dispatch(spec) {
        state = state.update(spec as Parameters<EditorState["update"]>[0]).state;
      },
    };
    fakeView.dispatch({ changes: { from: 4, to: 5, insert: "9" } });
    syncAndReconfigureCollab(fakeView, "a = 9\r\nb = 2", [], undefined);
    undo({ state, dispatch: (tr) => (state = tr.state) });
    expect(state.doc.toString()).toBe("a = 1\nb = 2");
  });

  it("undo only takes back own steps, never the partner's text", () => {
    const view = createFakeView(
      EditorState.create({
        doc: "a = 1\nb = 2",
        extensions: [historyCompartment.of(history()), collabCompartment.of([])],
      }),
    );
    const undoOnce = () =>
      undo({ state: view.state, dispatch: (tr: Transaction) => (view.state = tr.state) });

    // Own deletion of "1", then the session begins with a text the partner has worked on.
    view.dispatch({ changes: { from: 4, to: 5 } });
    const server = "a = 7  # Partner\nb = 2";
    const document = createDocument(server, 5);
    syncAndReconfigureCollab(view, "", [], { document, role: "driver" });
    undoOnce();
    expect(view.state.doc.toString()).toBe(server);

    // Later own steps are undone, partner edits in between stay.
    document.connectView(view);
    view.dispatch({ changes: { from: server.length, insert: "0" } });
    document.recordEdit(ChangeSet.of({ from: server.length, insert: "0" }, server.length));
    document.receive(7, [
      ...document.nextUpdates(1),
      { clientId: "clientB", changes: [[0, "# neu", ""], server.length + 1] },
    ]);
    undoOnce();
    expect(view.state.doc.toString()).toBe(`# neu\n${server}`);
    undoOnce();
    expect(view.state.doc.toString()).toBe(`# neu\n${server}`);
  });
});

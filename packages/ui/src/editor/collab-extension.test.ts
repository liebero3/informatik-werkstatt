import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { collab, getSyncedVersion, receiveUpdates, sendableUpdates } from "@codemirror/collab";
import { history, undo } from "@codemirror/commands";
import { ChangeSet, EditorState } from "@codemirror/state";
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
  applySerializedRemoteUpdates,
  buildRemoteCursorDecorations,
  COLLAB_OKABE_ITO_PALETTE,
  createCollabExtension,
  getCollabSlotColors,
  remoteCollabAnnotation,
  RemoteCursorWidget,
  remoteCursorsField,
  type CollabEditorReceiver,
  type RemoteCollaboratorCursor,
} from "./collab-extension.js";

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
        startVersion: 1,
        clientId: "c1",
        role: "driver",
      }),
    ).toEqual([]);

    const navState = EditorState.create({
      doc: "hello",
      extensions: [
        createCollabExtension({
          startVersion: 1,
          clientId: "c_nav",
          role: "navigator",
        }),
      ],
    });
    expect(navState.readOnly).toBe(true);

    const driverState = EditorState.create({
      doc: "hello",
      extensions: [
        createCollabExtension({
          startVersion: 1,
          clientId: "c_drv",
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

    // Remote authoritative collab update passes through lockedRegionsGuard
    const remoteAllowed = state.update({
      changes: { from: 25, to: 31, insert: "Remote" },
      annotations: [remoteCollabAnnotation.of(true)],
    });
    expect(remoteAllowed.state.doc.toString()).toContain("Remote");
  });

  it("converges two @codemirror/collab states via JSON ChangeSet serialization", () => {
    let stateA = EditorState.create({
      doc: "hello world",
      extensions: [collab({ startVersion: 1, clientID: "clientA" })],
    });
    let stateB = EditorState.create({
      doc: "hello world",
      extensions: [collab({ startVersion: 1, clientID: "clientB" })],
    });

    // Client A edits locally
    stateA = stateA.update({
      changes: { from: 11, to: 11, insert: "!" },
    }).state;
    const pendingA = sendableUpdates(stateA);
    expect(pendingA).toHaveLength(1);

    // Serialize through wire JSON format and deliver to both A and B
    const wireUpdates = pendingA.map((u) => ({
      clientID: u.clientID,
      changes: ChangeSet.fromJSON(u.changes.toJSON()),
    }));

    stateA = receiveUpdates(stateA, wireUpdates).state;
    stateB = receiveUpdates(stateB, wireUpdates).state;

    expect(stateA.doc.toString()).toBe("hello world!");
    expect(stateB.doc.toString()).toBe("hello world!");
    expect(getSyncedVersion(stateA)).toBe(2);
    expect(getSyncedVersion(stateB)).toBe(2);
  });

  it("handles malformed remote ChangeSet JSON safely without throwing uncaught exceptions", () => {
    const state = EditorState.create({
      doc: "hello",
      extensions: [collab({ startVersion: 1, clientID: "clientA" })],
    });
    const fakeView = {
      state,
      dispatch: vi.fn(),
    } as unknown as EditorView;

    // Malformed ChangeSet JSON -> ChangeSet.fromJSON throws, helper returns false safely!
    const ok = applySerializedRemoteUpdates(fakeView, [
      { clientId: "clientB", changes: ["bad" as unknown as number] },
    ]);
    expect(ok).toBe(false);
    expect(fakeView.dispatch).not.toHaveBeenCalled();
  });

  it("rebases and merges a concurrent remote update while an unconfirmed local edit is in flight", () => {
    // Synced base doc is "hello" (length 5) at version 1.
    let currentState = EditorState.create({
      doc: "hello",
      extensions: [collab({ startVersion: 1, clientID: "clientA" })],
    });

    // Client A makes an unconfirmed local edit at the end -> "hello!" (length 6).
    currentState = currentState.update({
      changes: { from: 5, to: 5, insert: "!" },
    }).state;
    expect(currentState.doc.toString()).toBe("hello!");

    const fakeView = {
      get state() {
        return currentState;
      },
      dispatch(tr: { state: EditorState }) {
        currentState = tr.state;
      },
    } as unknown as EditorView;

    // Server broadcasts Client B's concurrent update based on synced doc "hello" (length 5):
    // prepend "Hi " at position 0.
    const ok = applySerializedRemoteUpdates(fakeView, [
      { clientId: "clientB", changes: [[0, "Hi "], 5] },
    ]);
    expect(ok).toBe(true);
    expect(currentState.doc.toString()).toBe("Hi hello!");
    expect(getSyncedVersion(currentState)).toBe(2);
    // Client A's unconfirmed local edit is preserved and rebased onto the new synced doc!
    expect(sendableUpdates(currentState)).toHaveLength(1);
  });

  it("flushes trailing keystrokes that arrive while an onPushUpdates call is in-flight", async () => {
    let releaseFirstPush!: () => void;
    const pushedVersions: number[] = [];
    const pushedCounts: number[] = [];

    const onPushUpdates = vi.fn(async (payload: { version: number; updates: readonly unknown[] }) => {
      pushedVersions.push(payload.version);
      pushedCounts.push(payload.updates.length);
      if (pushedVersions.length === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstPush = resolve;
        });
      }
    });

    const ext = createCollabExtension({
      sessionKey: "ws1:f1",
      startVersion: 1,
      clientId: "clientA",
      role: "driver",
      onPushUpdates,
    });

    // Exercise the ViewPlugin directly with a minimal mock EditorView
    let currentState = EditorState.create({
      doc: "a",
      extensions: [ext],
    });

    // Extract the ViewPlugin from the extension list and drive two overlapping docChanged updates
    const extList = Array.isArray(ext) ? ext : [ext];
    const plugin = extList.find((item) => item instanceof ViewPlugin) as unknown as
      | { create: (v: EditorView) => { update: (u: unknown) => void; destroy: () => void } }
      | undefined;
    expect(plugin).toBeDefined();

    const fakeView = {
      get state() {
        return currentState;
      },
      dispatch: vi.fn(),
    } as unknown as EditorView;

    const instance = plugin!.create(fakeView);

    // First keystroke starts in-flight push
    currentState = currentState.update({ changes: { from: 1, to: 1, insert: "b" } }).state;
    instance.update({ docChanged: true, selectionSet: false, state: currentState });
    expect(onPushUpdates).toHaveBeenCalledTimes(1);

    // Second keystroke arrives while first push is still in-flight
    currentState = currentState.update({ changes: { from: 2, to: 2, insert: "c" } }).state;
    instance.update({ docChanged: true, selectionSet: false, state: currentState });
    expect(onPushUpdates).toHaveBeenCalledTimes(1);

    // Resolve first push -> follow-up push MUST fire immediately for trailing keystroke!
    releaseFirstPush();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(onPushUpdates).toHaveBeenCalledTimes(2);
    expect(pushedCounts).toEqual([1, 2]);
    instance.destroy();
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
    const onPushUpdates = vi.fn();
    const registered: Array<CollabEditorReceiver | null> = [];
    const ext = createCollabExtension({
      startVersion: 1,
      clientId: "clientA",
      role: "driver",
      onPushUpdates,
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

    state = state.update({ changes: { from: 3, insert: "d" } }).state;
    instance.update({ docChanged: true, selectionSet: false, state });
    expect(onPushUpdates).toHaveBeenCalledTimes(1);
    instance.destroy();
    expect(registered.at(-1)).toBeNull();

    // A plugin removed right after mounting must not register its dead receiver.
    registered.length = 0;
    mount().destroy();
    await Promise.resolve();
    expect(registered).toEqual([null]);
  });

  it("replaces stale doc BEFORE mounting collabCompartment so sendableUpdates is [] on join and resync", () => {
    let state = EditorState.create({
      doc: "stale local draft",
      extensions: [collabCompartment.of([])],
    });
    const pendingEmits = ["stale local draft"];

    const fakeView: CollabSyncViewLike = {
      get state() {
        return state;
      },
      dispatch(spec) {
        const tr = state.update(spec as Parameters<EditorState["update"]>[0]);
        state = tr.state;
      },
    };

    const onPushUpdates = vi.fn();

    // 1. Join collab with authoritative server content at startVersion 7
    syncAndReconfigureCollab(fakeView, "authoritative v7", pendingEmits, {
      enabled: true,
      sessionKey: "ws1:f1:0",
      startVersion: 7,
      clientId: "clientA",
      role: "driver",
      onPushUpdates,
    });

    expect(state.doc.toString()).toBe("authoritative v7");
    expect(getSyncedVersion(state)).toBe(7);
    expect(sendableUpdates(state)).toEqual([]);
    expect(pendingEmits).toEqual([]);
    expect(onPushUpdates).not.toHaveBeenCalled();

    // 2. Simulate an unconfirmed local edit, then 409/SSE resync to v12 with new content
    state = state.update({
      changes: { from: state.doc.length, to: state.doc.length, insert: " local" },
    }).state;
    expect(sendableUpdates(state)).toHaveLength(1);

    syncAndReconfigureCollab(fakeView, "authoritative v12", pendingEmits, {
      enabled: true,
      sessionKey: "ws1:f1:1",
      startVersion: 12,
      clientId: "clientA",
      role: "driver",
      onPushUpdates,
    });

    expect(state.doc.toString()).toBe("authoritative v12");
    expect(getSyncedVersion(state)).toBe(12);
    expect(sendableUpdates(state)).toEqual([]);
    expect(onPushUpdates).not.toHaveBeenCalled();
  });

  it.each([
    ["above", "a = 1\nb = 2X\nc = 3", "# neu\na = 1\nb = 2\nc = 3"],
    ["below", "a = 1\nb = 2X\nc = 3", "a = 1\nb = 2\nc = 34"],
    ["above and below", "a = 1\nb = 2X\nc = 3", "a = 10\nb = 2\nc = 34"],
  ])("keeps the caret in its line when a resync brings a partner edit %s", (_where, own, server) => {
    // "X" is the own keystroke the server has not accepted; the caret stands behind it.
    let state = EditorState.create({
      doc: own,
      selection: { anchor: own.indexOf("X") + 1 },
      extensions: [collabCompartment.of([])],
    });
    const fakeView: CollabSyncViewLike = {
      get state() {
        return state;
      },
      dispatch(spec) {
        state = state.update(spec as Parameters<EditorState["update"]>[0]).state;
      },
    };

    syncAndReconfigureCollab(fakeView, server, [], {
      startVersion: 5,
      clientId: "clientA",
      role: "driver",
    });
    expect(state.doc.toString()).toBe(server);
    expect(state.selection.main.head).toBe(server.indexOf("b = 2") + "b = 2".length);

    // Windows line breaks from the server must not add blank lines.
    syncAndReconfigureCollab(fakeView, server.replaceAll("\n", "\r\n"), [], {
      startVersion: 6,
      clientId: "clientA",
      role: "driver",
    });
    expect(state.doc.toString()).toBe(server);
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

  it("undo after a resync leaves the partner's text alone", () => {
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
    const undoOnce = () => undo({ state, dispatch: (tr) => (state = tr.state) });
    const session = { clientId: "clientA", role: "driver" } as const;

    // Own deletion of "1", then the server answers with a text the partner has worked on.
    fakeView.dispatch({ changes: { from: 4, to: 5 } });
    const server = "a = 7  # Partner\nb = 2";
    syncAndReconfigureCollab(fakeView, server, [], { ...session, startVersion: 5 });
    undoOnce();
    expect(state.doc.toString()).toBe(server);

    // Later own steps are undone, partner edits in between stay.
    fakeView.dispatch({ changes: { from: state.doc.length, insert: "0" } });
    fakeView.dispatch(
      receiveUpdates(state, [
        { clientID: "clientA", changes: sendableUpdates(state)[0]!.changes },
        {
          clientID: "clientB",
          changes: ChangeSet.of({ from: 0, insert: "# neu\n" }, state.doc.length),
        },
      ]),
    );
    undoOnce();
    expect(state.doc.toString()).toBe(`# neu\n${server}`);
    undoOnce();
    expect(state.doc.toString()).toBe(`# neu\n${server}`);
  });
});

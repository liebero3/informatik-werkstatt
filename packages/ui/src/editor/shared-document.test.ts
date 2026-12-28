import { ChangeSet, EditorState, Text, type TransactionSpec } from "@codemirror/state";
import type { CollabSerializedUpdate } from "@oide/contracts";
import { describe, expect, it, vi } from "vitest";
import { SharedDocument, type SharedDocumentOptions } from "./shared-document.js";

const create = (content: string, options: Partial<SharedDocumentOptions> = {}) =>
  new SharedDocument({ clientId: "own", version: 1, content, ...options });

const insert = (document: SharedDocument, at: number, text: string) =>
  document.recordEdit(ChangeSet.of({ from: at, insert: text }, document.text.length));

const fromPartner = (...changes: CollabSerializedUpdate["changes"][]) =>
  changes.map((change) => ({ clientId: "partner", changes: change }));

function createView(doc: string) {
  const view = {
    state: EditorState.create({ doc }),
    dispatch: (spec: TransactionSpec) => {
      view.state = view.state.update(spec).state;
    },
  };
  return view;
}

const MAX_COUNT = 20;

describe("SharedDocument", () => {
  it("brings two people who type at the same time to the same text", () => {
    const anna = create("hello world", { clientId: "anna" });
    const ben = create("hello world", { clientId: "ben" });
    insert(anna, 11, "!");
    insert(ben, 0, "Oh, ");

    // The server accepts Ben first.
    const log = [...ben.nextUpdates(MAX_COUNT)];
    expect(ben.receive(2, log)).toBe("applied");
    expect(anna.receive(2, log)).toBe("applied");
    expect(anna.text).toBe("Oh, hello world!");
    expect(anna.hasUnsentText).toBe(true);

    log.push(...anna.nextUpdates(MAX_COUNT));
    expect(anna.receive(3, log)).toBe("applied");
    expect(ben.receive(3, log)).toBe("applied");
    for (const document of [anna, ben]) {
      expect(document.text).toBe("Oh, hello world!");
      expect(document.confirmedText).toBe(document.text);
      expect(document.version).toBe(3);
      expect(document.hasUnsentText).toBe(false);
    }
  });

  it("notices missing updates and ignores known ones", () => {
    const document = create("a");
    expect(document.receive(3, fromPartner([1, [0, "c"]]))).toBe("gap");
    expect(document.receive(2, fromPartner([1, [0, "b"]]))).toBe("applied");
    expect(document.receive(2, fromPartner([1, [0, "b"]]))).toBe("already_known");
    expect(document.text).toBe("ab");
  });

  it("changes nothing if an update does not fit", () => {
    const document = create("abc");
    insert(document, 3, "!");
    expect(() => document.receive(2, fromPartner([99, [0, "x"]]))).toThrow();
    expect(() => document.receive(2, fromPartner(["bad" as unknown as number]))).toThrow();
    expect(document.text).toBe("abc!");
    expect(document.version).toBe(1);
    expect(document.hasUnsentText).toBe(true);
  });

  it("keeps unsent text if only the whole text of the server is known", () => {
    const document = create("eins\nzwei");
    insert(document, 9, " drei");
    document.receiveText(40, "null\neins\nzwei");
    expect(document.text).toBe("null\neins\nzwei drei");
    expect(document.version).toBe(40);
    expect(document.confirmedText).toBe("null\neins\nzwei");
    expect(document.receive(41, fromPartner([14, [0, "?"]]))).toBe("applied");
    expect(document.confirmedText).toBe("null\neins\nzwei?");
  });

  it("recognizes its own text if the answer of the server was lost", () => {
    const document = create("a");
    insert(document, 1, "b");
    insert(document, 2, "c");
    document.receiveText(2, "ab");
    expect(document.text).toBe("abc");
    expect(document.nextUpdates(MAX_COUNT)).toHaveLength(1);
    document.receiveText(3, "abc");
    expect(document.text).toBe("abc");
    expect(document.hasUnsentText).toBe(false);
  });

  it("hands out the oldest updates in parts", () => {
    const document = create("");
    for (let i = 0; i < MAX_COUNT + 10; i += 1) {
      insert(document, i, "x");
    }
    const first = document.nextUpdates(MAX_COUNT);
    expect(first).toHaveLength(MAX_COUNT);
    document.receive(1 + first.length, first);
    expect(document.nextUpdates(MAX_COUNT)).toHaveLength(10);
  });

  it("combines unsent updates, so that text deleted again is not sent", () => {
    const document = create("eins\nzwei");
    insert(document, 9, "x".repeat(1_000));
    expect(document.combineUnsentUpdates()).toBe(false);
    document.setText("eins\nzwei");
    insert(document, 4, "!");
    document.receiveText(7, "null\neins\nzwei");
    expect(document.combineUnsentUpdates()).toBe(true);
    const updates = document.nextUpdates(MAX_COUNT);
    expect(updates).toEqual([{ clientId: "own.1", changes: [9, [0, "!"], 5] }]);
    expect(document.text).toBe("null\neins!\nzwei");
    expect(document.version).toBe(7);

    // The partner was faster; both changes are kept.
    document.receive(8, fromPartner([14, [0, "?"]]));
    document.receive(9, document.nextUpdates(MAX_COUNT));
    expect(document.confirmedText).toBe("null\neins!\nzwei?");
    expect(document.hasUnsentText).toBe(false);

    insert(document, 0, "a");
    document.setText(document.text.slice(1));
    expect(document.combineUnsentUpdates()).toBe(true);
    expect(document.hasUnsentText).toBe(false);
  });

  it("merges text typed before the session with the text of the server", () => {
    const onTextChange = vi.fn();
    const document = create("a\nb\nc!", {
      version: 9,
      local: { base: "a\nb\nc", text: "a\nb?\nc", awaitsEditor: false },
      onTextChange,
    });
    expect(document.text).toBe("a\nb?\nc!");
    expect(document.confirmedText).toBe("a\nb\nc!");
    expect(document.version).toBe(9);
  });

  it("shows changes in the connected editor and reports them otherwise", () => {
    const onTextChange = vi.fn();
    const document = create("abc", { onTextChange });
    const view = createView("abc");
    document.connectView(view);
    document.setText("abcd");
    document.receive(2, fromPartner([[0, "> "], 3]));
    expect(view.state.doc.toString()).toBe("> abcd");
    expect(onTextChange).not.toHaveBeenCalled();

    document.disconnectView(view);
    expect(onTextChange).toHaveBeenLastCalledWith("> abcd");
    document.receive(3, fromPartner([5, [0, "."]]));
    expect(onTextChange).toHaveBeenLastCalledWith("> abc.d");
    expect(view.state.doc.toString()).toBe("> abcd");
  });

  it("no filter of the editor can keep a change of the partner out", () => {
    const document = create("abc");
    const view = {
      ...createView("abc"),
      state: EditorState.create({
        doc: "abc",
        extensions: [EditorState.transactionFilter.of(() => [])],
      }),
      dispatch: (spec: TransactionSpec) => {
        view.state = view.state.update(spec).state;
      },
    };
    document.connectView(view);
    document.receive(2, fromPartner([3, [0, "d"]]));
    expect(view.state.doc.toString()).toBe("abcd");
  });
});

it.each([
  ["all of it", "a = 1 # neu\nb = 2 # Tipp\n", "a = 1 # neu\nb = 2 # Tipp\n"],
  ["the beginning", "a = 1 # n\nb = 2 # Tipp\n", "a = 1 # neu\nb = 2 # Tipp\n"],
  ["nothing", "a = 1\nb = 2 # Tipp\n", "a = 1 # neu\nb = 2 # Tipp\n"],
  ["other text at the same place", "a = 1 # Tipp\nb = 2\n", "a = 1 # Tipp # neu\nb = 2\n"],
])("does not repeat text the server had received before the page was closed: %s", (_case, content, expected) => {
  const document = new SharedDocument({
    clientId: "again",
    version: 9,
    content,
    local: { base: "a = 1\nb = 2\n", text: "a = 1 # neu\nb = 2\n", awaitsEditor: true },
  });
  expect(document.text).toBe(expected);
  expect(document.confirmedText).toBe(content);
  expect(document.hasUnsentText).toBe(expected !== content);
  const typed = document.prepareView("a = 1 # neu\nb = 2\n")!;
  expect(typed.apply(Text.of(["a = 1 # neu", "b = 2", ""])).toString()).toBe(expected);
});
